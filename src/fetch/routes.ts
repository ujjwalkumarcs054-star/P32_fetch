import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { makeAuthHook, type FetchMode, type TokenStore } from '../shared/auth.js';
import type { MetricsRegistry } from '../shared/metrics.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';
import type {
  BrowserPool,
  RenderResult,
  ScreenshotOption,
  WaitUntilOption,
} from './browser-pool.js';
import { diffTexts } from './diff.js';
import { FetchServiceError, isEmptyJsShell, type IncludeField } from './extract.js';
import type { DomainRateLimiter, UsageLimiter } from './rate-limit.js';
import type { RobotsChecker } from './robots.js';
import { safeFetchStatic, type SafeFetchResult, type SafeFetchTestHooks } from './safe-fetch.js';
import {
  createMemorySnapshotStore,
  SHOT_ID_RE,
  type ScreenshotMeta,
  type SnapshotStore,
} from './storage.js';

interface FetchBody {
  url?: unknown;
  mode?: unknown;
  wait_until?: unknown;
  wait_selector?: unknown;
  include?: unknown;
  max_bytes?: unknown;
  timeout_ms?: unknown;
  screenshot?: unknown;
  snapshot_key?: unknown;
}

interface DiffBody {
  a?: unknown;
  b?: unknown;
}

export interface FetchRouteDeps {
  config: AppConfig;
  pool: Pool | null;
  tokenStore: TokenStore;
  browserPool: BrowserPool;
  robotsChecker: RobotsChecker;
  rateLimiter: DomainRateLimiter;
  usageLimiter: UsageLimiter;
  metrics: MetricsRegistry;
  snapshotStore?: SnapshotStore;
  testHooks?: SafeFetchTestHooks;
}

const VALID_MODES = new Set<FetchMode>(['static', 'render', 'auto']);
const VALID_WAIT_UNTIL = new Set<WaitUntilOption>(['domcontentloaded', 'load', 'networkidle']);
const VALID_INCLUDES = new Set<IncludeField>(['text', 'html', 'links', 'meta']);
const VALID_SCREENSHOTS = new Set<ScreenshotOption>(['none', 'viewport', 'full']);

async function logFetchAttempt(
  pool: Pool | null,
  entry: {
    id: string;
    callerName: string;
    requestedUrl: string;
    finalUrl: string | null;
    status: number | null;
    modeUsed: string;
    contentType: string | null;
    bytes: number;
    truncated: boolean;
    dnsMs: number | null;
    totalMs: number;
    contentHash: string | null;
    textHash: string | null;
    errorCode: string | null;
    robotsReason?: string | null;
  },
): Promise<void> {
  if (!pool) return;
  await pool.query(
    `INSERT INTO "fetch".fetch_logs
      (id, caller_name, requested_url, final_url, status, mode_used, content_type, bytes, truncated, dns_ms, total_ms, content_hash, text_hash, error_code, robots_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      entry.id,
      entry.callerName,
      entry.requestedUrl,
      entry.finalUrl,
      entry.status,
      entry.modeUsed,
      entry.contentType,
      entry.bytes,
      entry.truncated,
      entry.dnsMs,
      entry.totalMs,
      entry.contentHash,
      entry.textHash,
      entry.errorCode,
      entry.robotsReason ?? null,
    ],
  );
}

export async function registerFetchRoutes(
  app: FastifyInstance,
  deps: FetchRouteDeps,
): Promise<void> {
  const requireAuth = makeAuthHook(deps.tokenStore);
  const snapshotStore =
    deps.snapshotStore ??
    createMemorySnapshotStore({
      maxTextBytes: deps.config.snapshotMaxTextBytes,
      maxRawHtmlBytes: deps.config.snapshotMaxRawHtmlBytes,
      rawHtmlRetentionDays: deps.config.retentionRawHtmlDays,
      maxListedSnapshots: deps.config.retentionSnapshotsPerKey,
    });
  const memoryLogTotals = new Map<
    string,
    { total_requests: number; ok_requests: number; error_requests: number; total_bytes: number }
  >();

  function recordMemoryLogTotal(callerName: string, ok: boolean, bytes: number): void {
    const cur = memoryLogTotals.get(callerName) ?? {
      total_requests: 0,
      ok_requests: 0,
      error_requests: 0,
      total_bytes: 0,
    };
    cur.total_requests += 1;
    if (ok) {
      cur.ok_requests += 1;
    } else {
      cur.error_requests += 1;
    }
    cur.total_bytes += bytes;
    memoryLogTotals.set(callerName, cur);
  }

  app.addHook('onRequest', async (request, reply) => {
    const rawUrl = request.raw.url ?? '';
    const rawPath = rawUrl.split('?')[0] ?? '';
    if (
      rawPath.startsWith('/v1/') &&
      (rawPath.includes('..') || /%2e%2e/i.test(rawPath))
    ) {
      return reply.code(400).send({ error: 'render_failed', message: 'Invalid path traversal' });
    }
  });

  app.post<{ Body: FetchBody }>(
    '/v1/fetch',
    { preHandler: requireAuth },
    async (request, reply) => {
      const caller = request.caller!;
      const body = request.body ?? {};

      if (typeof body.url !== 'string' || body.url.trim() === '') {
        return reply.code(400).send({
          error: 'bad_scheme',
          message: 'Field "url" must be a non-empty string',
        });
      }

      const modeRaw = body.mode ?? 'static';
      if (typeof modeRaw !== 'string' || !VALID_MODES.has(modeRaw as FetchMode)) {
        return reply.code(400).send({
          error: 'render_failed',
          message: 'Field "mode" must be one of: static, render, auto',
        });
      }
      const mode = modeRaw as FetchMode;

      if (!caller.allowedModes.includes(mode)) {
        return reply.code(403).send({
          error: 'unauthorized',
          message: `Caller "${caller.callerName}" is not permitted to use mode "${mode}"`,
        });
      }

      let waitUntil: WaitUntilOption = 'load';
      if (body.wait_until !== undefined) {
        if (
          typeof body.wait_until !== 'string' ||
          !VALID_WAIT_UNTIL.has(body.wait_until as WaitUntilOption)
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "wait_until" must be one of: domcontentloaded, load, networkidle',
          });
        }
        waitUntil = body.wait_until as WaitUntilOption;
      }

      let waitSelector: string | undefined;
      if (body.wait_selector !== undefined) {
        if (typeof body.wait_selector !== 'string' || body.wait_selector.trim() === '') {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "wait_selector" must be a non-empty string',
          });
        }
        waitSelector = body.wait_selector;
      }

      let screenshotOpt: ScreenshotOption = 'none';
      if (body.screenshot !== undefined) {
        if (
          typeof body.screenshot !== 'string' ||
          !VALID_SCREENSHOTS.has(body.screenshot as ScreenshotOption)
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "screenshot" must be one of: none, viewport, full',
          });
        }
        screenshotOpt = body.screenshot as ScreenshotOption;
      }

      if (mode === 'static' && screenshotOpt !== 'none') {
        return reply.code(400).send({
          error: 'render_failed',
          message: 'Screenshots require mode "render" or "auto"',
        });
      }

      let snapshotKey: string | undefined;
      if (body.snapshot_key !== undefined && body.snapshot_key !== null) {
        if (
          typeof body.snapshot_key !== 'string' ||
          body.snapshot_key.trim() === '' ||
          body.snapshot_key.length > 128
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "snapshot_key" must be a non-empty string (max 128 chars)',
          });
        }
        snapshotKey = body.snapshot_key.trim();
      }

      let include: IncludeField[] = ['text'];
      if (body.include !== undefined) {
        if (
          !Array.isArray(body.include) ||
          body.include.some((f) => typeof f !== 'string' || !VALID_INCLUDES.has(f as IncludeField))
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "include" must be an array of: text, html, links, meta',
          });
        }
        include = body.include as IncludeField[];
      }

      let requestedMaxBytes = Math.min(deps.config.defaultMaxBytes, caller.maxBytes);
      if (body.max_bytes !== undefined) {
        if (
          typeof body.max_bytes !== 'number' ||
          !Number.isInteger(body.max_bytes) ||
          body.max_bytes <= 0
        ) {
          return reply.code(400).send({
            error: 'too_large',
            message: 'Field "max_bytes" must be a positive integer',
          });
        }
        requestedMaxBytes = Math.min(body.max_bytes, caller.maxBytes, deps.config.defaultMaxBytes);
      }

      let timeoutMs =
        mode === 'render'
          ? deps.config.renderDefaultTimeoutMs
          : deps.config.defaultTimeoutMs;
      if (body.timeout_ms !== undefined) {
        if (
          typeof body.timeout_ms !== 'number' ||
          !Number.isInteger(body.timeout_ms) ||
          body.timeout_ms <= 0
        ) {
          return reply.code(400).send({
            error: 'timeout',
            message: 'Field "timeout_ms" must be a positive integer',
          });
        }
        timeoutMs = Math.min(body.timeout_ms, deps.config.maxTimeoutMs);
      }

      const startTime = performance.now();
      let targetHostname = '';
      try {
        // 1. Per-caller RPM limit (Postgres-backed)
        await deps.usageLimiter.consumeRequest(caller.callerName, caller.requestsPerMinute);

        // 2. robots.txt + hard denylist check (never bypasses; fails closed)
        const parsedTarget = new URL(body.url);
        targetHostname = parsedTarget.hostname;
        const robotsResult = await deps.robotsChecker.checkUrl(body.url);

        // 3. Per-domain global politeness (sleeps up to 2s BEFORE acquiring any browser slot, counted against timeoutMs)
        const { waitedMs } = await deps.rateLimiter.acquire(
          targetHostname,
          robotsResult.crawlDelayMs,
          timeoutMs,
        );
        const remainingTimeoutMs = Math.max(1, timeoutMs - waitedMs);

        let result: SafeFetchResult | RenderResult;
        if (mode === 'static') {
          result = await safeFetchStatic(
            {
              url: body.url,
              include,
              maxBytes: requestedMaxBytes,
              timeoutMs: remainingTimeoutMs,
              userAgent: deps.config.userAgent,
              maxDecompressedBytes: deps.config.maxDecompressedBytes,
              maxRedirects: deps.config.fetchMaxRedirects,
              maxTextBytes: deps.config.maxTextBytes,
              robotsChecker: deps.robotsChecker,
              rateLimiter: deps.rateLimiter,
            },
            deps.testHooks,
          );
        } else if (mode === 'render') {
          await deps.usageLimiter.consumeRender(caller.callerName, caller.renderBudgetPerDay);
          result = await deps.browserPool.render({
            url: body.url,
            waitUntil,
            ...(waitSelector !== undefined ? { waitSelector } : {}),
            include,
            screenshot: screenshotOpt,
            maxBytes: requestedMaxBytes,
            timeoutMs: remainingTimeoutMs,
            userAgent: deps.config.userAgent,
            robotsChecker: deps.robotsChecker,
            rateLimiter: deps.rateLimiter,
          });
        } else {
          // auto = static first, render if body is an empty JS shell (or screenshot explicitly requested)
          const staticRes = await safeFetchStatic(
            {
              url: body.url,
              include,
              maxBytes: requestedMaxBytes,
              timeoutMs: Math.min(remainingTimeoutMs, deps.config.defaultTimeoutMs),
              userAgent: deps.config.userAgent,
              maxDecompressedBytes: deps.config.maxDecompressedBytes,
              maxRedirects: deps.config.fetchMaxRedirects,
              maxTextBytes: deps.config.maxTextBytes,
              robotsChecker: deps.robotsChecker,
              rateLimiter: deps.rateLimiter,
            },
            deps.testHooks,
          );

          const isHtml =
            staticRes.content_type.includes('text/html') ||
            staticRes.content_type.includes('application/xhtml+xml');

          const needsRender =
            screenshotOpt !== 'none' ||
            (isHtml &&
              staticRes.status >= 200 &&
              staticRes.status < 400 &&
              isEmptyJsShell(staticRes.internal.body, staticRes.text, {
                minTextChars: deps.config.autoShellMinTextChars,
                markerTextChars: deps.config.autoShellMarkerTextChars,
              }));

          if (needsRender) {
            const elapsedMs = Math.round(performance.now() - startTime);
            const autoRenderTimeout = Math.max(
              1,
              (body.timeout_ms !== undefined ? timeoutMs : deps.config.renderDefaultTimeoutMs) -
                elapsedMs,
            );
            await deps.usageLimiter.consumeRender(caller.callerName, caller.renderBudgetPerDay);
            result = await deps.browserPool.render({
              url: body.url,
              waitUntil,
              ...(waitSelector !== undefined ? { waitSelector } : {}),
              include,
              screenshot: screenshotOpt,
              maxBytes: requestedMaxBytes,
              timeoutMs: autoRenderTimeout,
              userAgent: deps.config.userAgent,
              robotsChecker: deps.robotsChecker,
              rateLimiter: deps.rateLimiter,
            });
          } else {
            result = staticRes;
          }
        }

        let screenshotMeta: ScreenshotMeta | null = null;
        if (result.mode_used === 'render' && result.screenshotBuffer) {
          screenshotMeta = await snapshotStore.saveScreenshot({
            callerName: caller.callerName,
            buffer: result.screenshotBuffer.buffer,
            width: result.screenshotBuffer.width,
            height: result.screenshotBuffer.height,
            shotsDir: deps.config.shotsDir,
          });
        }

        let snapshotId: string | null = null;
        if (snapshotKey) {
          const headers =
            result.mode_used === 'static' ? result.internal.headers : result.headers;
          const saved = await snapshotStore.saveSnapshot({
            fetchId: result.id,
            snapshotKey,
            callerName: caller.callerName,
            url: result.requested_url,
            finalUrl: result.final_url,
            status: result.status,
            title: result.title,
            text: result.text,
            headers,
            contentHash: result.content_hash,
            textHash: result.text_hash,
            // Raw HTML stored ONLY if requested with a snapshot_key (7-day retention)
            rawHtml: include.includes('html') ? result.html : null,
            screenshotId: screenshotMeta?.id ?? null,
          });
          snapshotId = saved.id;
        }

        await logFetchAttempt(deps.pool, {
          id: result.id,
          callerName: caller.callerName,
          requestedUrl: result.requested_url,
          finalUrl: result.final_url,
          status: result.status,
          modeUsed: result.mode_used,
          contentType: result.content_type,
          bytes: result.bytes,
          truncated: result.truncated,
          dnsMs: result.timing_ms.dns,
          totalMs: result.timing_ms.total,
          contentHash: result.content_hash,
          textHash: result.text_hash,
          errorCode: null,
        });
        recordMemoryLogTotal(caller.callerName, true, result.bytes);
        deps.metrics.recordFetch({
          modeUsed: result.mode_used,
          outcome: 'ok',
          durationMs: Math.round(performance.now() - startTime),
        });

        return reply.code(200).send({
          id: result.id,
          requested_url: result.requested_url,
          final_url: result.final_url,
          redirects: result.redirects,
          status: result.status,
          mode_used: result.mode_used,
          content_type: result.content_type,
          bytes: result.bytes,
          truncated: result.truncated,
          fetched_at: result.fetched_at,
          timing_ms: result.timing_ms,
          title: result.title,
          text: result.text,
          html: result.html,
          ...(result.links !== undefined ? { links: result.links } : {}),
          ...(result.meta !== undefined ? { meta: result.meta } : {}),
          content_hash: result.content_hash,
          text_hash: result.text_hash,
          robots: { allowed: true, checked_at: robotsResult.checked_at },
          screenshot: screenshotMeta
            ? {
                id: screenshotMeta.id,
                url: screenshotMeta.url,
                width: screenshotMeta.width,
                height: screenshotMeta.height,
              }
            : null,
          snapshot_id: snapshotId,
          lander: null,
        });
      } catch (err) {
        const totalMs = Math.round(performance.now() - startTime);
        const errorCode =
          err instanceof FetchServiceError
            ? err.code
            : err instanceof TypeError
              ? 'bad_scheme'
              : 'render_failed';
        const httpStatus =
          err instanceof FetchServiceError
            ? err.httpStatus
            : err instanceof TypeError
              ? 400
              : 500;
        const robotsReason =
          err instanceof FetchServiceError ? (err.robotsReason ?? null) : null;
        const message = sanitizeErrorMessage(err);

        if (err instanceof FetchServiceError && err.retryAfterSeconds !== undefined) {
          void reply.header('Retry-After', String(err.retryAfterSeconds));
        }

        if (errorCode === 'robots_disallowed' || errorCode === 'rate_limited') {
          request.log.warn(
            {
              callerName: caller.callerName,
              hostname: targetHostname,
              errorCode,
              ...(robotsReason ? { robotsReason } : {}),
            },
            'Fetch blocked by politeness/robots policy',
          );
        }

        await logFetchAttempt(deps.pool, {
          id: `ftc_${crypto.randomBytes(12).toString('hex')}`,
          callerName: caller.callerName,
          requestedUrl: body.url,
          finalUrl: null,
          status: null,
          modeUsed: mode,
          contentType: null,
          bytes: 0,
          truncated: false,
          dnsMs: null,
          totalMs,
          contentHash: null,
          textHash: null,
          errorCode,
          robotsReason,
        });
        recordMemoryLogTotal(caller.callerName, false, 0);
        deps.metrics.recordFetch({
          modeUsed: mode === 'render' ? 'render' : 'static',
          outcome: 'error',
          errorCode,
          durationMs: totalMs,
        });

        return reply.code(httpStatus).send({
          error: errorCode,
          ...(robotsReason ? { robots_reason: robotsReason } : {}),
          message,
        });
      }
    },
  );

  app.get(
    '/v1/usage',
    { preHandler: requireAuth },
    async (request, reply) => {
      const caller = request.caller!;
      try {
        const current = await deps.usageLimiter.getCurrentUsage(caller.callerName);

        let totals: {
          total_requests: number;
          ok_requests: number;
          error_requests: number;
          total_bytes: number;
        };

        if (deps.pool) {
          const res = await deps.pool.query<{
            total_requests: string;
            ok_requests: string;
            error_requests: string;
            total_bytes: string;
          }>(
            `SELECT COUNT(*) AS total_requests,
                    COUNT(*) FILTER (WHERE error_code IS NULL) AS ok_requests,
                    COUNT(*) FILTER (WHERE error_code IS NOT NULL) AS error_requests,
                    COALESCE(SUM(bytes), 0) AS total_bytes
             FROM "fetch".fetch_logs
             WHERE caller_name = $1`,
            [caller.callerName],
          );
          const row = res.rows[0];
          totals = {
            total_requests: Number(row?.total_requests ?? 0),
            ok_requests: Number(row?.ok_requests ?? 0),
            error_requests: Number(row?.error_requests ?? 0),
            total_bytes: Number(row?.total_bytes ?? 0),
          };
        } else {
          totals = memoryLogTotals.get(caller.callerName) ?? {
            total_requests: 0,
            ok_requests: 0,
            error_requests: 0,
            total_bytes: 0,
          };
        }

        return reply.code(200).send({
          caller_name: caller.callerName,
          limits: {
            requests_per_minute: caller.requestsPerMinute,
            render_budget_per_day: caller.renderBudgetPerDay,
            allowed_modes: caller.allowedModes,
            max_bytes: caller.maxBytes,
          },
          current,
          totals,
        });
      } catch (err) {
        return reply.code(500).send({
          error: 'render_failed',
          message: sanitizeErrorMessage(err),
        });
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/snapshots/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const snap = await snapshotStore.getSnapshotById(
          request.params.id,
          request.caller!.callerName,
        );
        if (!snap) {
          return reply.code(404).send({ error: 'not_found', message: 'Snapshot not found' });
        }
        return reply.code(200).send(snap);
      } catch (err) {
        if (err instanceof FetchServiceError) {
          return reply.code(err.httpStatus).send({ error: err.code, message: err.message });
        }
        return reply.code(500).send({ error: 'render_failed', message: sanitizeErrorMessage(err) });
      }
    },
  );

  app.get<{ Querystring: { key?: string; limit?: string } }>(
    '/v1/snapshots',
    { preHandler: requireAuth },
    async (request, reply) => {
      const key = request.query.key?.trim();
      if (!key) {
        return reply.code(400).send({
          error: 'render_failed',
          message: 'Query parameter "key" is required',
        });
      }
      const defaultListLimit = deps.config.retentionSnapshotsPerKey;
      const parsedLimit = request.query.limit
        ? Number.parseInt(request.query.limit, 10)
        : defaultListLimit;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : defaultListLimit;
      const items = await snapshotStore.listSnapshotsByKey(key, request.caller!.callerName, limit);
      if (items.length === 0) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'No snapshots found for key',
        });
      }
      return reply.code(200).send({ key, snapshots: items });
    },
  );

  app.get<{ Params: { filename: string } }>(
    '/v1/screenshots/:filename',
    { preHandler: requireAuth },
    async (request, reply) => {
      const filename = request.params.filename;
      if (!filename.endsWith('.webp')) {
        return reply.code(400).send({ error: 'render_failed', message: 'Invalid screenshot id' });
      }
      const shotId = filename.slice(0, -'.webp'.length);
      if (!SHOT_ID_RE.test(shotId)) {
        return reply.code(400).send({ error: 'render_failed', message: 'Invalid screenshot id' });
      }
      const bytes = await snapshotStore.readScreenshotForCaller(
        shotId,
        request.caller!.callerName,
        deps.config.shotsDir,
      );
      if (!bytes) {
        return reply.code(404).send({ error: 'not_found', message: 'Screenshot not found' });
      }
      return reply.code(200).type('image/webp').send(bytes);
    },
  );

  app.get(
    '/v1/screenshots/*',
    { preHandler: requireAuth },
    async (_request, reply) => {
      return reply.code(400).send({ error: 'render_failed', message: 'Invalid screenshot id' });
    },
  );

  app.post<{ Body: DiffBody }>(
    '/v1/diff',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { a, b } = request.body ?? {};
      if (typeof a !== 'string' || !a.trim() || typeof b !== 'string' || !b.trim()) {
        return reply.code(400).send({
          error: 'render_failed',
          message: 'Fields "a" and "b" must be non-empty snapshot references',
        });
      }

      const callerName = request.caller!.callerName;
      try {
        const snapA = await snapshotStore.getSnapshotById(a.trim(), callerName);
        if (!snapA) {
          return reply.code(404).send({ error: 'not_found', message: 'Snapshot "a" not found' });
        }

        const bTrimmed = b.trim();
        const snapB = bTrimmed.startsWith('latest:')
          ? await snapshotStore.getLatestSnapshotByKey(
              bTrimmed.slice('latest:'.length),
              callerName,
            )
          : await snapshotStore.getSnapshotById(bTrimmed, callerName);

        if (!snapB) {
          return reply.code(404).send({ error: 'not_found', message: 'Snapshot "b" not found' });
        }

        return reply
          .code(200)
          .send(diffTexts(snapA.text, snapB.text, deps.config.diffMaxLcsLines));
      } catch (err) {
        if (err instanceof FetchServiceError) {
          return reply.code(err.httpStatus).send({ error: err.code, message: err.message });
        }
        return reply.code(500).send({ error: 'render_failed', message: sanitizeErrorMessage(err) });
      }
    },
  );
}
