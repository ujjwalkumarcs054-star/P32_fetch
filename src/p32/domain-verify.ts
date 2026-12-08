import dns from 'node:dns/promises';
import type { Pool } from 'pg';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { CONFIG_DEFAULTS, type ConfigLimits } from '../config.js';
import { ROBOTS_BLOCK_REASONS, type RobotsBlockReason } from '../fetch/extract.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';
import type { EdgarClient } from './edgar-client.js';

/**
 * The lists and limits below are aliases of the config defaults (single source: src/config.ts, documented in
 * docs/configuration.md). The functions in this file take the ACTIVE lists from a `rules` argument built from
 * the loaded config (domainVerifyRulesFromConfig); they fall back to these defaults when none is given.
 */
export const TECH_INDUSTRY_GROUPS = CONFIG_DEFAULTS.p32TechIndustryGroups;
export const CANDIDATE_TLDS = CONFIG_DEFAULTS.p32DomainVerifyTlds;
export const DEFAULT_MAX_FETCH_CALLS_PER_RUN = CONFIG_DEFAULTS.p32DomainVerifyMaxFetchCalls;
export const DEFAULT_MAX_CONSECUTIVE_NETWORK_FAILURES =
  CONFIG_DEFAULTS.p32DomainVerifyMaxConsecutiveNetworkFailures;
export const PARKED_DOMAINS = CONFIG_DEFAULTS.p32ParkedDomains;
export const FOR_SALE_PARKED_TEXT_PATTERNS = CONFIG_DEFAULTS.p32ForSalePatterns;
export const PLACEHOLDER_TEXT_PATTERNS = CONFIG_DEFAULTS.p32PlaceholderPatterns;
export const PARKED_TEXT_PATTERNS = [
  ...FOR_SALE_PARKED_TEXT_PATTERNS,
  ...PLACEHOLDER_TEXT_PATTERNS,
] as const;

/** Active lists for domain verification (a set env list replaces the default list). */
export interface DomainVerifyRules {
  tlds: readonly string[];
  parkedDomains: readonly string[];
  forSalePatterns: readonly string[];
  placeholderPatterns: readonly string[];
  techIndustryGroups: readonly string[];
}

export const DEFAULT_DOMAIN_VERIFY_RULES: DomainVerifyRules = {
  tlds: CONFIG_DEFAULTS.p32DomainVerifyTlds,
  parkedDomains: CONFIG_DEFAULTS.p32ParkedDomains,
  forSalePatterns: CONFIG_DEFAULTS.p32ForSalePatterns,
  placeholderPatterns: CONFIG_DEFAULTS.p32PlaceholderPatterns,
  techIndustryGroups: CONFIG_DEFAULTS.p32TechIndustryGroups,
};

export function domainVerifyRulesFromConfig(
  config: Pick<
    ConfigLimits,
    | 'p32DomainVerifyTlds'
    | 'p32ParkedDomains'
    | 'p32ForSalePatterns'
    | 'p32PlaceholderPatterns'
    | 'p32TechIndustryGroups'
  >,
): DomainVerifyRules {
  return {
    tlds: config.p32DomainVerifyTlds,
    parkedDomains: config.p32ParkedDomains,
    forSalePatterns: config.p32ForSalePatterns,
    placeholderPatterns: config.p32PlaceholderPatterns,
    techIndustryGroups: config.p32TechIndustryGroups,
  };
}

/** Per-run limits for verifyCompanyDomains, from config (CLI flags override them per run). */
export function domainVerifyLimitsFromConfig(
  config: Pick<
    ConfigLimits,
    | 'p32DomainVerifyLimitIssuers'
    | 'p32DomainVerifyMaxSecRequests'
    | 'p32DomainVerifyMaxFetchCalls'
    | 'p32DomainVerifyMaxConsecutiveNetworkFailures'
  >,
): {
  limitIssuers: number;
  maxSecRequestsPerRun: number;
  maxFetchCallsPerRun: number;
  maxConsecutiveNetworkFailures: number;
} {
  return {
    limitIssuers: config.p32DomainVerifyLimitIssuers,
    maxSecRequestsPerRun: config.p32DomainVerifyMaxSecRequests,
    maxFetchCallsPerRun: config.p32DomainVerifyMaxFetchCalls,
    maxConsecutiveNetworkFailures: config.p32DomainVerifyMaxConsecutiveNetworkFailures,
  };
}

const US_STATE_NAMES: Record<string, string> = {
  AL: 'alabama',
  AK: 'alaska',
  AZ: 'arizona',
  AR: 'arkansas',
  CA: 'california',
  CO: 'colorado',
  CT: 'connecticut',
  DE: 'delaware',
  FL: 'florida',
  GA: 'georgia',
  HI: 'hawaii',
  ID: 'idaho',
  IL: 'illinois',
  IN: 'indiana',
  IA: 'iowa',
  KS: 'kansas',
  KY: 'kentucky',
  LA: 'louisiana',
  ME: 'maine',
  MD: 'maryland',
  MA: 'massachusetts',
  MI: 'michigan',
  MN: 'minnesota',
  MS: 'mississippi',
  MO: 'missouri',
  MT: 'montana',
  NE: 'nebraska',
  NV: 'nevada',
  NH: 'new hampshire',
  NJ: 'new jersey',
  NM: 'new mexico',
  NY: 'new york',
  NC: 'north carolina',
  ND: 'north dakota',
  OH: 'ohio',
  OK: 'oklahoma',
  OR: 'oregon',
  PA: 'pennsylvania',
  RI: 'rhode island',
  SC: 'south carolina',
  SD: 'south dakota',
  TN: 'tennessee',
  TX: 'texas',
  UT: 'utah',
  VT: 'vermont',
  VA: 'virginia',
  WA: 'washington',
  WV: 'west virginia',
  WI: 'wisconsin',
  WY: 'wyoming',
  DC: 'district of columbia',
};

export interface DomainVerifyIssuer {
  accession_no: string;
  cik: string;
  company_name: string;
  normalized_name: string;
  hq_city: string | null;
  hq_state_or_country: string | null;
  industry_group: string | null;
  domain: string | null;
  domain_confidence: 'none' | 'guess' | 'verified';
  domain_source: string | null;
}

export interface FetchServicePageResult {
  ok: boolean;
  httpStatus: number;
  upstreamStatus?: number;
  finalUrl: string | null;
  title: string | null;
  text: string | null;
  error?: string;
  robotsReason?: RobotsBlockReason;
}

export interface DomainVerifyTestHooks {
  /** Code-injected DNS lookup (never read from env or config). */
  dnsLookup?: (hostname: string) => Promise<boolean>;
  /** Optional custom dispatcher for calling local HTTP FETCH server in tests/demos. */
  fetchDispatcher?: Dispatcher;
}

export interface VerifyDomainsOptions {
  pool: Pool;
  fetchBaseUrl: string;
  fetchToken: string;
  /** Live operator BOT_INFO_URL from config (must be set and must not contain example.com). */
  botInfoUrl?: string | null;
  edgarClient?: EdgarClient;
  maxFetchCallsPerRun?: number;
  maxSecRequestsPerRun?: number;
  maxConsecutiveNetworkFailures?: number;
  limitIssuers?: number;
  /** Active lists (from config). Defaults to the config default lists. */
  rules?: DomainVerifyRules;
  testHooks?: DomainVerifyTestHooks;
}

/**
 * Safety guard: refuses to run domain verification when BOT_INFO_URL is unset, empty,
 * invalid, or still points to placeholder domain example.com.
 */
export function assertValidBotInfoUrlForDomainVerify(
  botInfoUrl: string | null | undefined,
): string {
  const trimmed = botInfoUrl?.trim() ?? '';
  if (!trimmed) {
    throw new Error(
      'Refusing domain verification: BOT_INFO_URL is unset or empty. Set a real non-example.com BOT_INFO_URL in .env before making live website requests.',
    );
  }
  if (trimmed.toLowerCase().includes('example.com')) {
    throw new Error(
      'Refusing domain verification: BOT_INFO_URL contains placeholder domain example.com. Set a real non-example.com BOT_INFO_URL in .env before making live website requests.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      'Refusing domain verification: BOT_INFO_URL is not a valid http/https URL.',
    );
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(
      'Refusing domain verification: BOT_INFO_URL must use http:// or https:// with a valid hostname.',
    );
  }
  return parsed.toString();
}

export type DomainSource =
  | 'sec_submissions'
  | 'sec_submissions_placeholder'
  | 'name_candidate'
  | 'name_candidate_placeholder';

export interface IssuerVerificationOutcome {
  accessionNo: string;
  domain: string | null;
  confidence: 'none' | 'guess' | 'verified';
  source: DomainSource | null;
  corroboratingSignals: string[];
  reason: string;
}

export interface FetchOutcomeCounts {
  ok200: number;
  robots: number;
  unreachable: number;
  blocked_address: number;
  timeout: number;
  other: number;
}

export interface VerifyDomainsReport {
  checkedIssuers: number;
  aborted: boolean;
  abortReason: string | null;
  consecutiveNetworkFailures: number;
  verifiedCount: number;
  guessCount: number;
  noneCount: number;
  secRequestsUsed: number;
  maxSecRequestsPerRun: number;
  fetchCallsUsed: number;
  maxFetchCallsPerRun: number;
  fetchOutcomesByCategory: FetchOutcomeCounts;
  robotsBlockedCount: number;
  unreachableCount: number;
  robotsByReason: Partial<Record<RobotsBlockReason, number>>;
  parkedOrForSaleCount: number;
  placeholderCount: number;
  verifiedBySignal: Record<string, number>;
  skippedDueToSecCap: string[];
  skippedDueToFetchCap: string[];
  outcomes: IssuerVerificationOutcome[];
}

const VALID_ROBOTS_REASON_SET = new Set<string>(ROBOTS_BLOCK_REASONS);

function isRobotsUnreachableReason(reason: RobotsBlockReason | undefined): boolean {
  return (
    reason === 'robots_timeout' ||
    reason === 'robots_connection_error' ||
    reason === 'robots_too_large'
  );
}

function classifyFetchOutcomeCategory(page: FetchServicePageResult): {
  category: keyof FetchOutcomeCounts;
  isNetworkFailure: boolean;
  robotsReason?: RobotsBlockReason;
} {
  if (page.ok && page.httpStatus === 200 && (page.upstreamStatus ?? 200) === 200) {
    return { category: 'ok200', isNetworkFailure: false };
  }
  if (!page.ok) {
    const err = (page.error ?? '').toLowerCase();
    if (err === 'robots_disallowed') {
      const rr = page.robotsReason;
      if (isRobotsUnreachableReason(rr)) {
        return {
          category: 'unreachable',
          isNetworkFailure: true,
          ...(rr ? { robotsReason: rr } : {}),
        };
      }
      return {
        category: 'robots',
        isNetworkFailure: false,
        ...(rr ? { robotsReason: rr } : {}),
      };
    }
    if (err === 'blocked_address') {
      return { category: 'blocked_address', isNetworkFailure: false };
    }
    if (err === 'timeout' || err.includes('timed out') || err.includes('timeout')) {
      return { category: 'timeout', isNetworkFailure: true };
    }
    if (
      err === 'render_failed' ||
      (page.httpStatus >= 500 && err !== 'pool_busy') ||
      /econnrefused|econnreset|etimedout|ehostunreach|enetunreach|enotfound|eai_again|socket hang up|connect/i.test(
        err,
      )
    ) {
      return { category: 'other', isNetworkFailure: true };
    }
  }
  return { category: 'other', isNetworkFailure: false };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePhrase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsWholePhrase(haystackNormalized: string, needleNormalized: string): boolean {
  if (!haystackNormalized || !needleNormalized) return false;
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(needleNormalized)}(?:$|\\s)`);
  return re.test(haystackNormalized);
}

/**
 * Generates one candidate domain per configured TLD (default: .com .ai .io .co, so up to 4) strictly from
 * the company's normalized name. Never derives domains from any related person's name.
 */
export function generateCompanyDomainCandidates(
  normalizedName: string,
  rules: Pick<DomainVerifyRules, 'tlds'> = DEFAULT_DOMAIN_VERIFY_RULES,
): string[] {
  const slug = normalizedName.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (slug.length < 2) {
    return [];
  }
  return rules.tlds.map((tld) => `${slug}${tld}`);
}

export function normalizeDomainFromWebsite(rawWebsite: string | null | undefined): string | null {
  const raw = rawWebsite?.trim();
  if (!raw) return null;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !host.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost') {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

export function isParkedDomainHost(
  finalUrl?: string | null,
  rules: Pick<DomainVerifyRules, 'parkedDomains'> = DEFAULT_DOMAIN_VERIFY_RULES,
): string | null {
  if (!finalUrl) return null;
  try {
    const host = new URL(finalUrl).hostname.toLowerCase().replace(/\.$/, '');
    for (const parkedHost of rules.parkedDomains) {
      if (host === parkedHost || host.endsWith(`.${parkedHost}`)) {
        return host;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function isParkedOrPlaceholderPage(params: {
  finalUrl?: string | null;
  title?: string | null;
  text?: string | null;
  rules?: DomainVerifyRules;
}): { parked: boolean; category: 'for_sale_or_parked' | 'placeholder' | null; reason: string | null } {
  const rules = params.rules ?? DEFAULT_DOMAIN_VERIFY_RULES;
  const matchedParkedHost = isParkedDomainHost(params.finalUrl, rules);
  if (matchedParkedHost) {
    return {
      parked: true,
      category: 'for_sale_or_parked',
      reason: `redirected to parked/marketplace host ${matchedParkedHost}`,
    };
  }

  const combinedLower = `${params.title ?? ''} ${params.text ?? ''}`
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (!combinedLower) {
    return { parked: true, category: 'for_sale_or_parked', reason: 'empty title and text' };
  }

  for (const pattern of rules.forSalePatterns) {
    if (combinedLower.includes(pattern)) {
      return {
        parked: true,
        category: 'for_sale_or_parked',
        reason: `matched parked/for-sale pattern "${pattern}"`,
      };
    }
  }

  for (const pattern of rules.placeholderPatterns) {
    if (combinedLower.includes(pattern)) {
      return {
        parked: true,
        category: 'placeholder',
        reason: `matched placeholder pattern "${pattern}"`,
      };
    }
  }

  const words = combinedLower.split(' ').filter(Boolean);
  if (words.length < 3) {
    return {
      parked: true,
      category: 'for_sale_or_parked',
      reason: 'trivial placeholder content (< 3 words)',
    };
  }

  return { parked: false, category: null, reason: null };
}

export function evaluatePageVerification(params: {
  issuer: Pick<
    DomainVerifyIssuer,
    'company_name' | 'normalized_name' | 'hq_city' | 'hq_state_or_country'
  >;
  page: FetchServicePageResult;
  source: 'sec_submissions' | 'name_candidate';
  rules?: DomainVerifyRules;
}): {
  confidence: 'none' | 'guess' | 'verified';
  isPlaceholder: boolean;
  isParkedOrForSale: boolean;
  isRobotsBlocked: boolean;
  corroboratingSignals: string[];
  reason: string;
} {
  if (!params.page.ok || params.page.httpStatus !== 200 || (params.page.upstreamStatus ?? 200) !== 200) {
    const errLower = (params.page.error ?? '').toLowerCase();
    const isRobotsBlocked =
      errLower === 'robots_disallowed' || errLower.includes('robots');
    return {
      confidence: 'none',
      isPlaceholder: false,
      isParkedOrForSale: false,
      isRobotsBlocked,
      corroboratingSignals: [],
      reason:
        params.page.error ??
        `unreachable or non-200 HTTP (${params.page.upstreamStatus ?? params.page.httpStatus})`,
    };
  }

  const parkedCheck = isParkedOrPlaceholderPage({
    finalUrl: params.page.finalUrl,
    title: params.page.title,
    text: params.page.text,
    ...(params.rules ? { rules: params.rules } : {}),
  });

  if (parkedCheck.category === 'for_sale_or_parked') {
    return {
      confidence: 'none',
      isPlaceholder: false,
      isParkedOrForSale: true,
      isRobotsBlocked: false,
      corroboratingSignals: [],
      reason: parkedCheck.reason ?? 'parked/for-sale page',
    };
  }

  const rawCombined = `${params.page.title ?? ''}\n${params.page.text ?? ''}`;
  const normCombined = normalizePhrase(rawCombined);
  const normCompany = normalizePhrase(params.issuer.normalized_name || params.issuer.company_name);
  const companyNameMatched = normCompany.length >= 2 && containsWholePhrase(normCombined, normCompany);

  // Placeholder / coming-soon pages may NEVER be marked 'verified' (even for sec_submissions).
  // They yield 'guess' when the company name appears on the page, otherwise 'none'.
  if (parkedCheck.category === 'placeholder') {
    if (companyNameMatched) {
      return {
        confidence: 'guess',
        isPlaceholder: true,
        isParkedOrForSale: false,
        isRobotsBlocked: false,
        corroboratingSignals: [],
        reason: `${parkedCheck.reason}; company name matched on placeholder page`,
      };
    }
    return {
      confidence: 'none',
      isPlaceholder: true,
      isParkedOrForSale: false,
      isRobotsBlocked: false,
      corroboratingSignals: [],
      reason: `${parkedCheck.reason}; page did not match company name`,
    };
  }

  if (params.source === 'sec_submissions') {
    return {
      confidence: 'verified',
      isPlaceholder: false,
      isParkedOrForSale: false,
      isRobotsBlocked: false,
      corroboratingSignals: ['sec_submissions'],
      reason: 'reachable non-parked SEC submissions website',
    };
  }

  if (!companyNameMatched) {
    return {
      confidence: 'none',
      isPlaceholder: false,
      isParkedOrForSale: false,
      isRobotsBlocked: false,
      corroboratingSignals: [],
      reason: 'page did not match company name',
    };
  }

  const signals: string[] = [];

  // Corroborating signal 1: HQ city on page
  const hqCityNorm = params.issuer.hq_city ? normalizePhrase(params.issuer.hq_city) : '';
  if (hqCityNorm.length >= 3 && containsWholePhrase(normCombined, hqCityNorm)) {
    signals.push('hq_city');
  }

  // Corroborating signal 2: HQ state code (case-sensitive 2-letter US abbr) or full state/region name
  const stateRaw = params.issuer.hq_state_or_country?.trim() ?? '';
  if (stateRaw.length === 2 && US_STATE_NAMES[stateRaw.toUpperCase()]) {
    const abbr = stateRaw.toUpperCase();
    const fullName = US_STATE_NAMES[abbr]!;
    const abbrRe = new RegExp(`(?:^|[^A-Za-z])${escapeRegExp(abbr)}(?:$|[^A-Za-z])`);
    if (abbrRe.test(rawCombined) || containsWholePhrase(normCombined, fullName)) {
      signals.push('hq_state');
    }
  } else if (stateRaw.length >= 3) {
    if (containsWholePhrase(normCombined, normalizePhrase(stateRaw))) {
      signals.push('hq_state');
    }
  }

  // Corroborating signal 3: exact legal company_name (requires distinct legal name form beyond bare stem)
  const legalNorm = normalizePhrase(params.issuer.company_name);
  if (
    legalNorm.length > normCompany.length &&
    containsWholePhrase(normCombined, legalNorm)
  ) {
    signals.push('legal_name');
  }

  if (signals.length > 0) {
    return {
      confidence: 'verified',
      isPlaceholder: false,
      isParkedOrForSale: false,
      isRobotsBlocked: false,
      corroboratingSignals: signals,
      reason: `company name matched with corroborating signal(s): ${signals.join(', ')}`,
    };
  }

  return {
    confidence: 'guess',
    isPlaceholder: false,
    isParkedOrForSale: false,
    isRobotsBlocked: false,
    corroboratingSignals: [],
    reason: 'company name matched without corroborating signal',
  };
}

async function fetchViaFetchService(params: {
  fetchBaseUrl: string;
  fetchToken: string;
  targetUrl: string;
  dispatcher?: Dispatcher;
}): Promise<FetchServicePageResult> {
  try {
    const endpoint = `${params.fetchBaseUrl.replace(/\/+$/, '')}/v1/fetch`;
    const res = await undiciFetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${params.fetchToken}`,
      },
      // Phase 8 strictly uses mode: "static" (no render fallback).
      body: JSON.stringify({ url: params.targetUrl, mode: 'static' }),
      ...(params.dispatcher ? { dispatcher: params.dispatcher } : {}),
    });

    const data = (await res.json()) as {
      status?: number;
      final_url?: string | null;
      title?: string | null;
      text?: string | null;
      error?: string;
      robots_reason?: string;
      message?: string;
    };

    if (res.status !== 200) {
      const robotsReason =
        typeof data.robots_reason === 'string' && VALID_ROBOTS_REASON_SET.has(data.robots_reason)
          ? (data.robots_reason as RobotsBlockReason)
          : undefined;
      return {
        ok: false,
        httpStatus: res.status,
        finalUrl: null,
        title: null,
        text: null,
        error: data.error ?? `fetch service HTTP ${res.status}`,
        ...(robotsReason ? { robotsReason } : {}),
      };
    }

    return {
      ok: true,
      httpStatus: 200,
      upstreamStatus: data.status ?? 200,
      finalUrl: data.final_url ?? params.targetUrl,
      title: data.title ?? null,
      text: data.text ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 500,
      finalUrl: null,
      title: null,
      text: null,
      error: sanitizeErrorMessage(err),
    };
  }
}

async function defaultDnsResolves(hostname: string): Promise<boolean> {
  try {
    const records = await dns.lookup(hostname, { all: true });
    return records.length > 0;
  } catch {
    return false;
  }
}

async function fetchSecSubmissionWebsite(
  edgarClient: EdgarClient | undefined,
  cik: string,
): Promise<string | null> {
  if (!edgarClient) return null;
  const cikPadded = cik.replace(/\D/g, '').padStart(10, '0');
  const url = `https://data.sec.gov/submissions/CIK${cikPadded}.json`;
  try {
    const res = await edgarClient.getText(url, { allowNotFound: true });
    if (res.status !== 200 || !res.body) return null;
    const json = JSON.parse(res.body) as {
      website?: unknown;
      investorWebsite?: unknown;
    };
    const website = typeof json.website === 'string' ? normalizeDomainFromWebsite(json.website) : null;
    if (website) return website;
    const inv =
      typeof json.investorWebsite === 'string'
        ? normalizeDomainFromWebsite(json.investorWebsite)
        : null;
    return inv;
  } catch {
    return null;
  }
}

async function persistDomainResult(
  pool: Pool,
  accessionNo: string,
  result: {
    domain: string | null;
    confidence: 'none' | 'guess' | 'verified';
    source: string | null;
    corroboratingSignals: string[];
  },
): Promise<boolean> {
  // Safety rules:
  // 1. Never store a domain when confidence is 'none'.
  // 2. Never overwrite a row with domain_source = 'manual'.
  const persistedDomain = result.confidence === 'none' ? null : result.domain;
  const persistedSource = result.confidence === 'none' ? null : result.source;
  const persistedSignals = result.confidence === 'verified' ? result.corroboratingSignals : [];

  const res = await pool.query(
    `UPDATE "signals".funding_events
     SET domain = $2,
         domain_confidence = $3,
         domain_source = $4,
         domain_corroborating_signals = $5
     WHERE accession_no = $1
       AND COALESCE(domain_source, '') <> 'manual'`,
    [accessionNo, persistedDomain, result.confidence, persistedSource, persistedSignals],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Derives and verifies company domains for in-scope non-fund technology-group Form D issuers:
 * 1. Tries SEC submissions.json website/investorWebsite via EdgarClient.
 * 2. Generates <= 4 domain candidates from normalized company name ONLY (never related persons).
 * 3. Fetches candidate homepages strictly through POST /v1/fetch (mode: "static").
 */
export async function verifyCompanyDomains(
  opts: VerifyDomainsOptions,
): Promise<VerifyDomainsReport> {
  assertValidBotInfoUrlForDomainVerify(opts.botInfoUrl);
  const rules = opts.rules ?? DEFAULT_DOMAIN_VERIFY_RULES;
  const maxFetchCallsPerRun = opts.maxFetchCallsPerRun ?? DEFAULT_MAX_FETCH_CALLS_PER_RUN;
  const maxSecRequestsPerRun =
    opts.maxSecRequestsPerRun ?? CONFIG_DEFAULTS.p32DomainVerifyMaxSecRequests;
  const maxConsecutiveNetworkFailures =
    opts.maxConsecutiveNetworkFailures ?? DEFAULT_MAX_CONSECUTIVE_NETWORK_FAILURES;
  const limitIssuers = opts.limitIssuers ?? CONFIG_DEFAULTS.p32DomainVerifyLimitIssuers;
  const dnsLookup = opts.testHooks?.dnsLookup ?? defaultDnsResolves;

  const issuersRes = await opts.pool.query<DomainVerifyIssuer>(
    `SELECT accession_no, cik, company_name, normalized_name,
            hq_city, hq_state_or_country, industry_group,
            domain, domain_confidence, domain_source
     FROM "signals".funding_events
     WHERE form_type = 'D'
       AND NOT is_fund
       AND NOT looks_like_vehicle
       AND NOT orphan_amendment
       AND NOT deleted_in_sec_index
       AND COALESCE(domain_source, '') <> 'manual'
       AND domain_confidence = 'none'
       AND industry_group = ANY($1::text[])
     ORDER BY filed_date DESC, id DESC
     LIMIT $2`,
    [[...rules.techIndustryGroups], limitIssuers],
  );

  let secRequestsUsed = 0;
  let fetchCallsUsed = 0;
  let consecutiveNetworkFailures = 0;
  let aborted = false;
  let abortReason: string | null = null;
  let verifiedCount = 0;
  let guessCount = 0;
  let noneCount = 0;
  let robotsBlockedCount = 0;
  let unreachableCount = 0;
  let parkedOrForSaleCount = 0;
  let placeholderCount = 0;
  const fetchOutcomesByCategory: FetchOutcomeCounts = {
    ok200: 0,
    robots: 0,
    unreachable: 0,
    blocked_address: 0,
    timeout: 0,
    other: 0,
  };
  const robotsByReason: Partial<Record<RobotsBlockReason, number>> = {};
  const verifiedBySignal: Record<string, number> = {};
  const skippedDueToSecCap: string[] = [];
  const skippedDueToFetchCap: string[] = [];
  const outcomes: IssuerVerificationOutcome[] = [];

  const attemptDomainFetch = async (
    issuer: DomainVerifyIssuer,
    domain: string,
    source: 'sec_submissions' | 'name_candidate',
  ): Promise<ReturnType<typeof evaluatePageVerification>> => {
    fetchCallsUsed += 1;
    const page = await fetchViaFetchService({
      fetchBaseUrl: opts.fetchBaseUrl,
      fetchToken: opts.fetchToken,
      targetUrl: `https://${domain}/`,
      ...(opts.testHooks?.fetchDispatcher ? { dispatcher: opts.testHooks.fetchDispatcher } : {}),
    });

    const outcomeInfo = classifyFetchOutcomeCategory(page);
    fetchOutcomesByCategory[outcomeInfo.category] += 1;
    if (outcomeInfo.robotsReason) {
      robotsByReason[outcomeInfo.robotsReason] =
        (robotsByReason[outcomeInfo.robotsReason] ?? 0) + 1;
    }
    if (outcomeInfo.isNetworkFailure) {
      consecutiveNetworkFailures += 1;
    } else {
      consecutiveNetworkFailures = 0;
    }

    const evalRes = evaluatePageVerification({ issuer, page, source, rules });
    if (outcomeInfo.category === 'robots') {
      robotsBlockedCount += 1;
    } else if (outcomeInfo.category === 'unreachable') {
      unreachableCount += 1;
    }
    if (evalRes.isParkedOrForSale) parkedOrForSaleCount += 1;
    if (evalRes.isPlaceholder) placeholderCount += 1;

    if (consecutiveNetworkFailures >= maxConsecutiveNetworkFailures) {
      aborted = true;
      abortReason = `Aborted domain verification: ${consecutiveNetworkFailures} consecutive fetch calls failed with network errors (timeouts or connection failures); verify outbound IPv4 route`;
    }
    return evalRes;
  };

  for (const issuer of issuersRes.rows) {
    if (aborted) {
      break;
    }
    if (issuer.domain_source === 'manual') {
      continue;
    }

    if (opts.edgarClient && secRequestsUsed >= maxSecRequestsPerRun) {
      skippedDueToSecCap.push(issuer.accession_no);
      continue;
    }

    if (fetchCallsUsed >= maxFetchCallsPerRun) {
      skippedDueToFetchCap.push(issuer.accession_no);
      continue;
    }

    let decided: IssuerVerificationOutcome | null = null;
    let bestGuess: IssuerVerificationOutcome | null = null;

    // 1. Check SEC submissions.json website/investorWebsite
    if (opts.edgarClient) {
      secRequestsUsed += 1;
    }
    const secWebsiteDomain = await fetchSecSubmissionWebsite(opts.edgarClient, issuer.cik);
    if (secWebsiteDomain) {
      if (fetchCallsUsed >= maxFetchCallsPerRun) {
        skippedDueToFetchCap.push(issuer.accession_no);
        continue;
      }
      const evalRes = await attemptDomainFetch(issuer, secWebsiteDomain, 'sec_submissions');
      if (aborted) {
        break;
      }
      if (evalRes.confidence === 'verified') {
        decided = {
          accessionNo: issuer.accession_no,
          domain: secWebsiteDomain,
          confidence: 'verified',
          source: 'sec_submissions',
          corroboratingSignals: evalRes.corroboratingSignals,
          reason: evalRes.reason,
        };
      } else if (evalRes.confidence === 'guess') {
        bestGuess = {
          accessionNo: issuer.accession_no,
          domain: secWebsiteDomain,
          confidence: 'guess',
          source: evalRes.isPlaceholder ? 'sec_submissions_placeholder' : 'sec_submissions',
          corroboratingSignals: [],
          reason: evalRes.reason,
        };
      }
    }

    // 2. Fallback: up to 4 candidates derived strictly from company normalized_name
    if (!decided && !aborted) {
      const candidates = generateCompanyDomainCandidates(issuer.normalized_name, rules);
      let hitCapDuringCandidates = false;

      for (const candidateDomain of candidates) {
        const resolves = await dnsLookup(candidateDomain);
        if (!resolves) {
          continue;
        }
        if (fetchCallsUsed >= maxFetchCallsPerRun) {
          hitCapDuringCandidates = true;
          break;
        }

        const evalRes = await attemptDomainFetch(issuer, candidateDomain, 'name_candidate');
        if (aborted) {
          break;
        }

        if (evalRes.confidence === 'verified') {
          decided = {
            accessionNo: issuer.accession_no,
            domain: candidateDomain,
            confidence: 'verified',
            source: 'name_candidate',
            corroboratingSignals: evalRes.corroboratingSignals,
            reason: evalRes.reason,
          };
          break;
        }
        if (evalRes.confidence === 'guess' && !bestGuess) {
          bestGuess = {
            accessionNo: issuer.accession_no,
            domain: candidateDomain,
            confidence: 'guess',
            source: evalRes.isPlaceholder ? 'name_candidate_placeholder' : 'name_candidate',
            corroboratingSignals: [],
            reason: evalRes.reason,
          };
        }
      }

      if (aborted) {
        break;
      }

      if (!decided) {
        if (bestGuess) {
          decided = bestGuess;
        } else if (hitCapDuringCandidates) {
          skippedDueToFetchCap.push(issuer.accession_no);
          continue;
        }
      }
    }

    if (aborted) {
      break;
    }

    if (!decided) {
      decided = {
        accessionNo: issuer.accession_no,
        domain: null,
        confidence: 'none',
        source: null,
        corroboratingSignals: [],
        reason: 'no verified or guess domain matched',
      };
    }

    await persistDomainResult(opts.pool, issuer.accession_no, {
      domain: decided.domain,
      confidence: decided.confidence,
      source: decided.source,
      corroboratingSignals: decided.corroboratingSignals,
    });

    if (decided.confidence === 'verified') {
      verifiedCount += 1;
      for (const sig of decided.corroboratingSignals) {
        verifiedBySignal[sig] = (verifiedBySignal[sig] ?? 0) + 1;
      }
    } else if (decided.confidence === 'guess') {
      guessCount += 1;
    } else {
      noneCount += 1;
    }

    outcomes.push(decided);
  }

  return {
    checkedIssuers: issuersRes.rows.length,
    aborted,
    abortReason,
    consecutiveNetworkFailures,
    verifiedCount,
    guessCount,
    noneCount,
    secRequestsUsed,
    maxSecRequestsPerRun,
    fetchCallsUsed,
    maxFetchCallsPerRun,
    fetchOutcomesByCategory,
    robotsBlockedCount,
    unreachableCount,
    robotsByReason,
    parkedOrForSaleCount,
    placeholderCount,
    verifiedBySignal,
    skippedDueToSecCap,
    skippedDueToFetchCap,
    outcomes,
  };
}
