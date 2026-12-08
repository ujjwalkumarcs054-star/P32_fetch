import type { Pool } from 'pg';
import { Agent, fetch as undiciFetch, type Dispatcher, type Response as UndiciResponse } from 'undici';
import { CONFIG_DEFAULTS, SEC_RATE_CEILING_RPS, type ConfigLimits } from '../config.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

export const SEC_RATE_ADVISORY_LOCK_ID = 70320001;

export const ALLOWED_SEC_ORIGINS = new Set<string>([
  'https://www.sec.gov',
  'https://data.sec.gov',
]);

/** Aliases of the config defaults (single source: src/config.ts). */
export const SEC_PAUSE_ON_BLOCK_MS = CONFIG_DEFAULTS.secPauseOnBlockMs;
export const SEC_DEFAULT_MAX_XML_BYTES = CONFIG_DEFAULTS.formDMaxBytes;

export type EdgarErrorCode =
  | 'missing_user_agent'
  | 'blocked_sec_host'
  | 'blocked_redirect'
  | 'sec_rate_limited'
  | 'request_budget_exceeded'
  | 'filing_not_found'
  | 'xml_too_large'
  | 'sec_fetch_failed'
  | 'invalid_index';

export class EdgarClientError extends Error {
  constructor(
    public readonly code: EdgarErrorCode,
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'EdgarClientError';
  }
}

export interface DailyIndexEntry {
  formType: 'D' | 'D/A';
  companyName: string;
  cik: string;
  dateFiled: string;
  fileName: string;
  accessionNo: string;
  primaryXmlUrl: string;
  indexJsonUrl: string;
}

export interface DailyIndexResult {
  day: string;
  indexUrl: string;
  skipped: boolean;
  skipReason?: 'weekend_or_holiday_404';
  entries: DailyIndexEntry[];
}

export interface XmlFetchResult {
  url: string;
  rawXml: string;
  usedFallbackIndexJson: boolean;
  fallbackSourceUrl: string | null;
}

export interface EdgarTestHooks {
  /** Optional custom undici Dispatcher (code-only; never read from env or config). */
  createDispatcher?: () => Dispatcher;
  /** Optional deterministic clock for unit tests. */
  nowMs?: () => number;
  /** Optional deterministic sleep hook for unit tests. */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SecRateGate {
  readonly kind: 'postgres' | 'memory-test';
  acquireSlot(minIntervalMs: number): Promise<void>;
  triggerPause(pauseMs: number): Promise<void>;
}

/**
 * Shared cross-process Postgres SEC rate limiter.
 * Reserves the next slot in a short transaction guarded by pg_advisory_xact_lock
 * on signals.sec_rate_limit_state, then sleeps strictly outside the transaction.
 */
export function createPgSecRateGate(
  pool: Pool,
  opts?: { sleepFn?: (ms: number) => Promise<void> },
): SecRateGate {
  const sleepFn =
    opts?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return {
    kind: 'postgres',
    async acquireSlot(minIntervalMs: number): Promise<void> {
      let waitMs = 0;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [SEC_RATE_ADVISORY_LOCK_ID]);
        const res = await client.query<{ wait_ms: number }>(
          `WITH cur AS (
             SELECT GREATEST(now(), next_slot_at, pause_until) AS target_ts
             FROM "signals".sec_rate_limit_state
             WHERE id = 1
             FOR UPDATE
           )
           UPDATE "signals".sec_rate_limit_state s
           SET next_slot_at = cur.target_ts + ($1::double precision * interval '1 millisecond')
           FROM cur
           WHERE s.id = 1
           RETURNING GREATEST(0, EXTRACT(EPOCH FROM (cur.target_ts - now())) * 1000.0)::double precision AS wait_ms`,
          [minIntervalMs],
        );
        if ((res.rowCount ?? 0) === 0) {
          throw new EdgarClientError(
            'sec_fetch_failed',
            'signals.sec_rate_limit_state seed row missing (run migration 004)',
          );
        }
        waitMs = Number(res.rows[0]?.wait_ms ?? 0);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        // Release DB connection immediately before sleeping!
        client.release();
      }

      if (waitMs > 0) {
        await sleepFn(Math.ceil(waitMs));
      }
    },

    async triggerPause(pauseMs: number): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [SEC_RATE_ADVISORY_LOCK_ID]);
        await client.query(
          `UPDATE "signals".sec_rate_limit_state
           SET pause_until = GREATEST(pause_until, now() + ($1::double precision * interval '1 millisecond')),
               next_slot_at = GREATEST(next_slot_at, now() + ($1::double precision * interval '1 millisecond'))
           WHERE id = 1`,
          [pauseMs],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * Deterministic in-memory rate gate for fake-clock unit tests ONLY.
 * Real network EdgarClient instances refuse non-Postgres gates.
 */
export function createMemoryTestRateGate(opts?: {
  nowMs?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}): SecRateGate {
  const nowMs = opts?.nowMs ?? (() => Date.now());
  const sleepFn =
    opts?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let queueTail: Promise<void> = Promise.resolve();
  let nextSlotMs = 0;
  let pauseUntilMs = 0;

  return {
    kind: 'memory-test',
    async acquireSlot(minIntervalMs: number): Promise<void> {
      const task = queueTail.then(async () => {
        const now = nowMs();
        const targetMs = Math.max(now, nextSlotMs, pauseUntilMs);
        const waitMs = targetMs - now;
        if (waitMs > 0) {
          await sleepFn(waitMs);
        }
        const afterSleep = nowMs();
        const base = Math.max(afterSleep, targetMs);
        nextSlotMs = base + minIntervalMs;
      });
      queueTail = task.catch(() => undefined);
      return task;
    },
    async triggerPause(pauseMs: number): Promise<void> {
      const target = nowMs() + pauseMs;
      pauseUntilMs = Math.max(pauseUntilMs, target);
      nextSlotMs = Math.max(nextSlotMs, target);
    },
  };
}

export interface EdgarClientOptions {
  secUserAgent: string | null | undefined;
  /** Shared Postgres pool to build mandatory PgSecRateGate, or explicit SecRateGate. */
  signalsPool?: Pool;
  rateGate?: SecRateGate;
  /** Requests per second; the client caps it at SEC_RATE_CEILING_RPS (10). Default: CONFIG_DEFAULTS.secMaxRps (3). */
  maxRps?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  /** Floor (10 min) is enforced by loadConfig at startup, not here, so offline tests may inject short pauses. */
  pauseOnBlockMs?: number;
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  maxRedirects?: number;
  /** Abort after this many consecutive 403s. Ceiling (3) is enforced by loadConfig at startup. */
  abortConsecutive403?: number;
  maxTotalRequests?: number;
  abortOnAny403?: boolean;
  maxConsecutive429BeforeAbort?: number;
  testHooks?: EdgarTestHooks;
}

/**
 * Client settings taken from the loaded config (rate, timeouts, redirects, retries, backoff, pause, 403 abort,
 * body cap). Callers add secUserAgent, the rate gate and any run-specific cap (retries 0, request budget...).
 */
export function edgarClientOptionsFromConfig(
  config: Pick<
    ConfigLimits,
    | 'secMaxRps'
    | 'secRequestTimeoutMs'
    | 'secConnectTimeoutMs'
    | 'secMaxRedirects'
    | 'secMaxRetries'
    | 'secBackoffBaseMs'
    | 'secPauseOnBlockMs'
    | 'secAbortConsecutive403'
    | 'formDMaxBytes'
  >,
): Pick<
  EdgarClientOptions,
  | 'maxRps'
  | 'requestTimeoutMs'
  | 'connectTimeoutMs'
  | 'maxRedirects'
  | 'maxRetries'
  | 'baseBackoffMs'
  | 'pauseOnBlockMs'
  | 'abortConsecutive403'
  | 'maxResponseBytes'
> {
  return {
    maxRps: config.secMaxRps,
    requestTimeoutMs: config.secRequestTimeoutMs,
    connectTimeoutMs: config.secConnectTimeoutMs,
    maxRedirects: config.secMaxRedirects,
    maxRetries: config.secMaxRetries,
    baseBackoffMs: config.secBackoffBaseMs,
    pauseOnBlockMs: config.secPauseOnBlockMs,
    abortConsecutive403: config.secAbortConsecutive403,
    maxResponseBytes: config.formDMaxBytes,
  };
}

const CONTACT_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

/**
 * Validates that SEC_USER_AGENT is explicitly configured with a real company name and contact email.
 * Refuses requests if absent; never invents an address.
 */
export function validateSecUserAgent(userAgent: string | null | undefined): string {
  const trimmed = userAgent?.trim() ?? '';
  if (!trimmed || !CONTACT_EMAIL_RE.test(trimmed)) {
    throw new EdgarClientError(
      'missing_user_agent',
      'SEC_USER_AGENT from config must be set and include a monitored contact email address',
    );
  }
  return trimmed;
}

/**
 * Enforces that a URL strictly uses https://www.sec.gov or https://data.sec.gov with no credentials or custom ports.
 */
export function validateSecUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EdgarClientError('blocked_sec_host', 'Invalid SEC URL');
  }

  if (parsed.username || parsed.password) {
    throw new EdgarClientError('blocked_sec_host', 'Credentials in SEC URL are forbidden');
  }
  if (parsed.protocol !== 'https:') {
    throw new EdgarClientError('blocked_sec_host', 'Only HTTPS is allowed for SEC requests');
  }
  if (parsed.port !== '') {
    throw new EdgarClientError('blocked_sec_host', 'Custom ports are forbidden for SEC requests');
  }
  if (!ALLOWED_SEC_ORIGINS.has(parsed.origin)) {
    throw new EdgarClientError(
      'blocked_sec_host',
      `Host not allowed for SEC EDGAR requests: ${parsed.hostname}`,
    );
  }
  return parsed;
}

export function buildDailyIndexUrl(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!match) {
    throw new EdgarClientError('invalid_index', `Invalid YYYY-MM-DD index date: ${day}`);
  }
  const year = match[1]!;
  const month = Number.parseInt(match[2]!, 10);
  const dateNum = Number.parseInt(match[3]!, 10);
  if (month < 1 || month > 12 || dateNum < 1 || dateNum > 31) {
    throw new EdgarClientError('invalid_index', `Out-of-range YYYY-MM-DD index date: ${day}`);
  }
  const qtr = Math.floor((month - 1) / 3) + 1;
  const compact = `${year}${match[2]}${match[3]}`;
  return `https://www.sec.gov/Archives/edgar/daily-index/${year}/QTR${qtr}/form.${compact}.idx`;
}

export function extractAccessionFromFileName(fileName: string): string | null {
  const trimmed = fileName.trim();
  // Format: edgar/data/1234567/0001234567-26-000123.txt
  const txtMatch = /\/(\d{10}-\d{2}-\d{6})\.txt$/i.exec(trimmed);
  if (txtMatch?.[1]) {
    return txtMatch[1];
  }
  // Alternate format without dashes folder / with suffix
  const dashMatch = /(\d{10}-\d{2}-\d{6})/.exec(trimmed);
  return dashMatch?.[1] ?? null;
}

function buildFilingUrls(cikRaw: string, accessionNo: string): {
  cik: string;
  primaryXmlUrl: string;
  indexJsonUrl: string;
} {
  const cikNum = Number.parseInt(cikRaw.trim(), 10);
  const cikPadded = String(Number.isFinite(cikNum) ? cikNum : cikRaw.trim()).padStart(10, '0');
  const cikPath = Number.isFinite(cikNum) ? String(cikNum) : cikRaw.trim();
  const accNoDashes = accessionNo.replace(/-/g, '');
  const base = `https://www.sec.gov/Archives/edgar/data/${cikPath}/${accNoDashes}`;
  return {
    cik: cikPadded,
    primaryXmlUrl: `${base}/primary_doc.xml`,
    indexJsonUrl: `${base}/index.json`,
  };
}

/**
 * Parses EDGAR daily form.YYYYMMDD.idx content and retains Form D and D/A rows only.
 * Supports both fixed-width space-aligned EDGAR form.idx columns and pipe-delimited fixtures.
 */
export function parseDailyFormIndexStrict(content: string): {
  totalDataRows: number;
  entries: DailyIndexEntry[];
} {
  if (content.trim().length === 0) {
    throw new EdgarClientError('invalid_index', 'SEC index payload is empty');
  }

  const lines = content.split(/\r?\n/);
  let foundSeparator = false;
  let totalDataRows = 0;
  const entries: DailyIndexEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!foundSeparator) {
      if (/^-{5,}/.test(line.trim())) {
        foundSeparator = true;
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    let formTypeRaw: string;
    let companyName: string;
    let cikRaw: string;
    let dateFiledRaw: string;
    let fileName: string;

    if (trimmed.includes('|')) {
      const parts = trimmed.split('|').map((s) => s.trim());
      if (parts.length < 5 || !parts[0] || !parts[2] || !parts[3] || !parts[4]) {
        throw new EdgarClientError('invalid_index', 'Truncated or malformed pipe-delimited index row');
      }
      formTypeRaw = parts[0];
      companyName = parts[1] ?? '';
      cikRaw = parts[2];
      dateFiledRaw = parts[3];
      fileName = parts[4];
    } else {
      const colMatch =
        /^(\S+)\s+(.+?)\s+(\d{1,10})\s+(\d{4}-\d{2}-\d{2}|\d{8})\s+(edgar\/data\/\S+)$/i.exec(
          trimmed,
        );
      if (!colMatch) {
        throw new EdgarClientError('invalid_index', 'Truncated or malformed EDGAR index row');
      }
      formTypeRaw = colMatch[1]!;
      companyName = colMatch[2]!.trim();
      cikRaw = colMatch[3]!;
      dateFiledRaw = colMatch[4]!;
      fileName = colMatch[5]!;
    }

    totalDataRows += 1;

    if (formTypeRaw !== 'D' && formTypeRaw !== 'D/A') {
      continue;
    }

    const accessionNo = extractAccessionFromFileName(fileName);
    if (!accessionNo) {
      throw new EdgarClientError('invalid_index', `Malformed EDGAR file name in index: ${fileName}`);
    }

    const dateFiled = /^\d{8}$/.test(dateFiledRaw)
      ? `${dateFiledRaw.slice(0, 4)}-${dateFiledRaw.slice(4, 6)}-${dateFiledRaw.slice(6, 8)}`
      : dateFiledRaw;

    const urls = buildFilingUrls(cikRaw, accessionNo);
    entries.push({
      formType: formTypeRaw,
      companyName,
      cik: urls.cik,
      dateFiled,
      fileName,
      accessionNo,
      primaryXmlUrl: urls.primaryXmlUrl,
      indexJsonUrl: urls.indexJsonUrl,
    });
  }

  if (!foundSeparator) {
    throw new EdgarClientError('invalid_index', 'SEC index missing header separator (truncated)');
  }
  if (totalDataRows === 0) {
    throw new EdgarClientError('invalid_index', 'SEC index contains zero data rows');
  }

  return { totalDataRows, entries };
}

export function parseDailyFormIndex(content: string): DailyIndexEntry[] {
  const lines = content.split(/\r?\n/);
  let inRows = false;
  const entries: DailyIndexEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!inRows) {
      if (/^-{5,}/.test(line.trim())) {
        inRows = true;
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    let formTypeRaw: string;
    let companyName: string;
    let cikRaw: string;
    let dateFiledRaw: string;
    let fileName: string;

    if (trimmed.includes('|')) {
      const parts = trimmed.split('|').map((s) => s.trim());
      if (parts.length < 5) continue;
      formTypeRaw = parts[0]!;
      companyName = parts[1]!;
      cikRaw = parts[2]!;
      dateFiledRaw = parts[3]!;
      fileName = parts[4]!;
    } else {
      // Standard EDGAR fixed/whitespace columns ending with: <CIK> <YYYY-MM-DD|YYYYMMDD> <edgar/data/...>
      const colMatch =
        /^(\S+)\s+(.+?)\s+(\d{1,10})\s+(\d{4}-\d{2}-\d{2}|\d{8})\s+(edgar\/data\/\S+)$/i.exec(
          trimmed,
        );
      if (!colMatch) continue;
      formTypeRaw = colMatch[1]!;
      companyName = colMatch[2]!.trim();
      cikRaw = colMatch[3]!;
      dateFiledRaw = colMatch[4]!;
      fileName = colMatch[5]!;
    }

    if (formTypeRaw !== 'D' && formTypeRaw !== 'D/A') {
      continue;
    }

    const accessionNo = extractAccessionFromFileName(fileName);
    if (!accessionNo) continue;

    const dateFiled = /^\d{8}$/.test(dateFiledRaw)
      ? `${dateFiledRaw.slice(0, 4)}-${dateFiledRaw.slice(4, 6)}-${dateFiledRaw.slice(6, 8)}`
      : dateFiledRaw;

    const urls = buildFilingUrls(cikRaw, accessionNo);
    entries.push({
      formType: formTypeRaw,
      companyName,
      cik: urls.cik,
      dateFiled,
      fileName,
      accessionNo,
      primaryXmlUrl: urls.primaryXmlUrl,
      indexJsonUrl: urls.indexJsonUrl,
    });
  }

  return entries;
}

interface SecIndexJson {
  directory?: {
    item?: Array<{
      name?: unknown;
      type?: unknown;
    }>;
  };
}

function selectPrimaryXmlFromIndexJson(json: SecIndexJson): string | null {
  const items = json.directory?.item;
  if (!Array.isArray(items)) return null;

  const xmlNames: string[] = [];
  for (const item of items) {
    if (item && typeof item.name === 'string' && /\.xml$/i.test(item.name)) {
      xmlNames.push(item.name);
    }
  }
  if (xmlNames.length === 0) return null;

  const exactPrimary = xmlNames.find((n) => n.toLowerCase() === 'primary_doc.xml');
  if (exactPrimary) return exactPrimary;

  const nonSummary = xmlNames.find((n) => {
    const lower = n.toLowerCase();
    return lower !== 'filingsummary.xml' && !lower.startsWith('xsl');
  });
  return nonSummary ?? xmlNames[0]!;
}

/**
 * Single-process SEC EDGAR client enforcing:
 * - Config-only SEC User-Agent with contact email
 * - Rate limit (default 3 req/s, ceiling 10 req/s) across all requests and retries
 * - HTTPS https://www.sec.gov and https://data.sec.gov only (no off-host redirects)
 * - 10-minute pause on 403/429 + exponential backoff
 */
export class EdgarClient {
  public readonly userAgent: string;
  public readonly effectiveMaxRps: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly pauseOnBlockMs: number;
  private readonly maxResponseBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly maxRedirects: number;
  private readonly abortConsecutive403: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly rateGate: SecRateGate;
  private readonly dispatcher?: Dispatcher;
  private readonly ownedAgent?: Agent;
  private readonly maxTotalRequests: number | undefined;
  private readonly abortOnAny403: boolean;
  private readonly maxConsecutive429BeforeAbort: number | undefined;
  private totalRequests = 0;
  private consecutive403Count = 0;
  private consecutive429Count = 0;

  resetConsecutive403Count(): void {
    this.consecutive403Count = 0;
    this.consecutive429Count = 0;
  }

  getConsecutive403Count(): number {
    return this.consecutive403Count;
  }

  getConsecutive429Count(): number {
    return this.consecutive429Count;
  }

  getRequestCount(): number {
    return this.totalRequests;
  }

  constructor(options: EdgarClientOptions) {
    this.userAgent = validateSecUserAgent(options.secUserAgent);

    const requestedRps = options.maxRps ?? CONFIG_DEFAULTS.secMaxRps;
    if (!Number.isFinite(requestedRps) || requestedRps <= 0) {
      throw new EdgarClientError('invalid_index', 'SEC maxRps must be a positive finite number');
    }
    // Hard ceiling in code: never above SEC's published limit, whatever the caller asks for.
    this.effectiveMaxRps = Math.min(SEC_RATE_CEILING_RPS, requestedRps);
    this.minIntervalMs = Math.ceil(1000 / this.effectiveMaxRps);

    this.maxRetries = options.maxRetries ?? CONFIG_DEFAULTS.secMaxRetries;
    this.baseBackoffMs = options.baseBackoffMs ?? CONFIG_DEFAULTS.secBackoffBaseMs;
    // The safe-direction floor/ceiling for these two values are enforced by loadConfig at startup.
    this.pauseOnBlockMs = options.pauseOnBlockMs ?? CONFIG_DEFAULTS.secPauseOnBlockMs;
    this.abortConsecutive403 = options.abortConsecutive403 ?? CONFIG_DEFAULTS.secAbortConsecutive403;
    this.maxResponseBytes = options.maxResponseBytes ?? CONFIG_DEFAULTS.formDMaxBytes;
    this.requestTimeoutMs = options.requestTimeoutMs ?? CONFIG_DEFAULTS.secRequestTimeoutMs;
    this.maxRedirects = options.maxRedirects ?? CONFIG_DEFAULTS.secMaxRedirects;
    this.maxTotalRequests = options.maxTotalRequests;
    this.abortOnAny403 = options.abortOnAny403 ?? false;
    this.maxConsecutive429BeforeAbort = options.maxConsecutive429BeforeAbort;
    this.sleepFn =
      options.testHooks?.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

    if (options.rateGate?.kind === 'postgres') {
      this.rateGate = options.rateGate;
    } else if (options.signalsPool) {
      this.rateGate = createPgSecRateGate(options.signalsPool, { sleepFn: this.sleepFn });
    } else if (options.testHooks?.createDispatcher && options.rateGate?.kind === 'memory-test') {
      // Strictly permitted only for offline unit tests with an injected fixture dispatcher.
      this.rateGate = options.rateGate;
    } else {
      throw new EdgarClientError(
        'invalid_index',
        'EdgarClient requires a Postgres SecRateGate (or signalsPool) for SEC network requests',
      );
    }

    if (options.testHooks?.createDispatcher) {
      this.dispatcher = options.testHooks.createDispatcher();
    } else {
      this.ownedAgent = new Agent({
        connectTimeout: options.connectTimeoutMs ?? CONFIG_DEFAULTS.secConnectTimeoutMs,
      });
      this.dispatcher = this.ownedAgent;
    }
  }

  async close(): Promise<void> {
    if (this.ownedAgent) {
      await this.ownedAgent.close();
    }
  }

  private async acquireSlot(): Promise<void> {
    await this.rateGate.acquireSlot(this.minIntervalMs);
  }

  private async readBodyWithLimit(res: UndiciResponse): Promise<string> {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > this.maxResponseBytes) {
          await reader.cancel('Response exceeded size cap');
          throw new EdgarClientError(
            'xml_too_large',
            `SEC response exceeded ${this.maxResponseBytes} byte limit`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const buf = Buffer.concat(chunks, total);
    return buf.toString('utf8');
  }

  async getText(
    rawUrl: string,
    opts?: { allowNotFound?: boolean },
  ): Promise<{ status: number; finalUrl: string; body: string }> {
    let currentUrl = validateSecUrl(rawUrl).toString();
    let redirects = 0;
    const maxRedirects = this.maxRedirects;
    let attempt = 0;

    while (true) {
      if (this.maxTotalRequests !== undefined && this.totalRequests >= this.maxTotalRequests) {
        throw new EdgarClientError(
          'request_budget_exceeded',
          `Reached hard cap of ${this.maxTotalRequests} SEC HTTP requests`,
        );
      }

      await this.acquireSlot();
      if (this.maxTotalRequests !== undefined && this.totalRequests >= this.maxTotalRequests) {
        throw new EdgarClientError(
          'request_budget_exceeded',
          `Reached hard cap of ${this.maxTotalRequests} SEC HTTP requests`,
        );
      }
      this.totalRequests += 1;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

      try {
        const response = await undiciFetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'user-agent': this.userAgent,
            accept: 'application/xml, text/xml, application/json, text/plain, */*',
          },
          ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
        });

        clearTimeout(timer);

        // Enforce SEC-only hosts across redirects; never follow off www.sec.gov or data.sec.gov.
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          await response.body?.cancel();
          if (!location) {
            throw new EdgarClientError(
              'blocked_redirect',
              `SEC response ${response.status} missing Location header`,
            );
          }
          redirects += 1;
          if (redirects > maxRedirects) {
            throw new EdgarClientError('blocked_redirect', 'Too many SEC redirects');
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new EdgarClientError('blocked_redirect', 'Invalid redirect location from SEC');
          }
          try {
            validateSecUrl(nextUrl.toString());
          } catch {
            throw new EdgarClientError(
              'blocked_redirect',
              `Blocked off-host or insecure SEC redirect target: ${nextUrl.hostname}`,
            );
          }
          currentUrl = nextUrl.toString();
          continue;
        }

        if (response.status === 404 && opts?.allowNotFound) {
          this.consecutive403Count = 0;
          this.consecutive429Count = 0;
          await response.body?.cancel();
          return { status: 404, finalUrl: currentUrl, body: '' };
        }

        if (response.status === 403 || response.status === 429) {
          await response.body?.cancel();
          if (response.status === 403) {
            this.consecutive403Count += 1;
            this.consecutive429Count = 0;
          } else {
            this.consecutive429Count += 1;
            this.consecutive403Count = 0;
          }
          await this.rateGate.triggerPause(this.pauseOnBlockMs);
          if (
            response.status === 403 &&
            (this.abortOnAny403 || this.consecutive403Count >= this.abortConsecutive403)
          ) {
            throw new EdgarClientError(
              'sec_rate_limited',
              this.abortOnAny403
                ? 'SEC returned HTTP 403; aborting run immediately'
                : `SEC returned ${this.consecutive403Count} consecutive HTTP 403 responses; aborting run`,
              403,
            );
          }
          if (
            response.status === 429 &&
            this.maxConsecutive429BeforeAbort !== undefined &&
            this.consecutive429Count >= this.maxConsecutive429BeforeAbort
          ) {
            throw new EdgarClientError(
              'sec_rate_limited',
              `SEC returned ${this.consecutive429Count} consecutive HTTP 429 responses; aborting run`,
              429,
            );
          }
          if (attempt < this.maxRetries) {
            attempt += 1;
            continue;
          }
          throw new EdgarClientError(
            'sec_rate_limited',
            `SEC returned HTTP ${response.status}; paused ${Math.round(this.pauseOnBlockMs / 60_000)} minutes and exhausted retries`,
            response.status,
          );
        }

        if (response.status >= 500) {
          this.consecutive403Count = 0;
          this.consecutive429Count = 0;
          await response.body?.cancel();
          if (attempt < this.maxRetries) {
            attempt += 1;
            const backoff = this.baseBackoffMs * 2 ** (attempt - 1);
            await this.sleepFn(backoff);
            continue;
          }
          throw new EdgarClientError(
            'sec_fetch_failed',
            `SEC upstream error HTTP ${response.status}`,
            response.status,
          );
        }

        if (response.status < 200 || response.status >= 300) {
          this.consecutive403Count = 0;
          this.consecutive429Count = 0;
          await response.body?.cancel();
          throw new EdgarClientError(
            'sec_fetch_failed',
            `Unexpected SEC status ${response.status}`,
            response.status,
          );
        }

        this.consecutive403Count = 0;
        this.consecutive429Count = 0;
        const body = await this.readBodyWithLimit(response);
        return { status: response.status, finalUrl: currentUrl, body };
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof EdgarClientError) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          attempt += 1;
          const backoff = this.baseBackoffMs * 2 ** (attempt - 1);
          await this.sleepFn(backoff);
          continue;
        }
        throw new EdgarClientError('sec_fetch_failed', sanitizeErrorMessage(err));
      }
    }
  }

  async fetchDailyIndex(day: string): Promise<DailyIndexResult> {
    const indexUrl = buildDailyIndexUrl(day);
    const res = await this.getText(indexUrl, { allowNotFound: true });
    if (res.status === 404) {
      return {
        day,
        indexUrl,
        skipped: true,
        skipReason: 'weekend_or_holiday_404',
        entries: [],
      };
    }

    return {
      day,
      indexUrl,
      skipped: false,
      entries: parseDailyFormIndex(res.body),
    };
  }

  /**
   * Fetches Form D primary_doc.xml, falling back via index.json if primary_doc.xml returns 404.
   */
  async fetchFormDXml(entry: Pick<DailyIndexEntry, 'primaryXmlUrl' | 'indexJsonUrl'>): Promise<XmlFetchResult> {
    const primaryRes = await this.getText(entry.primaryXmlUrl, { allowNotFound: true });
    if (primaryRes.status === 200) {
      return {
        url: primaryRes.finalUrl,
        rawXml: primaryRes.body,
        usedFallbackIndexJson: false,
        fallbackSourceUrl: null,
      };
    }

    const indexRes = await this.getText(entry.indexJsonUrl, { allowNotFound: true });
    if (indexRes.status === 404) {
      throw new EdgarClientError(
        'filing_not_found',
        'Filing primary_doc.xml and index.json both returned HTTP 404',
        404,
      );
    }
    let parsedJson: SecIndexJson;
    try {
      parsedJson = JSON.parse(indexRes.body) as SecIndexJson;
    } catch {
      throw new EdgarClientError('sec_fetch_failed', 'Invalid SEC filing index.json');
    }

    const fallbackFile = selectPrimaryXmlFromIndexJson(parsedJson);
    if (!fallbackFile) {
      throw new EdgarClientError(
        'filing_not_found',
        'No XML filing document found in SEC index.json',
        404,
      );
    }

    const fallbackUrl = new URL(fallbackFile, entry.indexJsonUrl).toString();
    const xmlRes = await this.getText(fallbackUrl, { allowNotFound: true });
    if (xmlRes.status === 404) {
      throw new EdgarClientError(
        'filing_not_found',
        'Fallback filing XML document returned HTTP 404',
        404,
      );
    }
    return {
      url: xmlRes.finalUrl,
      rawXml: xmlRes.body,
      usedFallbackIndexJson: true,
      fallbackSourceUrl: indexRes.finalUrl,
    };
  }
}
