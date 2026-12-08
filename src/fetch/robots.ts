import { CONFIG_DEFAULTS } from '../config.js';
import { FetchServiceError, ROBOTS_BLOCK_REASONS, type RobotsBlockReason } from './extract.js';
import { safeFetchStatic, type SafeFetchTestHooks } from './safe-fetch.js';

export { ROBOTS_BLOCK_REASONS, type RobotsBlockReason };

/**
 * Configurable in-code hard denylist (always enforced, no override).
 * Covers social/professional networks, banks, and government login portals (Section 2.5).
 */
export const HARD_DENYLIST_DOMAINS: readonly string[] = [
  // Social & professional networks
  'facebook.com',
  'fb.com',
  'instagram.com',
  'threads.net',
  'linkedin.com',
  'x.com',
  'twitter.com',
  'tiktok.com',
  'snapchat.com',
  'reddit.com',
  'pinterest.com',
  'quora.com',
  // Banks & financial login portals
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citibank.com',
  'citi.com',
  'capitalone.com',
  'americanexpress.com',
  'paypal.com',
  'hdfcbank.com',
  'icicibank.com',
  'sbi.co.in',
  'onlinesbi.sbi',
  'hsbc.com',
  'barclays.co.uk',
  // Government login portals
  'login.gov',
  'irs.gov',
  'ssa.gov',
  'usajobs.gov',
  'gov.uk',
  'service.gov.uk',
  'uidai.gov.in',
  'incometax.gov.in',
  'my.gov.au',
  'canada.ca',
];

export function isDenylistedHostname(
  rawHostname: string,
  denylist: readonly string[] = HARD_DENYLIST_DOMAINS,
): boolean {
  const host = rawHostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host) return false;
  for (const domain of denylist) {
    const d = domain.toLowerCase();
    if (host === d || host.endsWith(`.${d}`)) {
      return true;
    }
  }
  return false;
}

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface ParsedRobots {
  rules: RobotsRule[];
  crawlDelayMs: number | null;
  ruleGroup: 'user_agent' | 'wildcard';
}

export function parseRobotsTxt(
  content: string,
  botName = 'namekartfetch',
  crawlDelayCapMs: number = CONFIG_DEFAULTS.crawlDelayCapMs,
): ParsedRobots {
  const lines = content.split(/\r?\n/);
  interface Group {
    agents: string[];
    rules: RobotsRule[];
    crawlDelayMs: number | null;
  }

  const groups: Group[] = [];
  let current: Group | null = null;
  let sawRuleInCurrent = false;

  for (const rawLine of lines) {
    const hashIdx = rawLine.indexOf('#');
    const clean = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
    if (!clean) {
      if (current && sawRuleInCurrent) {
        current = null;
        sawRuleInCurrent = false;
      }
      continue;
    }

    const colonIdx = clean.indexOf(':');
    if (colonIdx <= 0) continue;
    const directive = clean.slice(0, colonIdx).trim().toLowerCase();
    const value = clean.slice(colonIdx + 1).trim();

    if (directive === 'user-agent') {
      if (!current || sawRuleInCurrent) {
        current = { agents: [], rules: [], crawlDelayMs: null };
        groups.push(current);
        sawRuleInCurrent = false;
      }
      if (value) {
        current.agents.push(value.toLowerCase());
      }
      continue;
    }

    if (!current) continue;
    sawRuleInCurrent = true;

    if (directive === 'disallow') {
      if (value === '') {
        // Empty Disallow: allows all
        current.rules.push({ allow: true, pattern: '/' });
      } else {
        current.rules.push({ allow: false, pattern: value });
      }
    } else if (directive === 'allow') {
      if (value !== '') {
        current.rules.push({ allow: true, pattern: value });
      }
    } else if (directive === 'crawl-delay') {
      const sec = Number.parseFloat(value);
      if (Number.isFinite(sec) && sec > 0) {
        const ms = Math.min(Math.round(sec * 1000), crawlDelayCapMs);
        current.crawlDelayMs =
          current.crawlDelayMs === null ? ms : Math.max(current.crawlDelayMs, ms);
      }
    }
  }

  const targetAgent = botName.toLowerCase();
  const specific = groups.filter((g) =>
    g.agents.some((a) => a !== '*' && (targetAgent === a || targetAgent.startsWith(a) || a.startsWith(targetAgent))),
  );
  const wildcard = groups.filter((g) => g.agents.includes('*'));
  const ruleGroup: 'user_agent' | 'wildcard' = specific.length > 0 ? 'user_agent' : 'wildcard';
  const selected = specific.length > 0 ? specific : wildcard;

  const rules: RobotsRule[] = [];
  let crawlDelayMs: number | null = null;
  for (const g of selected) {
    rules.push(...g.rules);
    if (g.crawlDelayMs !== null) {
      crawlDelayMs = crawlDelayMs === null ? g.crawlDelayMs : Math.max(crawlDelayMs, g.crawlDelayMs);
    }
  }

  return { rules, crawlDelayMs, ruleGroup };
}

function matchRobotsPattern(pathAndQuery: string, pattern: string): boolean {
  const anchoredEnd = pattern.endsWith('$');
  const raw = anchoredEnd ? pattern.slice(0, -1) : pattern;
  const parts = raw.split('*');

  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i === 0) {
      if (!pathAndQuery.startsWith(part)) {
        return false;
      }
      pos = part.length;
    } else if (part === '') {
      continue;
    } else {
      const idx = pathAndQuery.indexOf(part, pos);
      if (idx === -1) {
        return false;
      }
      pos = idx + part.length;
    }
  }

  if (anchoredEnd && !pattern.endsWith('*$')) {
    return pos === pathAndQuery.length;
  }
  return true;
}

export function isPathAllowedByRobots(pathAndQuery: string, parsed: ParsedRobots): boolean {
  let bestScore = -1;
  let bestAllow = true;

  for (const rule of parsed.rules) {
    if (!matchRobotsPattern(pathAndQuery, rule.pattern)) {
      continue;
    }
    const score = rule.pattern.length;
    if (score > bestScore || (score === bestScore && rule.allow)) {
      bestScore = score;
      bestAllow = rule.allow;
    }
  }

  return bestAllow;
}

export interface RobotsCheckResult {
  allowed: boolean;
  checked_at: string;
  crawlDelayMs: number | null;
}

interface CacheEntry {
  kind: 'parsed' | 'allow_all' | 'fail_closed';
  parsed?: ParsedRobots;
  expiresAt: number;
  checkedAtIso: string;
  reason?: string;
  robotsReason?: RobotsBlockReason;
}

function classifyRobotsStatusReason(status: number): RobotsBlockReason {
  if (status === 401 || status === 403) return 'robots_http_401_403';
  if (status === 429) return 'robots_http_429';
  if (status >= 500 && status <= 599) return 'robots_http_5xx';
  return 'robots_http_other';
}

function classifyRobotsErrorReason(err: unknown): RobotsBlockReason {
  if (err instanceof FetchServiceError) {
    if (err.code === 'blocked_by_site') {
      if (err.upstreamStatus !== undefined) {
        return classifyRobotsStatusReason(err.upstreamStatus);
      }
      return 'robots_http_401_403';
    }
    // robots.txt over the 512 KB wire / 1 MB decompressed caps: its own bucket (reporting only; still fail-closed).
    if (err.code === 'too_large') {
      return 'robots_too_large';
    }
    if (
      err.code === 'timeout' ||
      /timed out|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(
        err.message,
      )
    ) {
      return 'robots_timeout';
    }
    if (err.code === 'robots_disallowed') {
      return err.robotsReason ?? 'denylist';
    }
    return 'robots_connection_error';
  }
  if (
    err instanceof Error &&
    (err.name === 'AbortError' ||
      err.name === 'TimeoutError' ||
      /timed out|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(
        err.message,
      ))
  ) {
    return 'robots_timeout';
  }
  return 'robots_connection_error';
}

export interface RobotsCheckerOptions {
  userAgent: string;
  /** Defaults come from config (ROBOTS_CACHE_TTL_MS, ROBOTS_NEGATIVE_CACHE_TTL_MS, ROBOTS_FETCH_TIMEOUT_MS, ...). */
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  fetchTimeoutMs?: number;
  crawlDelayCapMs?: number;
  maxRedirects?: number;
  denylist?: readonly string[];
  now?: () => number;
  testHooks?: SafeFetchTestHooks;
}

export class RobotsChecker {
  private readonly userAgent: string;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly crawlDelayCapMs: number;
  private readonly maxRedirects: number;
  private readonly denylist: readonly string[];
  private readonly now: () => number;
  private readonly testHooks: SafeFetchTestHooks | undefined;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry>>();

  constructor(options: RobotsCheckerOptions) {
    this.userAgent = options.userAgent;
    this.positiveTtlMs = options.positiveTtlMs ?? CONFIG_DEFAULTS.robotsCacheTtlMs;
    this.negativeTtlMs = options.negativeTtlMs ?? CONFIG_DEFAULTS.robotsNegativeCacheTtlMs;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? CONFIG_DEFAULTS.robotsFetchTimeoutMs;
    this.crawlDelayCapMs = options.crawlDelayCapMs ?? CONFIG_DEFAULTS.crawlDelayCapMs;
    this.maxRedirects = options.maxRedirects ?? CONFIG_DEFAULTS.fetchMaxRedirects;
    this.denylist = options.denylist ?? HARD_DENYLIST_DOMAINS;
    this.now = options.now ?? (() => Date.now());
    this.testHooks = options.testHooks;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async fetchOriginEntry(origin: string): Promise<CacheEntry> {
    const nowMs = this.now();
    const checkedAtIso = new Date(nowMs).toISOString();
    const robotsUrl = `${origin}/robots.txt`;

    try {
      const res = await safeFetchStatic(
        {
          url: robotsUrl,
          include: ['text'],
          maxBytes: 512 * 1024,
          timeoutMs: this.fetchTimeoutMs,
          userAgent: this.userAgent,
          maxDecompressedBytes: 1024 * 1024,
          maxRedirects: this.maxRedirects,
        },
        this.testHooks,
      );

      if (res.status === 200) {
        const parsed = parseRobotsTxt(res.internal.body, 'namekartfetch', this.crawlDelayCapMs);
        return {
          kind: 'parsed',
          parsed,
          expiresAt: nowMs + this.positiveTtlMs,
          checkedAtIso,
        };
      }

      if (res.status === 404 || res.status === 410) {
        return {
          kind: 'allow_all',
          expiresAt: nowMs + this.positiveTtlMs,
          checkedAtIso,
        };
      }

      // Fail closed on 5xx or unexpected non-200/404/410 statuses
      const httpReason = classifyRobotsStatusReason(res.status);
      return {
        kind: 'fail_closed',
        expiresAt: nowMs + this.negativeTtlMs,
        checkedAtIso,
        reason: `robots.txt returned HTTP ${res.status}`,
        robotsReason: httpReason,
      };
    } catch (err) {
      if (err instanceof FetchServiceError && (err.code === 'bad_scheme' || err.code === 'blocked_address')) {
        throw err;
      }
      // Fail closed on 429/403 (blocked_by_site), timeout, or network error
      const catchReason = classifyRobotsErrorReason(err);
      return {
        kind: 'fail_closed',
        expiresAt: nowMs + this.negativeTtlMs,
        checkedAtIso,
        reason: 'robots.txt unreachable, timed out, or rate-limited',
        robotsReason: catchReason,
      };
    }
  }

  private async getOriginEntry(origin: string): Promise<CacheEntry> {
    const existing = this.cache.get(origin);
    if (existing && existing.expiresAt > this.now()) {
      return existing;
    }

    const pending = this.inFlight.get(origin);
    if (pending) {
      return pending;
    }

    const promise = this.fetchOriginEntry(origin)
      .then((entry) => {
        this.cache.set(origin, entry);
        return entry;
      })
      .finally(() => {
        this.inFlight.delete(origin);
      });

    this.inFlight.set(origin, promise);
    return promise;
  }

  async checkUrl(rawUrl: string): Promise<RobotsCheckResult> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new FetchServiceError('bad_scheme', 'Malformed URL', 400);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new FetchServiceError('bad_scheme', `Disallowed URL scheme: ${parsed.protocol}`, 400);
    }

    if (isDenylistedHostname(parsed.hostname, this.denylist)) {
      throw new FetchServiceError(
        'robots_disallowed',
        `Domain is on the hard denylist: ${parsed.hostname}`,
        403,
        undefined,
        undefined,
        'denylist',
      );
    }

    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    const entry = await this.getOriginEntry(origin);

    if (entry.kind === 'fail_closed') {
      throw new FetchServiceError(
        'robots_disallowed',
        entry.reason ?? 'robots.txt check failed closed',
        403,
        undefined,
        undefined,
        entry.robotsReason ?? 'robots_connection_error',
      );
    }

    if (entry.kind === 'allow_all') {
      return {
        allowed: true,
        checked_at: entry.checkedAtIso,
        crawlDelayMs: null,
      };
    }

    const pathAndQuery = `${parsed.pathname || '/'}${parsed.search}`;
    const allowed = isPathAllowedByRobots(pathAndQuery, entry.parsed!);
    if (!allowed) {
      const disallowReason: RobotsBlockReason =
        entry.parsed!.ruleGroup === 'user_agent' ? 'disallow_user_agent' : 'disallow_wildcard';
      throw new FetchServiceError(
        'robots_disallowed',
        `Path disallowed by robots.txt: ${parsed.pathname || '/'}`,
        403,
        undefined,
        undefined,
        disallowReason,
      );
    }

    return {
      allowed: true,
      checked_at: entry.checkedAtIso,
      crawlDelayMs: entry.parsed!.crawlDelayMs,
    };
  }
}
