import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { FetchServiceError } from '../fetch/extract.js';
import { CONFIG_DEFAULTS, type ConfigLimits } from '../config.js';
import type { UsageLimiter } from '../fetch/rate-limit.js';
import { makeAuthHook, makeScopeHook, type TokenStore } from '../shared/auth.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

/** Aliases of the config defaults (P32_API_MAX_LIMIT / P32_API_CSV_MAX_ROWS; single source: src/config.ts). */
export const MAX_FUNDING_EVENTS_LIMIT = CONFIG_DEFAULTS.p32ApiMaxLimit;
export const MAX_CSV_ROWS = CONFIG_DEFAULTS.p32ApiCsvMaxRows;

/** Query API limits in force for a running server (from config). */
export interface P32ApiLimits {
  maxLimit: number;
  csvMaxRows: number;
  statusRecentRuns: number;
  statusRecentFailures: number;
}

export function p32ApiLimitsFromConfig(
  config: Pick<
    ConfigLimits,
    'p32ApiMaxLimit' | 'p32ApiCsvMaxRows' | 'p32StatusRecentRuns' | 'p32StatusRecentFailures'
  >,
): P32ApiLimits {
  return {
    maxLimit: config.p32ApiMaxLimit,
    csvMaxRows: config.p32ApiCsvMaxRows,
    statusRecentRuns: config.p32StatusRecentRuns,
    statusRecentFailures: config.p32StatusRecentFailures,
  };
}

const DEFAULT_P32_API_LIMITS: P32ApiLimits = p32ApiLimitsFromConfig(CONFIG_DEFAULTS);
export const P32_FORM_D_DISCLAIMER =
  'Form D is a notice of an exempt offering and is not always a confirmed venture raise; amounts may be indefinite or partly sold.';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;
const CIK_RE = /^\d{1,10}$/;
const STATE_RE = /^[A-Za-z0-9]{1,10}$/;
const FORMULA_PREFIX_RE = /^[\t\r=+\-@]/;

const PUBLIC_VIEW_COLUMNS = `
  id,
  accession_no,
  form_type,
  filed_date::text AS filed_date,
  cik,
  company_name,
  normalized_name,
  entity_type,
  jurisdiction_inc,
  year_inc,
  hq_city,
  hq_state_or_country,
  industry_group,
  is_fund,
  looks_like_vehicle,
  revenue_range,
  exemptions,
  date_first_sale::text AS date_first_sale,
  offering_amount::double precision AS offering_amount,
  offering_indefinite,
  amount_sold::double precision AS amount_sold,
  investor_count,
  is_amendment,
  previous_accession_no,
  round_root_accession,
  orphan_amendment,
  deleted_in_sec_index,
  deleted_detected_at,
  domain,
  domain_confidence,
  domain_source,
  source_url,
  first_seen_at
`;

export interface PublicFundingEventRow {
  id: number;
  accession_no: string;
  form_type: 'D' | 'D/A';
  filed_date: string;
  cik: string;
  company_name: string;
  normalized_name: string;
  entity_type: string | null;
  jurisdiction_inc: string | null;
  year_inc: number | null;
  hq_city: string | null;
  hq_state_or_country: string | null;
  industry_group: string | null;
  is_fund: boolean;
  looks_like_vehicle: boolean;
  revenue_range: string | null;
  exemptions: string[];
  date_first_sale: string | null;
  offering_amount: number | null;
  offering_indefinite: boolean;
  amount_sold: number | null;
  investor_count: number | null;
  is_amendment: boolean;
  previous_accession_no: string | null;
  round_root_accession: string;
  orphan_amendment: boolean;
  deleted_in_sec_index: boolean;
  deleted_detected_at: string | null;
  domain: string | null;
  domain_confidence: 'none' | 'guess' | 'verified';
  domain_source: string | null;
  source_url: string;
  first_seen_at: string;
}

/**
 * funding_rounds_v: one row per round, identified by the root D (accession_no === round_root_accession),
 * with the chain's latest values and revision metadata. A D/A never appears as its own row.
 */
const ROUND_VIEW_COLUMNS = `${PUBLIC_VIEW_COLUMNS},
  latest_revision_accession,
  revision_count`;

export interface PublicFundingRoundRow extends PublicFundingEventRow {
  latest_revision_accession: string | null;
  revision_count: number;
}

export interface P32RouteDeps {
  tokenStore: TokenStore;
  signalsRoPool: Pool | null;
  usageLimiter: UsageLimiter;
  /** Limits from config (defaults to the config defaults when omitted). */
  limits?: P32ApiLimits;
}

class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

export function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Escapes a value for RFC 4180 CSV output and neutralizes spreadsheet formula injection
 * when a cell starts with =, +, -, @, tab, or carriage return.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  let text = Array.isArray(value) ? value.join('|') : String(value);
  if (FORMULA_PREFIX_RE.test(text) || /^[\s]*[=+\-@]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const CSV_COLUMNS: Array<{ header: string; get: (r: PublicFundingRoundRow) => unknown }> = [
  { header: 'accession_no', get: (r) => r.accession_no },
  { header: 'form_type', get: (r) => r.form_type },
  { header: 'filed_date', get: (r) => r.filed_date },
  { header: 'cik', get: (r) => r.cik },
  { header: 'company_name', get: (r) => r.company_name },
  { header: 'normalized_name', get: (r) => r.normalized_name },
  { header: 'entity_type', get: (r) => r.entity_type },
  { header: 'jurisdiction_inc', get: (r) => r.jurisdiction_inc },
  { header: 'year_inc', get: (r) => r.year_inc },
  { header: 'hq_city', get: (r) => r.hq_city },
  { header: 'hq_state_or_country', get: (r) => r.hq_state_or_country },
  { header: 'industry_group', get: (r) => r.industry_group },
  { header: 'is_fund', get: (r) => r.is_fund },
  { header: 'looks_like_vehicle', get: (r) => r.looks_like_vehicle },
  { header: 'revenue_range', get: (r) => r.revenue_range },
  { header: 'exemptions', get: (r) => r.exemptions },
  { header: 'date_first_sale', get: (r) => r.date_first_sale },
  { header: 'offering_amount', get: (r) => r.offering_amount },
  { header: 'offering_indefinite', get: (r) => r.offering_indefinite },
  { header: 'amount_sold', get: (r) => r.amount_sold },
  { header: 'investor_count', get: (r) => r.investor_count },
  { header: 'round_root_accession', get: (r) => r.round_root_accession },
  { header: 'previous_accession_no', get: (r) => r.previous_accession_no },
  { header: 'latest_revision_accession', get: (r) => r.latest_revision_accession },
  { header: 'revision_count', get: (r) => r.revision_count },
  { header: 'domain', get: (r) => r.domain },
  { header: 'domain_confidence', get: (r) => r.domain_confidence },
  { header: 'source_url', get: (r) => r.source_url },
];

export function formatFundingEventsCsv(rows: PublicFundingRoundRow[]): string {
  const headerLine = CSV_COLUMNS.map((c) => escapeCsvCell(c.header)).join(',');
  const lines = rows.map((row) => CSV_COLUMNS.map((c) => escapeCsvCell(c.get(row))).join(','));
  return [headerLine, ...lines].join('\r\n');
}

function parseBoolParam(raw: unknown, name: string, fallback: boolean): boolean;
function parseBoolParam(raw: unknown, name: string, fallback: undefined): boolean | undefined;
function parseBoolParam(
  raw: unknown,
  name: string,
  fallback: boolean | undefined,
): boolean | undefined {
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new QueryValidationError(`${name} must be "true" or "false"`);
}

function parseDateParam(raw: unknown, name: string): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !DATE_RE.test(raw)) {
    throw new QueryValidationError(`${name} must be YYYY-MM-DD`);
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new QueryValidationError(`${name} is not a valid calendar date`);
  }
  return raw;
}

function parseAmountParam(raw: unknown, name: string): number | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new QueryValidationError(`${name} must be a non-negative number`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new QueryValidationError(`${name} must be a non-negative number`);
  }
  return n;
}

function encodeCursor(filedDate: string, id: number): string {
  return Buffer.from(JSON.stringify({ d: filedDate, id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown): { d: string; id: number } | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 128) {
    throw new QueryValidationError('Invalid cursor');
  }
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      d?: unknown;
      id?: unknown;
    };
    if (
      typeof obj.d !== 'string' ||
      !DATE_RE.test(obj.d) ||
      typeof obj.id !== 'number' ||
      !Number.isInteger(obj.id) ||
      obj.id <= 0
    ) {
      throw new Error('bad');
    }
    return { d: obj.d, id: obj.id };
  } catch {
    throw new QueryValidationError('Invalid cursor');
  }
}

function sendRouteError(reply: FastifyReply, err: unknown) {
  if (err instanceof QueryValidationError) {
    return reply.code(400).send({ error: 'bad_request', message: err.message });
  }
  if (err instanceof FetchServiceError) {
    if (err.retryAfterSeconds !== undefined) {
      void reply.header('Retry-After', String(err.retryAfterSeconds));
    }
    return reply.code(err.httpStatus).send({
      error: err.code,
      message: sanitizeErrorMessage(err),
    });
  }
  return reply.code(500).send({
    error: 'internal_error',
    message: sanitizeErrorMessage(err),
  });
}

export async function registerP32Routes(
  app: FastifyInstance,
  deps: P32RouteDeps,
): Promise<void> {
  const apiLimits = deps.limits ?? DEFAULT_P32_API_LIMITS;
  const requireAuth = makeAuthHook(deps.tokenStore);
  const requireSignalsRead = makeScopeHook('signals:read');
  const requireSignalsOps = makeScopeHook('signals:ops');

  app.get(
    '/v1/funding-events',
    { preHandler: [requireAuth, requireSignalsRead] },
    async (request, reply) => {
      const caller = request.caller!;
      try {
        await deps.usageLimiter.consumeRequest(caller.callerName, caller.requestsPerMinute);

        if (!deps.signalsRoPool) {
          return reply.code(503).send({
            error: 'service_unavailable',
            message: 'Signals read-only database pool is not configured',
          });
        }

        const qObj = (request.query ?? {}) as Record<string, unknown>;
        const since = parseDateParam(qObj['since'], 'since');
        const until = parseDateParam(qObj['until'], 'until');
        const minAmount = parseAmountParam(qObj['min_amount'], 'min_amount');
        const maxAmount = parseAmountParam(qObj['max_amount'], 'max_amount');
        const excludeFunds = parseBoolParam(qObj['exclude_funds'], 'exclude_funds', true);
        const includeVehicles = parseBoolParam(qObj['include_vehicles'], 'include_vehicles', false);
        const hasDomain = parseBoolParam(qObj['has_domain'], 'has_domain', undefined);

        const industryRaw = qObj['industry'];
        let industry: string | null = null;
        if (industryRaw !== undefined && industryRaw !== '') {
          if (typeof industryRaw !== 'string' || industryRaw.trim().length > 120) {
            throw new QueryValidationError('industry must be <= 120 characters');
          }
          industry = industryRaw.trim();
        }

        const stateRaw = qObj['state'];
        let state: string | null = null;
        if (stateRaw !== undefined && stateRaw !== '') {
          if (typeof stateRaw !== 'string' || !STATE_RE.test(stateRaw.trim())) {
            throw new QueryValidationError('state must be an alphanumeric code');
          }
          state = stateRaw.trim().toUpperCase();
        }

        const searchRaw = qObj['q'];
        let searchPattern: string | null = null;
        if (searchRaw !== undefined && searchRaw !== '') {
          if (typeof searchRaw !== 'string' || searchRaw.trim().length > 100) {
            throw new QueryValidationError('q must be <= 100 characters');
          }
          searchPattern = `%${escapeIlikePattern(searchRaw.trim())}%`;
        }

        const acceptHeader = String(request.headers.accept ?? '').toLowerCase();
        const wantsCsv = acceptHeader.includes('text/csv');

        // JSON: default and maximum 100 (a larger limit is a 400). CSV: without limit the export returns up to
        // MAX_CSV_ROWS; a given limit is respected and capped at MAX_CSV_ROWS (larger values are clamped, not rejected).
        let limit = wantsCsv ? apiLimits.csvMaxRows : apiLimits.maxLimit;
        if (qObj['limit'] !== undefined && qObj['limit'] !== '') {
          const parsedLimit = Number.parseInt(String(qObj['limit']), 10);
          if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
            throw new QueryValidationError(
              `limit must be an integer between 1 and ${wantsCsv ? apiLimits.csvMaxRows : apiLimits.maxLimit}`,
            );
          }
          if (wantsCsv) {
            limit = Math.min(parsedLimit, apiLimits.csvMaxRows);
          } else if (parsedLimit > apiLimits.maxLimit) {
            throw new QueryValidationError(
              `limit must be an integer between 1 and ${apiLimits.maxLimit}`,
            );
          } else {
            limit = parsedLimit;
          }
        }

        const cursor = wantsCsv ? null : decodeCursor(qObj['cursor']);

        const conditions: string[] = ['NOT orphan_amendment', 'NOT deleted_in_sec_index'];
        const params: unknown[] = [];

        if (excludeFunds) {
          conditions.push('NOT is_fund');
        }
        if (!includeVehicles) {
          conditions.push('NOT looks_like_vehicle');
        }
        if (since) {
          params.push(since);
          conditions.push(`filed_date >= $${params.length}::date`);
        }
        if (until) {
          params.push(until);
          conditions.push(`filed_date <= $${params.length}::date`);
        }
        if (industry) {
          params.push(industry);
          conditions.push(`industry_group = $${params.length}`);
        }
        if (state) {
          params.push(state);
          conditions.push(`UPPER(hq_state_or_country) = $${params.length}`);
        }
        if (minAmount !== null) {
          params.push(minAmount);
          conditions.push(`offering_amount >= $${params.length}`);
        }
        if (maxAmount !== null) {
          params.push(maxAmount);
          conditions.push(`offering_amount <= $${params.length}`);
        }
        if (hasDomain === true) {
          conditions.push('domain IS NOT NULL');
        } else if (hasDomain === false) {
          conditions.push('domain IS NULL');
        }
        if (searchPattern) {
          params.push(searchPattern);
          conditions.push(
            `(normalized_name ILIKE $${params.length} ESCAPE '\\' OR company_name ILIKE $${params.length} ESCAPE '\\')`,
          );
        }
        if (cursor) {
          params.push(cursor.d, cursor.id);
          conditions.push(`(filed_date, id) < ($${params.length - 1}::date, $${params.length}::bigint)`);
        }

        const rowCap = limit;
        params.push(rowCap + 1);

        const sql = `
          SELECT ${ROUND_VIEW_COLUMNS}
          FROM "signals".funding_rounds_v
          WHERE ${conditions.join(' AND ')}
          ORDER BY filed_date DESC, id DESC
          LIMIT $${params.length}
        `;

        const result = await deps.signalsRoPool.query<PublicFundingRoundRow>(sql, params);
        const truncated = result.rows.length > rowCap;
        const rows = truncated ? result.rows.slice(0, rowCap) : result.rows;

        if (wantsCsv) {
          void reply.header('X-Truncated', truncated ? 'true' : 'false');
          void reply.header('Content-Disposition', 'attachment; filename="funding-events.csv"');
          return reply.code(200).type('text/csv; charset=utf-8').send(formatFundingEventsCsv(rows));
        }

        const last = rows.length > 0 ? rows[rows.length - 1]! : null;
        const nextCursor = truncated && last ? encodeCursor(last.filed_date, Number(last.id)) : null;

        return reply.code(200).send({
          disclaimer: P32_FORM_D_DISCLAIMER,
          events: rows,
          next_cursor: nextCursor,
        });
      } catch (err) {
        return sendRouteError(reply, err);
      }
    },
  );

  app.get(
    '/v1/funding-events/:accession_no',
    { preHandler: [requireAuth, requireSignalsRead] },
    async (request, reply) => {
      const caller = request.caller!;
      try {
        await deps.usageLimiter.consumeRequest(caller.callerName, caller.requestsPerMinute);

        if (!deps.signalsRoPool) {
          return reply.code(503).send({
            error: 'service_unavailable',
            message: 'Signals read-only database pool is not configured',
          });
        }

        const { accession_no } = request.params as { accession_no?: string };
        if (!accession_no || !ACCESSION_RE.test(accession_no)) {
          throw new QueryValidationError('Invalid accession_no format (expected ##########-##-######)');
        }

        // Accept the root D or any of its D/As: resolve the filing to its round root, then return the round
        // (root identity, chain's latest values, revision metadata) plus every filing of the chain.
        const filingRes = await deps.signalsRoPool.query<{ round_root_accession: string }>(
          `SELECT round_root_accession
           FROM "signals".funding_events_public_v
           WHERE accession_no = $1
           LIMIT 1`,
          [accession_no],
        );
        const rootAccession = filingRes.rows[0]?.round_root_accession;

        const eventRes = rootAccession
          ? await deps.signalsRoPool.query<PublicFundingRoundRow>(
              `SELECT ${ROUND_VIEW_COLUMNS}
               FROM "signals".funding_rounds_v
               WHERE accession_no = $1
                 AND NOT orphan_amendment
               LIMIT 1`,
              [rootAccession],
            )
          : null;

        if (!eventRes || (eventRes.rowCount ?? 0) === 0) {
          return reply.code(404).send({
            error: 'not_found',
            message: 'Funding event not found',
          });
        }

        const event = eventRes.rows[0]!;
        const historyRes = await deps.signalsRoPool.query<PublicFundingEventRow>(
          `SELECT ${PUBLIC_VIEW_COLUMNS}
           FROM "signals".funding_events_public_v
           WHERE round_root_accession = $1
             AND NOT orphan_amendment
           ORDER BY filed_date ASC, id ASC`,
          [event.round_root_accession],
        );

        return reply.code(200).send({
          disclaimer: P32_FORM_D_DISCLAIMER,
          event,
          round_filings: historyRes.rows,
        });
      } catch (err) {
        return sendRouteError(reply, err);
      }
    },
  );

  app.get(
    '/v1/companies/:cik/events',
    { preHandler: [requireAuth, requireSignalsRead] },
    async (request, reply) => {
      const caller = request.caller!;
      try {
        await deps.usageLimiter.consumeRequest(caller.callerName, caller.requestsPerMinute);

        if (!deps.signalsRoPool) {
          return reply.code(503).send({
            error: 'service_unavailable',
            message: 'Signals read-only database pool is not configured',
          });
        }

        const { cik } = request.params as { cik?: string };
        if (!cik || !CIK_RE.test(cik)) {
          throw new QueryValidationError('Invalid CIK format (expected 1-10 digits)');
        }
        const cikPadded = cik.padStart(10, '0');

        const eventsRes = await deps.signalsRoPool.query<PublicFundingEventRow>(
          `SELECT ${PUBLIC_VIEW_COLUMNS}
           FROM "signals".funding_events_public_v
           WHERE cik = $1
             AND NOT orphan_amendment
           ORDER BY filed_date DESC, id DESC
           LIMIT $2`,
          [cikPadded, apiLimits.maxLimit],
        );

        return reply.code(200).send({
          cik: cikPadded,
          disclaimer: P32_FORM_D_DISCLAIMER,
          events: eventsRes.rows,
        });
      } catch (err) {
        return sendRouteError(reply, err);
      }
    },
  );

  app.get(
    '/v1/collector/status',
    { preHandler: [requireAuth, requireSignalsOps] },
    async (request, reply) => {
      const caller = request.caller!;
      try {
        await deps.usageLimiter.consumeRequest(caller.callerName, caller.requestsPerMinute);

        if (!deps.signalsRoPool) {
          return reply.code(503).send({
            error: 'service_unavailable',
            message: 'Signals read-only database pool is not configured',
          });
        }

        const runsRes = await deps.signalsRoPool.query<{
          id: number;
          day: string;
          run_type: string;
          status: string;
          rows_by_type: Record<string, unknown>;
          fetched: number;
          parsed: number;
          failed: number;
          duration_ms: number;
          error_summary: string | null;
          ran_at: string;
        }>(
          `SELECT id, day::text AS day, run_type, status, rows_by_type,
                  fetched, parsed, failed, duration_ms, error_summary, ran_at
           FROM "signals".collector_status_v
           ORDER BY ran_at DESC, id DESC
           LIMIT $1`,
          [apiLimits.statusRecentRuns],
        );

        const runs = runsRes.rows.map((r) => ({
          ...r,
          error_summary: r.error_summary ? sanitizeErrorMessage(r.error_summary) : null,
        }));

        const permCountRes = await deps.signalsRoPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM "signals".collector_permanent_failures_v`,
        );
        const permListRes = await deps.signalsRoPool.query<{
          accession_no: string;
          day: string;
          attempt_count: number;
          last_status: string | null;
          last_error: string | null;
          last_failed_at: string;
        }>(
          `SELECT accession_no, day::text AS day, attempt_count, last_status, last_error, last_failed_at
           FROM "signals".collector_permanent_failures_v
           ORDER BY last_failed_at DESC
           LIMIT $1`,
          [apiLimits.statusRecentFailures],
        );

        const permanentFailures = permListRes.rows.map((r) => ({
          ...r,
          last_error: r.last_error ? sanitizeErrorMessage(r.last_error) : null,
        }));

        return reply.code(200).send({
          recent_runs: runs,
          permanent_failure_count: Number.parseInt(permCountRes.rows[0]?.cnt ?? '0', 10),
          recent_permanent_failures: permanentFailures,
        });
      } catch (err) {
        return sendRouteError(reply, err);
      }
    },
  );
}
