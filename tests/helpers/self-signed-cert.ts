import crypto from 'node:crypto';

function encodeLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(buf: Buffer): Buffer {
  let out = buf;
  if (out.length === 0 || (out[0]! & 0x80) !== 0) {
    out = Buffer.concat([Buffer.from([0x00]), out]);
  }
  return derTag(0x02, out);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    const sub: number[] = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      sub.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...sub);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derUtf8String(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Generates an in-memory self-signed X.509v3 certificate for offline TLS fixture tests.
 */
export function createSelfSignedCert(commonName: string, sanDnsNames: string[]): {
  key: string;
  cert: string;
} {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const sha256WithRsaAlg = derSequence([
    derOid('1.2.840.113549.1.1.11'),
    derTag(0x05, Buffer.alloc(0)),
  ]);

  const name = derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derUtf8String(commonName)])]),
  ]);

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const sanEntries = sanDnsNames.map((dns) => derTag(0x82, Buffer.from(dns, 'ascii')));
  const sanExt = derSequence([
    derOid('2.5.29.17'),
    derTag(0x04, derSequence(sanEntries)),
  ]);

  const tbs = derSequence([
    derTag(0xa0, derInteger(Buffer.from([2]))), // v3
    derInteger(crypto.randomBytes(8)),
    sha256WithRsaAlg,
    name,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    name,
    spkiDer,
    derTag(0xa3, derSequence([sanExt])),
  ]);

  const sig = crypto.sign('RSA-SHA256', tbs, privateKey);
  const certDer = derSequence([tbs, sha256WithRsaAlg, derBitString(sig)]);

  return {
    key: keyPem,
    cert: toPem('CERTIFICATE', certDer),
  };
}
