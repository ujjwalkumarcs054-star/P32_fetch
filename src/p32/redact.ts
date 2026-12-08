/**
 * Redaction of natural-person data in stored Form D XML (decision #128).
 *
 * One implementation, used in three places so they can never disagree:
 * - ingest (`storeParsedFormD`): `redactForStorage` removes every `relatedPersonAddress` before the XML is stored,
 *   so personal addresses are never stored;
 * - the retention job: `redactExpired` removes the whole `relatedPersonsList` and the signer identity
 *   (`signatureName`, `nameOfSigner`, `signatureTitle`) once the retention period has passed;
 * - the one-off cleanup of rows stored before this change (same function as ingest, run by the retention job).
 *
 * Element removal uses a small tokenizer, not a regular expression over the whole document, so nesting,
 * namespace prefixes, attributes, self-closing tags, comments and CDATA are handled. The parser has already
 * rejected DOCTYPE/ENTITY declarations before XML reaches this module.
 * Company (issuer) addresses and every other element are left untouched.
 */

/** Element names that carry a natural person's data and are removed by the retention job. */
export const SIGNER_IDENTITY_ELEMENTS = ['signatureName', 'nameOfSigner', 'signatureTitle'] as const;

/** Case-insensitive SQL patterns (ILIKE) that find stored XML still holding person data. */
export const PERSON_DATA_ILIKE_PATTERNS: readonly string[] = [
  '%relatedPersonsList%',
  '%relatedPersonAddress%',
  '%relatedPersonName%',
  ...SIGNER_IDENTITY_ELEMENTS.map((name) => `%${name}%`),
];

const PERSON_DATA_RE = new RegExp(
  ['relatedPersonsList', 'relatedPersonAddress', 'relatedPersonName', ...SIGNER_IDENTITY_ELEMENTS].join('|'),
  'i',
);
const ADDRESS_RE = /relatedPersonAddress/i;

const REDACTED_PLACEHOLDER = '<edgarSubmission><redacted reason="person_data_not_removable"/></edgarSubmission>';

// Comment | CDATA | (close|open) tag with a possibly prefixed name, quoted attributes and optional self-closing slash.
const TOKEN_SOURCE =
  '<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<(\\/?)([A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?)((?:[^<>"\']|"[^"]*"|\'[^\']*\')*?)(\\/?)>';

function localName(qualified: string): string {
  const idx = qualified.indexOf(':');
  return (idx === -1 ? qualified : qualified.slice(idx + 1)).toLowerCase();
}

/**
 * Removes every element whose local name equals `name` (case-insensitive, any namespace prefix), including its
 * content. An element that is never closed is removed through the end of the document (privacy first).
 */
export function removeElements(xml: string, name: string): string {
  const target = name.toLowerCase();
  const re = new RegExp(TOKEN_SOURCE, 'g');
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    if (match[0].startsWith('<!')) continue;
    if (match[1] === '/') continue;
    if (localName(match[2] as string) !== target) continue;

    const start = match.index;
    if (match[4] === '/') {
      out += xml.slice(last, start);
      last = start + match[0].length;
      continue;
    }

    let depth = 1;
    let end = -1;
    let inner: RegExpExecArray | null;
    while ((inner = re.exec(xml)) !== null) {
      if (inner[0].startsWith('<!')) continue;
      if (localName(inner[2] as string) !== target) continue;
      if (inner[1] === '/') {
        depth -= 1;
        if (depth === 0) {
          end = inner.index + inner[0].length;
          break;
        }
      } else if (inner[4] !== '/') {
        depth += 1;
      }
    }
    out += xml.slice(last, start);
    if (end === -1) {
      last = xml.length;
      break;
    }
    last = end;
  }
  return out + xml.slice(last);
}

function removeComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

/** Removes every `relatedPersonAddress` element. Company (issuer) addresses are not touched. */
export function stripRelatedPersonAddresses(xml: string): string {
  return removeElements(xml, 'relatedPersonAddress');
}

/** Removes the whole `relatedPersonsList` section (names, roles and any addresses inside it). */
export function stripRelatedPersonsList(xml: string): string {
  return removeElements(xml, 'relatedPersonsList');
}

/** Removes the signer's name and title (`signatureName`, `nameOfSigner`, `signatureTitle`); keeps the rest of the block. */
export function stripSignerIdentity(xml: string): string {
  let out = xml;
  for (const element of SIGNER_IDENTITY_ELEMENTS) {
    out = removeElements(out, element);
  }
  return out;
}

/** True when the XML still contains any element this module removes. */
export function containsPersonData(xml: string): boolean {
  return PERSON_DATA_RE.test(xml);
}

/**
 * Copy of the XML that is safe to STORE at ingest: no `relatedPersonAddress` anywhere. Fails closed: if the text
 * still mentions the element after stripping (for example inside a CDATA section), comments are removed and the
 * whole related-persons list is dropped; if that still fails the stored copy is a fixed placeholder.
 */
export function redactForStorage(xml: string): string {
  if (!ADDRESS_RE.test(xml)) return xml;
  let out = stripRelatedPersonAddresses(xml);
  if (!ADDRESS_RE.test(out)) return out;
  out = stripRelatedPersonsList(removeComments(out));
  if (!ADDRESS_RE.test(out)) return out;
  return REDACTED_PLACEHOLDER;
}

/**
 * Copy of the XML for a filing whose retention period has passed: `relatedPersonsList` and the signer name and
 * title are removed, everything else (issuer, address of the issuer, offering data, the rest of `signatureBlock`)
 * is kept. Idempotent. Fails closed to the same placeholder as `redactForStorage`.
 */
export function redactExpired(xml: string): string {
  if (!containsPersonData(xml)) return xml;
  let out = stripSignerIdentity(stripRelatedPersonsList(xml));
  if (!containsPersonData(out)) return out;
  out = stripSignerIdentity(stripRelatedPersonsList(removeComments(out)));
  if (!containsPersonData(out)) return out;
  return REDACTED_PLACEHOLDER;
}
