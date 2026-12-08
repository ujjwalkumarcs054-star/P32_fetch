import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function listTs(dir: string): string[] {
  const out: string[] = [];
  // The Playwright test image does not contain every folder (for example demo/); a missing folder has nothing to scan.
  if (!fs.existsSync(path.join(ROOT, dir))) return out;
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTs(rel));
    else if (entry.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

describe('process.env is read only in src/config.ts', () => {
  it('finds no reference to process.env, loadEnvFile or import.meta.env outside src/config.ts (comments excluded)', () => {
    const offenders: string[] = [];
    for (const dir of ['src', 'scripts', 'demo', 'tests']) {
      for (const file of listTs(dir)) {
        if (file === 'src/config.ts' || file === 'tests/config-guards.test.ts') continue;
        read(file)
          .split(/\r?\n/)
          .forEach((line, idx) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
            if (/process\.env|process\.loadEnvFile|import\.meta\.env/.test(line)) offenders.push(`${file}:${idx + 1}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });
});

// Names that config.ts reads but that are not thresholds or limits, plus variables only used by the postgres init.
const NOT_LIMITS = new Set([
  'MIGRATION_DATABASE_URL',
  'DATABASE_URL',
  'SIGNALS_DATABASE_URL',
  'SIGNALS_RO_DATABASE_URL',
  'FETCH_DB_USER',
  'FETCH_DB_PASSWORD',
  'SIGNALS_DB_USER',
  'SIGNALS_DB_PASSWORD',
  'SIGNALS_RO_DB_USER',
  'SIGNALS_RO_DB_PASSWORD',
  'POSTGRES_DB',
  'LOG_LEVEL',
  'BOT_INFO_URL',
  'METRICS_TOKEN',
  'SEC_USER_AGENT',
  'SLACK_ALERT_WEBHOOK_URL',
  'SHOTS_DIR',
  'P32_ENVIRONMENT',
  'P32_SCHEDULER_ENABLED',
]);

// Variables only used by scripts run by hand with --env-file; they are not passed through compose.
const CLI_ONLY = new Set([
  'TOKEN_DEFAULT_RPM',
  'TOKEN_DEFAULT_RENDER_BUDGET',
  'TOKEN_DEFAULT_MAX_BYTES',
  'P32_COLLECT_DEFAULT_MAX_REQUESTS',
  'P32_PRECISION_SAMPLE_SIZE',
  'P32_DOMAIN_VERIFY_LIMIT_ISSUERS',
  'P32_DOMAIN_VERIFY_MAX_SEC_REQUESTS',
  'P32_DOMAIN_VERIFY_MAX_FETCH_CALLS',
  'P32_DOMAIN_VERIFY_MAX_CONSECUTIVE_NETWORK_FAILURES',
  'P32_DOMAIN_VERIFY_TLDS',
  'P32_TECH_INDUSTRY_GROUPS',
  'P32_PARKED_DOMAINS',
  'P32_FOR_SALE_PATTERNS',
  'P32_PLACEHOLDER_PATTERNS',
]);

function envNamesInConfig(): string[] {
  const names = new Set<string>();
  for (const m of read('src/config.ts').matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/g)) {
    names.add(m[1] as string);
  }
  return [...names].sort();
}

function composeServices(): Record<string, string> {
  const text = read('docker-compose.yml');
  const services: Record<string, string> = {};
  let current: string | null = null;
  let inServices = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (/^\S/.test(line) && !/^services:/.test(line) && !line.startsWith('#')) inServices = false;
    if (!inServices) continue;
    const header = /^ {2}([a-z0-9-]+):\s*$/.exec(line);
    if (header) {
      current = header[1] as string;
      services[current] = '';
      continue;
    }
    if (current) services[current] += `${line}\n`;
  }
  return services;
}

function declares(block: string, name: string): boolean {
  return new RegExp(`^\\s+${name}:`, 'm').test(block);
}

describe('every environment variable read by config.ts is documented and wired', () => {
  const names = envNamesInConfig();

  it('finds a plausible number of variables (guards the extraction itself)', () => {
    expect(names.length).toBeGreaterThan(100);
    expect(names).toContain('SEC_MAX_RPS');
    expect(names).toContain('P32_RELATED_PERSON_RETENTION_DAYS');
  });

  it('lists every variable in docs/configuration.md', () => {
    const docs = read('docs/configuration.md');
    const missing = names.filter((n) => !docs.includes(n));
    expect(missing).toEqual([]);
    for (const extra of ['APP_MEM_LIMIT', 'APP_SHM_SIZE']) expect(docs).toContain(extra);
  });

  it('passes every variable through at least one compose service (or marks it CLI-only)', () => {
    const services = composeServices();
    expect(Object.keys(services)).toEqual(expect.arrayContaining(['postgres', 'app', 'migrate', 'p32-scheduler', 'retention']));
    const everything = Object.values(services).join('\n');
    const missing = names.filter((n) => !CLI_ONLY.has(n) && !declares(everything, n));
    expect(missing).toEqual([]);
    for (const cliOnly of CLI_ONLY) {
      expect(declares(everything, cliOnly), `${cliOnly} is CLI-only and must not be in compose`).toBe(false);
      expect(names).toContain(cliOnly);
    }
  });

  it('passes each limit to the service(s) that use it', () => {
    const services = composeServices();
    const rules: Array<{ test: RegExp; services: string[] }> = [
      { test: /^(FETCH_|BROWSER_|ROBOTS_|SCREENSHOT_|SNAPSHOT_|HTTP_|PROXY_|DIFF_|RETRY_AFTER|P32_API_|P32_STATUS_|DOMAIN_M)/, services: ['app'] },
      { test: /^(SEC_(?!USER)|P32_SCHEDULER_(?!ENABLED)|P32_STALE|P32_ALERT|SLACK_ALERT_TIMEOUT|P32_FORM_D|P32_PERMANENT|P32_RECONCILE|P32_BACKFILL|P32_VEHICLE_)/, services: ['p32-scheduler'] },
      { test: /^(RETENTION_(?!RAW)|P32_RELATED_PERSON_RETENTION_DAYS|SHOTS_MAX_BYTES)/, services: ['retention'] },
      { test: /^(RETENTION_RAW_HTML_DAYS|SHOTS_MAX_BYTES)$/, services: ['app'] },
      { test: /^DB_(POOL|IDLE|CONNECT)/, services: ['app', 'p32-scheduler', 'retention'] },
      { test: /^SIGNALS_RO_STATEMENT_TIMEOUT_MS$/, services: ['migrate'] },
    ];
    const problems: string[] = [];
    for (const name of names) {
      if (NOT_LIMITS.has(name) || CLI_ONLY.has(name)) continue;
      for (const rule of rules) {
        if (!rule.test.test(name)) continue;
        for (const svc of rule.services) {
          if (!declares(services[svc] ?? '', name)) problems.push(`${name} missing in ${svc}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('passes limits through blank, with no default repeated in compose', () => {
    const services = composeServices();
    const offenders: string[] = [];
    for (const [svc, block] of Object.entries(services)) {
      for (const name of names) {
        if (NOT_LIMITS.has(name) || CLI_ONLY.has(name)) continue;
        const m = new RegExp(`^\\s+${name}:\\s*(.*)$`, 'm').exec(block);
        if (m && m[1] !== `\${${name}:-}`) offenders.push(`${svc}:${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the new app memory settings in compose with their documented defaults', () => {
    const app = composeServices()['app'] ?? '';
    expect(app).toContain('mem_limit: ${APP_MEM_LIMIT:-3g}');
    expect(app).toContain('shm_size: ${APP_SHM_SIZE:-512m}');
  });
});
