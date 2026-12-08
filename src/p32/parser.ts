import { XMLParser } from 'fast-xml-parser';
import { CONFIG_DEFAULTS } from '../config.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

/** Alias of the config default (P32_FORM_D_MAX_BYTES; single source: src/config.ts). */
export const FORM_D_XML_MAX_BYTES = CONFIG_DEFAULTS.formDMaxBytes;

export class FormDParseError extends Error {
  constructor(
    public readonly code: 'xml_too_large' | 'xml_dtd_forbidden' | 'invalid_form_d_xml',
    message: string,
  ) {
    super(message);
    this.name = 'FormDParseError';
  }
}

export interface ParsedRelatedPerson {
  name: string;
  roles: string[];
}

export interface ParsedFormD {
  formType: 'D' | 'D/A';
  cik: string;
  companyName: string;
  normalizedName: string;
  entityType: string | null;
  jurisdictionInc: string | null;
  yearInc: number | null;
  hqCity: string | null;
  hqStateOrCountry: string | null;
  industryGroup: string | null;
  isFund: boolean;
  looksLikeVehicle: boolean;
  revenueRange: string | null;
  exemptions: string[];
  dateFirstSale: string | null;
  offeringAmount: number | null;
  offeringIndefinite: boolean;
  amountSold: number | null;
  investorCount: number | null;
  isAmendment: boolean;
  previousAccessionNo: string | null;
  relatedPersons: ParsedRelatedPerson[];
  unknownElements: string[];
}

const ARRAY_TAG_NAMES = new Set([
  'relatedPersonInfo',
  'relationship',
  'item',
  'issuer',
]);

const KNOWN_ROOT_KEYS = new Set([
  'schemaVersion',
  'submissionType',
  'testOrLive',
  'primaryIssuer',
  'issuerList',
  'relatedPersonsList',
  'offeringData',
  'signatureBlock',
]);

const KNOWN_ISSUER_KEYS = new Set([
  'cik',
  'entityName',
  'issuerAddress',
  'issuerPhoneNumber',
  'jurisdictionOfInc',
  'issuerPreviousNameList',
  'edgarPreviousNameList',
  'entityType',
  'entityTypeOtherDesc',
  'yearOfInc',
]);

const KNOWN_OFFERING_KEYS = new Set([
  'industryGroup',
  'issuerSize',
  'federalExemptionsExclusions',
  'typeOfFiling',
  'durationOfOffering',
  'typesOfSecuritiesOffered',
  'businessCombinationTransaction',
  'minimumInvestmentAccepted',
  'salesCompensationList',
  'offeringSalesAmounts',
  'investors',
  'salesCommissionsFindersFees',
  'useOfProceeds',
  'signatureBlock',
]);

/**
 * Investment-vehicle rules. The regexes are built IN CODE from escaped keyword lists (never from a raw
 * regex in env/config), so a configured list cannot introduce ReDoS or change the match shape.
 */
export interface VehicleRules {
  nameRegex: RegExp;
  exemptions: ReadonlySet<string>;
  industryRegex: RegExp;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordAlternation(keywords: readonly string[]): string {
  const parts = keywords
    .map((k) => k.trim())
    .filter((k) => k !== '')
    .map((k) => escapeRegexLiteral(k).replace(/\s+/g, '\\s+'));
  // An empty list must match nothing.
  return parts.length > 0 ? parts.join('|') : '(?!)';
}

export function buildVehicleRules(lists: {
  nameKeywords: readonly string[];
  exemptions: readonly string[];
  industryKeywords: readonly string[];
}): VehicleRules {
  return {
    nameRegex: new RegExp(`\\b(${keywordAlternation(lists.nameKeywords)})\\b`, 'i'),
    exemptions: new Set(lists.exemptions.map((e) => e.trim().toLowerCase())),
    industryRegex: new RegExp(`\\b(${keywordAlternation(lists.industryKeywords)})\\b`, 'i'),
  };
}

export const DEFAULT_VEHICLE_RULES: VehicleRules = buildVehicleRules({
  nameKeywords: CONFIG_DEFAULTS.p32VehicleNameKeywords,
  exemptions: CONFIG_DEFAULTS.p32VehicleExemptions,
  industryKeywords: CONFIG_DEFAULTS.p32VehicleIndustryKeywords,
});

const DTD_OR_ENTITY_RE = /<!\s*(DOCTYPE|ENTITY)\b/i;

function createSafeParser(): XMLParser {
  return new XMLParser({
    processEntities: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    ignoreAttributes: true,
    parseTagValue: false,
    trimValues: true,
    maxNestedTags: 64,
    isArray: (tagName) => ARRAY_TAG_NAMES.has(tagName),
  });
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function asString(val: unknown): string | null {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function asNumber(val: unknown): number | null {
  const s = asString(val);
  if (!s) return null;
  const cleaned = s.replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function asInt(val: unknown): number | null {
  const n = asNumber(val);
  if (n === null || !Number.isInteger(n)) return null;
  return n;
}

function asBoolean(val: unknown): boolean {
  const s = asString(val)?.toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

export function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()'"]/g, ' ')
    .replace(/\b(incorporated|inc|corporation|corp|llc|l\.l\.c|ltd|limited|lp|llp|co|company|plc|holdings)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function looksLikeInvestmentVehicle(
  companyName: string,
  opts?: {
    exemptions?: readonly string[];
    industryGroup?: string | null;
    vehicleRules?: VehicleRules;
  },
): boolean {
  const rules = opts?.vehicleRules ?? DEFAULT_VEHICLE_RULES;
  if (rules.nameRegex.test(companyName)) {
    return true;
  }
  if (opts?.industryGroup && rules.industryRegex.test(opts.industryGroup)) {
    return true;
  }
  if (opts?.exemptions) {
    for (const ex of opts.exemptions) {
      if (rules.exemptions.has(ex.trim().toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function normalizeDate(raw: string | null): string | null {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const slashMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (slashMatch) {
    return `${slashMatch[3]}-${slashMatch[1]}-${slashMatch[2]}`;
  }
  return null;
}

function extractStringItems(node: unknown): string[] {
  if (!node) return [];
  const rec = asRecord(node);
  const rawItems = rec ? rec['item'] : node;
  const list = Array.isArray(rawItems) ? rawItems : [rawItems];
  const out: string[] = [];
  for (const item of list) {
    const s = asString(item);
    if (s) out.push(s);
  }
  return out;
}

function collectUnknownKeys(
  rec: Record<string, unknown> | null,
  known: Set<string>,
  prefix: string,
  out: string[],
): void {
  if (!rec) return;
  for (const key of Object.keys(rec)) {
    if (!known.has(key)) {
      out.push(`${prefix}${key}`);
    }
  }
}

/**
 * Parses SEC Form D / D/A XML strictly offline with DTD & entity expansion disabled.
 * Privacy rule: extracts ONLY name and roles for related persons (never street addresses).
 */
export function parseFormDXml(
  rawXml: string,
  opts?: { maxBytes?: number; vehicleRules?: VehicleRules },
): ParsedFormD {
  const maxBytes = opts?.maxBytes ?? CONFIG_DEFAULTS.formDMaxBytes;
  const byteLength = Buffer.byteLength(rawXml, 'utf8');
  if (byteLength > maxBytes) {
    throw new FormDParseError(
      'xml_too_large',
      `Form D XML payload (${byteLength} bytes) exceeds ${maxBytes} byte cap`,
    );
  }

  if (DTD_OR_ENTITY_RE.test(rawXml)) {
    throw new FormDParseError(
      'xml_dtd_forbidden',
      'Form D XML must not contain DOCTYPE or ENTITY declarations',
    );
  }

  let parsed: unknown;
  try {
    parsed = createSafeParser().parse(rawXml);
  } catch (err) {
    throw new FormDParseError('invalid_form_d_xml', sanitizeErrorMessage(err));
  }

  const rootDoc = asRecord(parsed);
  const submission = asRecord(rootDoc?.['edgarSubmission']);
  if (!submission) {
    throw new FormDParseError('invalid_form_d_xml', 'Missing <edgarSubmission> root element');
  }

  const unknownElements: string[] = [];
  collectUnknownKeys(submission, KNOWN_ROOT_KEYS, '', unknownElements);

  const subTypeRaw = asString(submission['submissionType']);
  if (subTypeRaw !== 'D' && subTypeRaw !== 'D/A') {
    throw new FormDParseError(
      'invalid_form_d_xml',
      `Unsupported or missing submissionType: ${subTypeRaw ?? 'none'}`,
    );
  }

  // Primary issuer only (multi-issuer secondary list intentionally ignored per spec)
  const primaryIssuer = asRecord(submission['primaryIssuer']);
  if (!primaryIssuer) {
    throw new FormDParseError('invalid_form_d_xml', 'Missing <primaryIssuer> element');
  }
  collectUnknownKeys(primaryIssuer, KNOWN_ISSUER_KEYS, 'primaryIssuer.', unknownElements);

  const cikRaw = asString(primaryIssuer['cik']);
  const companyName = asString(primaryIssuer['entityName']);
  if (!cikRaw || !companyName) {
    throw new FormDParseError(
      'invalid_form_d_xml',
      'Missing <cik> or <entityName> in <primaryIssuer>',
    );
  }
  const cik = cikRaw.replace(/\D/g, '').padStart(10, '0') || cikRaw;

  const issuerAddr = asRecord(primaryIssuer['issuerAddress']);
  const yearObj = asRecord(primaryIssuer['yearOfInc']);
  const yearInc =
    asInt(yearObj?.['value']) ??
    asInt(primaryIssuer['yearOfInc']) ??
    null;

  const offeringData = asRecord(submission['offeringData']);
  collectUnknownKeys(offeringData, KNOWN_OFFERING_KEYS, 'offeringData.', unknownElements);

  const industryObj = asRecord(offeringData?.['industryGroup']);
  const industryGroup = asString(industryObj?.['industryGroupType']);
  const isFund = industryGroup === 'Pooled Investment Fund';

  const issuerSizeObj = asRecord(offeringData?.['issuerSize']);
  const revenueRange =
    asString(issuerSizeObj?.['revenueRange']) ??
    asString(issuerSizeObj?.['aggregateNetAssetValueRange']);

  const exemptions = extractStringItems(offeringData?.['federalExemptionsExclusions']);

  const typeOfFiling = asRecord(offeringData?.['typeOfFiling']);
  const newOrAmendment = asRecord(typeOfFiling?.['newOrAmendment']);
  const isAmendment =
    asBoolean(newOrAmendment?.['isAmendment']) || subTypeRaw === 'D/A';
  const previousAccessionNo = asString(newOrAmendment?.['previousAccessionNumber']);

  const dateFirstSaleObj = asRecord(typeOfFiling?.['dateOfFirstSale']);
  const dateFirstSale = dateFirstSaleObj
    ? asBoolean(dateFirstSaleObj['yetToOccur'])
      ? null
      : normalizeDate(asString(dateFirstSaleObj['value']))
    : normalizeDate(asString(offeringData?.['dateOfFirstSale']));

  const amountsObj = asRecord(offeringData?.['offeringSalesAmounts']);
  const totalOfferingRaw = asString(amountsObj?.['totalOfferingAmount']);
  const offeringIndefinite = totalOfferingRaw?.toLowerCase() === 'indefinite';
  const offeringAmount = offeringIndefinite ? null : asNumber(totalOfferingRaw);
  const amountSold = asNumber(amountsObj?.['totalAmountSold']);

  const investorsObj = asRecord(offeringData?.['investors']);
  const investorCount = asInt(investorsObj?.['totalNumberAlreadyInvested']);

  // Related persons: extract ONLY name and roles; discard all street/mailing addresses.
  const relatedPersons: ParsedRelatedPerson[] = [];
  const rpListObj = asRecord(submission['relatedPersonsList']);
  const rpInfos = rpListObj?.['relatedPersonInfo'];
  const rpArray = Array.isArray(rpInfos) ? rpInfos : rpInfos ? [rpInfos] : [];

  for (const rawPerson of rpArray) {
    const person = asRecord(rawPerson);
    if (!person) continue;

    const nameObj = asRecord(person['relatedPersonName']);
    const fullName = nameObj
      ? [
          asString(nameObj['firstName']),
          asString(nameObj['middleName']),
          asString(nameObj['lastName']),
        ]
          .filter((part): part is string => Boolean(part))
          .join(' ')
      : asString(person['personName']) ?? '';

    const relListObj = asRecord(person['relatedPersonRelationshipList']);
    const rawRels = relListObj?.['relationship'];
    const relArray = Array.isArray(rawRels) ? rawRels : rawRels ? [rawRels] : [];
    const roles = relArray
      .map((r) => asString(r))
      .filter((r): r is string => Boolean(r));

    if (fullName) {
      relatedPersons.push({ name: fullName, roles });
    }
  }

  return {
    formType: subTypeRaw,
    cik,
    companyName,
    normalizedName: normalizeCompanyName(companyName),
    entityType: asString(primaryIssuer['entityType']),
    jurisdictionInc: asString(primaryIssuer['jurisdictionOfInc']),
    yearInc,
    hqCity: asString(issuerAddr?.['city']),
    hqStateOrCountry: asString(issuerAddr?.['stateOrCountry']),
    industryGroup,
    isFund,
    looksLikeVehicle: looksLikeInvestmentVehicle(companyName, {
      exemptions,
      industryGroup,
      ...(opts?.vehicleRules ? { vehicleRules: opts.vehicleRules } : {}),
    }),
    revenueRange,
    exemptions,
    dateFirstSale,
    offeringAmount,
    offeringIndefinite,
    amountSold,
    investorCount,
    isAmendment,
    previousAccessionNo,
    relatedPersons,
    unknownElements,
  };
}
