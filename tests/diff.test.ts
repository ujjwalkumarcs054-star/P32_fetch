import { execFile } from 'node:child_process';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildChildProcessEnv, CONFIG_DEFAULTS, loadConfig } from '../src/config.js';
import { diffTexts } from '../src/fetch/diff.js';
import { extractContent } from '../src/fetch/extract.js';
import { filterNoise } from '../src/fetch/noise.js';
import { truncateUtf8 } from '../src/fetch/storage.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

describe('Text extraction spacing, noise filter, LCS diff, and sanitization', () => {
  it('inserts clean line breaks between adjacent block elements', () => {
    const html =
      '<html><head><title>Pricing</title></head>' +
      '<body><h1>Plans</h1><p>Starter $19/mo</p><a href="/docs">Docs</a></body></html>';
    const extracted = extractContent(html, 'text/html', new Set(['text']));
    expect(extracted.text).toBe('Plans\nStarter $19/mo\nDocs');
  });

  it('strips relative times, ISO timestamps, counters, and session tokens in noise filter', () => {
    const raw = [
      'Acme Pricing',
      'Pro Tier: $19/mo',
      'Updated 3 minutes ago',
      '2026-12-02T10:15:30Z',
      '1,420 views',
      'csrf_token=abc123def456',
      'Footer static text',
    ].join('\n');

    const res = filterNoise(raw);
    expect(res.cleanLines).toEqual(['Acme Pricing', 'Pro Tier: $19/mo', 'Footer static text']);
    expect(res.noiseFiltered).toBe(4);
  });

  it('computes line-level LCS diff and ignores volatile noise', () => {
    const v1 = [
      'Acme Plans',
      'Pro Tier: $19/mo',
      'Updated 3 minutes ago',
      'Includes 10 seats',
    ].join('\n');

    const v1NoiseOnly = [
      'Acme Plans',
      'Pro Tier: $19/mo',
      'Updated 14 minutes ago',
      'Includes 10 seats',
    ].join('\n');

    const noRealChange = diffTexts(v1, v1NoiseOnly);
    expect(noRealChange.changed).toBe(false);
    expect(noRealChange.similarity).toBe(1);
    expect(noRealChange.added).toEqual([]);
    expect(noRealChange.removed).toEqual([]);
    expect(noRealChange.noise_filtered).toBe(2);

    const v2 = [
      'Acme Plans',
      'Pro Tier: $29/mo',
      'Updated 8 minutes ago',
      'Includes 10 seats',
    ].join('\n');

    const realChange = diffTexts(v1, v2);
    expect(realChange.changed).toBe(true);
    expect(realChange.removed).toEqual(['Pro Tier: $19/mo']);
    expect(realChange.added).toEqual(['Pro Tier: $29/mo']);
    expect(realChange.similarity).toBeLessThan(1);
    expect(realChange.noise_filtered).toBe(2);
  });

  it('handles huge diff inputs (>2500 lines) cleanly without OOM', () => {
    const linesA = Array.from({ length: 2600 }, (_, i) => `line-${i}`);
    const linesB = [...linesA];
    linesB[100] = 'line-100-modified';
    const diff = diffTexts(linesA.join('\n'), linesB.join('\n'));
    expect(diff.changed).toBe(true);
    expect(diff.removed).toEqual(['line-100']);
    expect(diff.added).toEqual(['line-100-modified']);
  });

  it('caps snapshot text at 2 MB and raw HTML at 5 MB on UTF-8 boundaries', () => {
    expect(CONFIG_DEFAULTS.snapshotMaxTextBytes).toBe(2 * 1024 * 1024);
    expect(CONFIG_DEFAULTS.snapshotMaxRawHtmlBytes).toBe(5 * 1024 * 1024);
    expect(CONFIG_DEFAULTS.maxTextBytes).toBe(2 * 1024 * 1024);
    expect(CONFIG_DEFAULTS.diffMaxLcsLines).toBe(2500);

    const multiByte = '€'.repeat(100); // 300 bytes
    const capped = truncateUtf8(multiByte, 10);
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.value, 'utf8')).toBeLessThanOrEqual(10);
    expect(capped.value).toBe('€€€');
  });

  it('never leaks database URLs, passwords, or raw config values in failure paths', async () => {
    const fakeDbUrl = 'postgres://user:super_secret_pw@db.internal:5432/prod_db';
    const sanitized = sanitizeErrorMessage(new Error(`Connection failed for ${fakeDbUrl}`));
    expect(sanitized).not.toContain('super_secret_pw');
    expect(sanitized).not.toContain(fakeDbUrl);
    expect(sanitized).toContain('[REDACTED_DB_URL]');

    // loadConfig must never echo raw env values in thrown errors
    expect(() =>
      loadConfig({
        DATABASE_URL: fakeDbUrl,
        PORT: 'secret_bad_port_value',
      }),
    ).toThrowError('Invalid positive integer for PORT');

    // Fastify logger stream test: ensure database password never appears in logs
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => logChunks.push(chunk.toString('utf8')));

    const app = Fastify({
      logger: {
        level: 'error',
        stream: logStream,
        redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["proxy-authorization"]'],
      },
    });

    app.get('/boom', async (_req, reply) => {
      try {
        throw new Error(`connect ECONNREFUSED ${fakeDbUrl}`);
      } catch (err) {
        const safe = sanitizeErrorMessage(err);
        app.log.error({ msg: safe });
        return reply.code(500).send({ error: 'render_failed', message: safe });
      }
    });

    const res = await app.inject({ method: 'GET', url: '/boom' });
    await app.close();

    const logs = logChunks.join('');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('super_secret_pw');
    expect(logs).not.toContain('super_secret_pw');
    expect(logs).not.toContain(fakeDbUrl);
  });

  it('never leaks DATABASE_URL or config values in stdout/stderr of scripts/ on failure', { timeout: 30_000 }, async () => {
    const execFileAsync = promisify(execFile);
    const fakeDbUrl = 'postgres://user:cli_super_secret_pw@127.0.0.1:1/bad_db';
    // Fake (non-routable) contact so the SEC scripts get past their own config check and reach the fake-DB failure.
    const fakeSecUserAgent = 'FetchServiceTest test-contact@example.invalid';

    const scriptCalls: Array<{ args: string[]; extraEnv?: Record<string, string>; forbidden: string[] }> = [
      {
        args: ['--import', 'tsx', path.resolve('scripts/create-token.ts'), '--caller', 'test-c'],
        forbidden: ['cli_super_secret_pw', fakeDbUrl],
      },
      {
        args: ['--import', 'tsx', path.resolve('scripts/migrate.ts')],
        extraEnv: { MIGRATION_DATABASE_URL: fakeDbUrl },
        forbidden: ['cli_super_secret_pw', fakeDbUrl],
      },
      {
        args: ['--import', 'tsx', path.resolve('scripts/collect-p32.ts')],
        extraEnv: { SIGNALS_DATABASE_URL: fakeDbUrl, SEC_USER_AGENT: fakeSecUserAgent },
        forbidden: ['cli_super_secret_pw', fakeDbUrl],
      },
      {
        args: ['--import', 'tsx', path.resolve('scripts/backfill-p32.ts'), '--since', '2026-10-01', '--until', '2026-10-02'],
        extraEnv: { SIGNALS_DATABASE_URL: fakeDbUrl, SEC_USER_AGENT: fakeSecUserAgent },
        forbidden: ['cli_super_secret_pw', fakeDbUrl],
      },
      {
        args: ['--import', 'tsx', path.resolve('scripts/retention.ts')],
        forbidden: ['cli_super_secret_pw', fakeDbUrl],
      },
      {
        args: ['--import', 'tsx', path.resolve('scripts/create-token.ts'), '--caller', 'test-c'],
        extraEnv: { PORT: 'secret_bad_port_value' },
        forbidden: ['secret_bad_port_value', 'cli_super_secret_pw', fakeDbUrl],
      },
    ];

    for (const call of scriptCalls) {
      let stdout = '';
      let stderr = '';
      let exitCode = 0;
      try {
        const res = await execFileAsync(process.execPath, call.args, {
          // Explicit allowlist only: no `.env` secret is forwarded to the child.
          env: buildChildProcessEnv({
            DATABASE_URL: fakeDbUrl,
            ...(call.extraEnv ?? {}),
          }),
          timeout: 10_000,
        });
        stdout = res.stdout;
        stderr = res.stderr;
      } catch (err) {
        const execErr = err as { code?: number; stdout?: string; stderr?: string };
        exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
        stdout = execErr.stdout ?? '';
        stderr = execErr.stderr ?? '';
      }

      expect(exitCode).not.toBe(0);
      const combined = `${stdout}\n${stderr}`;
      for (const secret of call.forbidden) {
        expect(combined).not.toContain(secret);
      }
    }
  });
});
