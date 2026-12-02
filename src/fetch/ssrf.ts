import dns from 'node:dns';
import net from 'node:net';

export type SsrfErrorCode = 'bad_scheme' | 'blocked_address';

export class SsrfError extends Error {
  readonly code: SsrfErrorCode;

  constructor(code: SsrfErrorCode, message: string) {
    super(message);
    this.name = 'SsrfError';
    this.code = code;
  }
}

export interface DnsRecord {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>;

export interface VettedTarget {
  url: URL;
  hostname: string;
  port: number;
  pinnedIp: string;
  pinnedFamily: 4 | 6;
  allIps: DnsRecord[];
  dnsMs: number;
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);
const ALLOWED_PORTS = new Set([80, 443]);

const IPV4_BLOCKED_CIDRS: Array<{ base: number; mask: number; label: string }> = [
  parseIpv4Cidr('0.0.0.0/8'),
  parseIpv4Cidr('10.0.0.0/8'),
  parseIpv4Cidr('100.64.0.0/10'), // CGNAT / Tailnet
  parseIpv4Cidr('127.0.0.0/8'),
  parseIpv4Cidr('169.254.0.0/16'), // Link-local / cloud metadata
  parseIpv4Cidr('172.16.0.0/12'),
  parseIpv4Cidr('192.0.0.0/24'),
  parseIpv4Cidr('192.168.0.0/16'),
  parseIpv4Cidr('198.18.0.0/15'),
  parseIpv4Cidr('224.0.0.0/4'),
  parseIpv4Cidr('240.0.0.0/4'),
];

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function parseIpv4Cidr(cidr: string): { base: number; mask: number; label: string } {
  const [ipStr, prefixStr] = cidr.split('/');
  if (!ipStr || prefixStr === undefined) {
    throw new Error(`Invalid CIDR: ${cidr}`);
  }
  const ip = ipv4ToUint32(ipStr);
  const prefix = Number(prefixStr);
  if (ip === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid CIDR: ${cidr}`);
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { base: (ip & mask) >>> 0, mask, label: cidr };
}

export function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToUint32(ip);
  if (num === null) {
    return true;
  }
  for (const cidr of IPV4_BLOCKED_CIDRS) {
    if (((num & cidr.mask) >>> 0) === cidr.base) {
      return true;
    }
  }
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  // Strip zone index if present (e.g. fe80::1%eth0)
  const zoneIdx = rawIp.indexOf('%');
  const ip = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (side === '') {
      return [];
    }
    const tokens = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === undefined || token === '') {
        return null;
      }
      if (token.includes('.')) {
        // Dotted-quad IPv4 tail allowed only as the final group pair
        if (i !== tokens.length - 1) {
          return null;
        }
        const v4 = ipv4ToUint32(token);
        if (v4 === null) {
          return null;
        }
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) {
          return null;
        }
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? '');
  const right = parseSide(doubleColonParts[1] ?? '');
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4String(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
}

export function isBlockedIpv6(rawIp: string): boolean {
  const groups = expandIpv6Groups(rawIp);
  if (!groups || groups.length !== 8) {
    return true;
  }

  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;
  const g6 = groups[6]!;
  const g7 = groups[7]!;

  // ::/128 (unspecified)
  if (groups.every((g) => g === 0)) {
    return true;
  }
  // ::1/128 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true;
  }
  // fc00::/7 (Unique Local Addresses, includes fd00:ec2::254 metadata)
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 (Link-local, includes Azure/cloud link-local metadata)
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }
  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6 — validate embedded IPv4)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isBlockedIpv4(groupsToIpv4String(g6, g7));
  }
  // ::/96 (deprecated IPv4-compatible IPv6 — validate embedded IPv4)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(groupsToIpv4String(g6, g7));
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0x0000 || g2 === 0x0001)) {
    return true;
  }
  // 2002::/16 (6to4)
  if (g0 === 0x2002) {
    return true;
  }
  // 100::/64 (Discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }

  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(cleaned);
  if (version === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (version === 6) {
    return isBlockedIpv6(cleaned);
  }
  return true;
}

export function isBlockedHostname(rawHostname: string): boolean {
  const normalized = rawHostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();

  if (!normalized) {
    return true;
  }
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }
  if (normalized === 'metadata.google.internal' || normalized.endsWith('.internal')) {
    return true;
  }
  if (normalized === 'ts.net' || normalized.endsWith('.ts.net')) {
    return true;
  }
  return false;
}

export async function systemDnsLookup(hostname: string): Promise<DnsRecord[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

/**
 * Pure production URL + DNS SSRF vetting function (Layer 1).
 * Unmodified by any test flags or environment overrides.
 */
export async function vetUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = systemDnsLookup,
): Promise<VettedTarget> {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new SsrfError('bad_scheme', 'URL must be a non-empty string');
  }
  // Reject ASCII control chars or whitespace in URL
  if (/[\x00-\x1f\x7f\s]/.test(rawUrl)) {
    throw new SsrfError('bad_scheme', 'URL contains invalid whitespace or control characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfError('bad_scheme', 'Malformed URL');
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new SsrfError('bad_scheme', `Disallowed URL scheme: ${parsed.protocol}`);
  }

  // Reject credentials in URL (both parsed fields and authority @ check)
  const authorityMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(rawUrl);
  const rawAuthority = authorityMatch?.[1] ?? '';
  if (parsed.username !== '' || parsed.password !== '' || rawAuthority.includes('@')) {
    throw new SsrfError('blocked_address', 'Credentials in URL are not allowed');
  }
  if (rawAuthority.includes('\\')) {
    throw new SsrfError('blocked_address', 'Backslash in URL authority is not allowed');
  }

  const effectivePort =
    parsed.port !== ''
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;

  if (!Number.isInteger(effectivePort) || !ALLOWED_PORTS.has(effectivePort)) {
    throw new SsrfError('blocked_address', `Disallowed port: ${effectivePort}`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isBlockedHostname(host)) {
    throw new SsrfError('blocked_address', `Blocked hostname: ${host}`);
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isBlockedIp(host)) {
      throw new SsrfError('blocked_address', `Blocked IP address: ${host}`);
    }
    const family: 4 | 6 = ipVersion === 6 ? 6 : 4;
    return {
      url: parsed,
      hostname: host,
      port: effectivePort,
      pinnedIp: host,
      pinnedFamily: family,
      allIps: [{ address: host, family }],
      dnsMs: 0,
    };
  }

  const dnsStart = performance.now();
  let records: DnsRecord[];
  try {
    records = await dnsLookup(host);
  } catch {
    throw new SsrfError('blocked_address', `DNS resolution failed for ${host}`);
  }
  const dnsMs = Math.round(performance.now() - dnsStart);

  if (!records || records.length === 0) {
    throw new SsrfError('blocked_address', `DNS returned no records for ${host}`);
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new SsrfError(
        'blocked_address',
        `Hostname ${host} resolved to blocked IP ${record.address}`,
      );
    }
  }

  const first = records[0]!;
  return {
    url: parsed,
    hostname: host,
    port: effectivePort,
    pinnedIp: first.address,
    pinnedFamily: first.family,
    allIps: records,
    dnsMs,
  };
}
