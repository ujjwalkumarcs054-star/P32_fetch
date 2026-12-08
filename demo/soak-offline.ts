/**
 * Phase 11 offline compose soak (part 1). Drives the RUNNING compose `app` on loopback only.
 *
 * Offline guarantee: the only fetch targets are hostile URLs that the service must reject before any
 * network access (IP literals, localhost, non-http schemes, URL credentials, odd ports, and hard-denylist
 * domains which are rejected by name before DNS or robots.txt). No sec.gov, no company website.
 *
 * Run (secrets come only from .env through src/config.ts; nothing secret is printed):
 *   npx tsx --env-file=.env demo/soak-offline.ts --duration-min 120 --log <path.jsonl>
 *
 * Dev-only tool: it lives in `demo/` on purpose, outside `scripts/`, so it is not compiled into `dist/`
 * and is not part of the runtime image (it inserts a temporary token directly into "fetch".api_tokens).
 *
 * It creates a temporary caller token `soak-offline` (hash only in DB, raw token only in memory) and
 * removes (or revokes) it at the end. It never enables the P32 scheduler and never touches volumes.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseArgs, promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { generateRawToken, hashToken } from '../src/shared/auth.js';
import { createPool } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

const execFileAsync = promisify(execFile);

const COMPOSE_ARGS = ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.dev.yml'];
const CALLER = 'soak-offline';
const APP_CONTAINER = 'fetch-service-app-1';
const PG_CONTAINER = 'fetch-service-postgres-1';

const STATIC_PROBES: string[] = [
  'http://127.0.0.1/',
  'http://127.0.0.1/admin',
  'http://[::1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://2130706433/',
  'http://0x7f000001/',
  'http://0177.0.0.1/',
  'http://169.254.169.254/latest/meta-data/',
  'http://100.64.0.1/',
  'http://10.0.0.1/',
  'http://172.16.0.1/',
  'http://192.168.1.1/',
  'http://0.0.0.0/',
  'http://localhost/',
  'http://127.0.0.1:8080/',
  'http://user:pass@127.0.0.1/',
  'file:///etc/passwd',
  'ftp://127.0.0.1/',
  'gopher://127.0.0.1/',
  'javascript:alert(1)',
  'data:text/html,x',
  'https://www.linkedin.com/',
  'https://x.com/',
  'https://www.paypal.com/',
];

const EXPECTED_ERRORS = new Set([
  'blocked_address',
  'bad_scheme',
  'robots_disallowed',
  'rate_limited',
  'bad_request',
]);

interface HttpResult {
  status: number;
  ms: number;
  text: string;
}

const { values } = parseArgs({
  options: {
    'duration-min': { type: 'string', default: '120' },
    'base-url': { type: 'string', default: 'http://127.0.0.1:3000' },
    log: { type: 'string' },
    'event-app-restart-min': { type: 'string', default: '30' },
    'event-app-kill-min': { type: 'string', default: '60' },
    'event-pg-restart-min': { type: 'string', default: '90' },
  },
});

const durationMin = Number.parseInt(values['duration-min'], 10);
const baseUrl = values['base-url'].replace(/\/+$/, '');
const logPath = values.log;
if (!logPath || !Number.isFinite(durationMin) || durationMin <= 0) {
  throw new Error('Usage: --duration-min <n> --log <path.jsonl>');
}
const baseHost = new URL(baseUrl).hostname;
if (baseHost !== '127.0.0.1' && baseHost !== 'localhost') {
  throw new Error('soak-offline only runs against a loopback base URL');
}
const eventAt = {
  appRestart: Number.parseInt(values['event-app-restart-min'], 10),
  appKill: Number.parseInt(values['event-app-kill-min'], 10),
  pgRestart: Number.parseInt(values['event-pg-restart-min'], 10),
};

function record(ev: Record<string, unknown>): void {
  fs.appendFileSync(logPath!, `${JSON.stringify({ t: new Date().toISOString(), ...ev })}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function http(
  method: 'GET' | 'POST',
  path: string,
  opts: { token?: string; accept?: string; body?: unknown } = {},
): Promise<HttpResult> {
  const started = performance.now();
  try {
    const headers: Record<string, string> = {};
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    if (opts.accept) headers['accept'] = opts.accept;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    return { status: res.status, ms: Math.round(performance.now() - started), text };
  } catch {
    return { status: 0, ms: Math.round(performance.now() - started), text: '' };
  }
}

function parseMemMiB(raw: string): number | null {
  const m = /^\s*([\d.]+)\s*([kKMG]i?B)/.exec(raw);
  if (!m) return null;
  const n = Number.parseFloat(m[1]!);
  const unit = m[2]!.toLowerCase();
  if (unit.startsWith('k')) return n / 1024;
  if (unit.startsWith('g')) return n * 1024;
  return n;
}

async function waitHealthy(maxSeconds: number): Promise<number | null> {
  const started = performance.now();
  while ((performance.now() - started) / 1000 < maxSeconds) {
    const res = await http('GET', '/healthz');
    if (res.status === 200 && res.text.includes('"ok":true')) {
      return Math.round((performance.now() - started) / 100) / 10;
    }
    await sleep(2000);
  }
  return null;
}

async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

const stats = {
  health: { ok: 0, fail: 0, maxMs: 0 },
  usage: { ok: 0, fail: 0 },
  p32: { ok: 0, fail: 0 },
  negAuth: { ok: 0, fail: 0 },
  metrics: { ok: 0, fail: 0, leaks: 0 },
  probes: new Map<string, number>(),
  probeUnexpected: 0,
  mem: new Map<string, number[]>(),
  events: [] as Array<Record<string, unknown>>,
};

async function probeOnce(token: string, renderOffset: number): Promise<void> {
  const renderUrls = STATIC_PROBES.slice(renderOffset, renderOffset + 4);
  const jobs: Array<{ mode: 'static' | 'render'; url: string }> = [
    ...STATIC_PROBES.map((url) => ({ mode: 'static' as const, url })),
    ...renderUrls.map((url) => ({ mode: 'render' as const, url })),
  ];
  for (const job of jobs) {
    const res = await http('POST', '/v1/fetch', {
      token,
      body: { url: job.url, mode: job.mode },
    });
    let code = 'none';
    try {
      const parsed = JSON.parse(res.text) as { error?: string };
      code = parsed.error ?? 'none';
    } catch {
      code = 'unparsed';
    }
    const key = `${job.mode}:${res.status}:${code}`;
    stats.probes.set(key, (stats.probes.get(key) ?? 0) + 1);
    const throttled = res.status === 429;
    const ok = res.status >= 400 && res.status < 500 && (EXPECTED_ERRORS.has(code) || throttled);
    if (!ok) {
      stats.probeUnexpected += 1;
      record({ ev: 'probe_unexpected', mode: job.mode, status: res.status, code });
    }
  }
}

async function p32Reads(token: string): Promise<void> {
  const calls: Array<[string, string | undefined]> = [
    ['/v1/funding-events?limit=20', undefined],
    ['/v1/funding-events?limit=20', 'text/csv'],
    ['/v1/collector/status', undefined],
    ['/v1/usage', undefined],
  ];
  for (const [path, accept] of calls) {
    const res = await http('GET', path, { token, ...(accept ? { accept } : {}) });
    const bucket = path === '/v1/usage' ? stats.usage : stats.p32;
    if (res.status === 200) bucket.ok += 1;
    else {
      bucket.fail += 1;
      record({ ev: 'read_failed', path, status: res.status });
    }
  }
  const noAuth = await http('GET', '/v1/funding-events?limit=1');
  const badMetrics = await http('GET', '/metrics');
  if (noAuth.status === 401 && (badMetrics.status === 401 || badMetrics.status === 403)) {
    stats.negAuth.ok += 1;
  } else {
    stats.negAuth.fail += 1;
    record({ ev: 'neg_auth_unexpected', noAuth: noAuth.status, metricsNoToken: badMetrics.status });
  }
}

async function dockerStats(): Promise<void> {
  try {
    const out = await docker([
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}}|{{.MemUsage}}|{{.MemPerc}}|{{.CPUPerc}}|{{.PIDs}}',
      APP_CONTAINER,
      PG_CONTAINER,
    ]);
    for (const line of out.trim().split(/\r?\n/)) {
      const [name, mem, memPerc, cpu, pids] = line.split('|');
      if (!name || !mem) continue;
      const mib = parseMemMiB(mem);
      if (mib !== null) {
        const arr = stats.mem.get(name) ?? [];
        arr.push(mib);
        stats.mem.set(name, arr);
      }
      record({ ev: 'docker_stats', name, mem, memPerc, cpu, pids });
    }
  } catch (err) {
    record({ ev: 'docker_stats_error', error: sanitizeErrorMessage(err) });
  }
}

async function metricsCheck(metricsToken: string, secrets: string[]): Promise<void> {
  const res = await http('GET', '/metrics', { token: metricsToken });
  if (res.status !== 200) {
    stats.metrics.fail += 1;
    record({ ev: 'metrics_failed', status: res.status });
    return;
  }
  stats.metrics.ok += 1;
  const leaked =
    /postgres(ql)?:\/\//i.test(res.text) ||
    /hooks\.slack\.com/i.test(res.text) ||
    secrets.some((s) => s.length >= 8 && res.text.includes(s));
  if (leaked) stats.metrics.leaks += 1;
  const picked: Record<string, string> = {};
  for (const line of res.text.split('\n')) {
    if (/^(fetch_browser_recycles_total|p32_collector_[a-z_]+)(\{[^}]*\})? /.test(line)) {
      const sp = line.lastIndexOf(' ');
      picked[line.slice(0, sp)] = line.slice(sp + 1);
    }
  }
  record({ ev: 'metrics', bytes: res.text.length, leaked, picked });
}

async function runEvent(name: string, action: () => Promise<void>): Promise<void> {
  const before = performance.now();
  record({ ev: 'event_start', name });
  try {
    await action();
  } catch (err) {
    record({ ev: 'event_error', name, error: sanitizeErrorMessage(err) });
  }
  const recoverySec = await waitHealthy(240);
  const entry = { name, recoverySec, totalSec: Math.round((performance.now() - before) / 100) / 10 };
  stats.events.push(entry);
  record({ ev: 'event_done', ...entry });
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.metricsToken) throw new Error('METRICS_TOKEN is required for the soak');
  const metricsToken = config.metricsToken;
  // Host runs reach the dev compose Postgres through the loopback port from docker-compose.dev.yml
  // (same mapping as tests/helpers/throwaway-db.ts); the URL itself is never printed.
  const dbUrl = new URL(config.databaseUrl);
  if (dbUrl.hostname === 'postgres') {
    dbUrl.hostname = '127.0.0.1';
    dbUrl.port = '15432';
  }
  const pool = createPool(dbUrl.toString(), {
    max: config.dbPoolMax,
    idleTimeoutMillis: config.dbIdleTimeoutMs,
    connectionTimeoutMillis: config.dbConnectTimeoutMs,
  });

  const secrets: string[] = [metricsToken];
  for (const url of [config.databaseUrl, config.signalsRoDatabaseUrl]) {
    if (url) {
      try {
        const pw = decodeURIComponent(new URL(url).password);
        if (pw) secrets.push(pw);
      } catch {
        // ignore unparsable URL; never echo it
      }
    }
  }

  const soakToken = generateRawToken();
  secrets.push(soakToken);
  let stop = false;
  process.on('SIGINT', () => {
    stop = true;
  });

  try {
    await pool.query(
      `INSERT INTO "fetch".api_tokens
         (caller_name, token_hash, requests_per_minute, render_budget_per_day, allowed_modes, max_bytes, scopes, revoked_at)
       VALUES ($1, $2, 600, 100000, $3, 5242880, $4::text[], NULL)
       ON CONFLICT (caller_name) DO UPDATE SET
         token_hash = EXCLUDED.token_hash, requests_per_minute = 600, render_budget_per_day = 100000,
         allowed_modes = EXCLUDED.allowed_modes, max_bytes = 5242880, scopes = EXCLUDED.scopes, revoked_at = NULL`,
      [CALLER, hashToken(soakToken), ['static', 'render', 'auto'], ['signals:read', 'signals:ops']],
    );

    const healthy = await waitHealthy(60);
    if (healthy === null) throw new Error('app /healthz not healthy before the soak');
    const usage = await http('GET', '/v1/usage', { token: soakToken });
    if (usage.status !== 200) throw new Error(`soak token not accepted (status ${usage.status})`);

    // Preflight: every hostile probe must be rejected (4xx); otherwise abort before the long run.
    await probeOnce(soakToken, 0);
    if (stats.probeUnexpected > 0) {
      throw new Error(`preflight: ${stats.probeUnexpected} probe(s) were not rejected; aborting`);
    }
    record({ ev: 'preflight_ok', probes: Object.fromEntries(stats.probes) });
    stats.probes.clear();

    const startedAt = performance.now();
    const endAt = startedAt + durationMin * 60_000;
    const next = { health: 0, stats: 0, reads: 0, probes: 0, metrics: 0, heartbeat: 300_000 };
    const done = { appRestart: false, appKill: false, pgRestart: false };
    let renderOffset = 0;
    record({ ev: 'soak_start', durationMin, eventAt });

    while (!stop && performance.now() < endAt) {
      const elapsed = performance.now() - startedAt;
      if (elapsed >= next.health) {
        next.health = elapsed + 30_000;
        const res = await http('GET', '/healthz');
        if (res.status === 200 && res.text.includes('"ok":true')) stats.health.ok += 1;
        else {
          stats.health.fail += 1;
          record({ ev: 'health_failed', status: res.status });
        }
        stats.health.maxMs = Math.max(stats.health.maxMs, res.ms);
      }
      if (elapsed >= next.stats) {
        next.stats = elapsed + 60_000;
        await dockerStats();
      }
      if (elapsed >= next.probes) {
        next.probes = elapsed + 60_000;
        await probeOnce(soakToken, renderOffset);
        renderOffset = (renderOffset + 4) % STATIC_PROBES.length;
      }
      if (elapsed >= next.reads) {
        next.reads = elapsed + 120_000;
        await p32Reads(soakToken);
      }
      if (elapsed >= next.metrics) {
        next.metrics = elapsed + 300_000;
        await metricsCheck(metricsToken, secrets);
      }
      if (!done.appRestart && elapsed >= eventAt.appRestart * 60_000) {
        done.appRestart = true;
        await runEvent('app_restart', async () => {
          await execFileAsync('docker', [...COMPOSE_ARGS, 'restart', 'app']);
        });
      }
      if (!done.appKill && elapsed >= eventAt.appKill * 60_000) {
        done.appKill = true;
        // NOTE: `docker kill` / `docker stop` count as a manual stop on this daemon, so the
        // `unless-stopped` policy does NOT restart the container (observed in the first Phase 11 soak).
        // To exercise the restart policy, make the app process itself exit: SIGTERM to PID 1 from inside.
        await runEvent('app_process_exit_autorestart', async () => {
          await docker(['exec', APP_CONTAINER, 'node', '-e', "process.kill(1, 'SIGTERM')"]);
        });
        try {
          const rc = (await docker(['inspect', '-f', '{{.RestartCount}}', APP_CONTAINER])).trim();
          record({ ev: 'restart_count', container: APP_CONTAINER, restartCount: rc });
        } catch (err) {
          record({ ev: 'inspect_error', error: sanitizeErrorMessage(err) });
        }
      }
      if (!done.pgRestart && elapsed >= eventAt.pgRestart * 60_000) {
        done.pgRestart = true;
        await runEvent('postgres_restart', async () => {
          await execFileAsync('docker', [...COMPOSE_ARGS, 'restart', 'postgres']);
        });
      }
      if (elapsed >= next.heartbeat) {
        next.heartbeat = elapsed + 300_000;
        console.log(
          `[soak ${Math.round(elapsed / 60_000)}m] health ok=${stats.health.ok} fail=${stats.health.fail} ` +
            `probes_unexpected=${stats.probeUnexpected} reads_fail=${stats.p32.fail + stats.usage.fail} ` +
            `events=${stats.events.length}`,
        );
      }
      await sleep(1000);
    }

    // Final log scan (counts only; matched values are never printed)
    let logSummary: Record<string, number> = {};
    try {
      const out = await execFileAsync('docker', ['logs', APP_CONTAINER], {
        maxBuffer: 512 * 1024 * 1024,
      });
      const text = `${out.stdout}\n${out.stderr}`;
      logSummary = {
        lines: text.split('\n').length,
        db_url_pattern: (text.match(/postgres(ql)?:\/\/[^\s"']+/gi) ?? []).length,
        slack_webhook_pattern: (text.match(/hooks\.slack\.com/gi) ?? []).length,
        token_pattern: (text.match(/\bnkf_[A-Za-z0-9_-]{8,}/g) ?? []).length,
        bearer_pattern: (text.match(/bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi) ?? []).length,
        literal_secret_hits: secrets.filter((s) => s.length >= 8 && text.includes(s)).length,
        error_level_lines: (text.match(/"level":50/g) ?? []).length,
      };
    } catch (err) {
      record({ ev: 'log_scan_error', error: sanitizeErrorMessage(err) });
    }

    const dbRows = await pool.query(
      `SELECT COALESCE(error_code, 'null') AS error_code, (status BETWEEN 200 AND 299) AS is_2xx, count(*)::int AS n
         FROM "fetch".fetch_logs WHERE caller_name = $1 GROUP BY 1, 2 ORDER BY 3 DESC`,
      [CALLER],
    );
    const fetchLogs = dbRows.rows as Array<{ error_code: string; is_2xx: boolean | null; n: number }>;

    const memSummary: Record<string, { first: number; max: number; last: number; samples: number }> = {};
    for (const [name, arr] of stats.mem) {
      memSummary[name] = {
        first: Math.round(arr[0]! * 10) / 10,
        max: Math.round(Math.max(...arr) * 10) / 10,
        last: Math.round(arr[arr.length - 1]! * 10) / 10,
        samples: arr.length,
      };
    }

    const summary = {
      durationMinPlanned: durationMin,
      durationMinActual: Math.round((performance.now() - startedAt) / 6000) / 10,
      interrupted: stop,
      health: stats.health,
      usage: stats.usage,
      p32Reads: stats.p32,
      negativeAuth: stats.negAuth,
      metrics: stats.metrics,
      probeUnexpected: stats.probeUnexpected,
      probes: Object.fromEntries(stats.probes),
      events: stats.events,
      memMiB: memSummary,
      appLogScan: logSummary,
      fetchLogsForSoakCaller: fetchLogs,
      fetchLogs2xxCount: fetchLogs.filter((r) => r.is_2xx).reduce((a, r) => a + r.n, 0),
    };
    record({ ev: 'summary', summary });
    console.log(`SOAK SUMMARY ${JSON.stringify(summary)}`);
  } finally {
    try {
      await pool.query(`DELETE FROM "fetch".api_tokens WHERE caller_name = $1`, [CALLER]);
      record({ ev: 'token_removed' });
    } catch {
      try {
        await pool.query(
          `UPDATE "fetch".api_tokens SET revoked_at = now() WHERE caller_name = $1`,
          [CALLER],
        );
        record({ ev: 'token_revoked' });
      } catch (err) {
        record({ ev: 'token_cleanup_error', error: sanitizeErrorMessage(err) });
      }
    }
    await pool.end();
  }
}

main().catch((err) => {
  console.error('soak-offline failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
