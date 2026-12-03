import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import {
  assertValidBotInfoUrlForDomainVerify,
  verifyCompanyDomains,
} from '../src/p32/domain-verify.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === 'postgres' && !fs.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== value || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'fetch-url': { type: 'string', default: 'http://127.0.0.1:3000' },
      limit: { type: 'string', default: '45' },
      'max-sec-requests': { type: 'string', default: '45' },
      'max-fetch-calls': { type: 'string', default: '150' },
      'token-stdin': { type: 'boolean', default: false },
    },
  });

  const limitIssuers = parsePositiveInt(values.limit, '--limit');
  const maxSecRequestsPerRun = parsePositiveInt(values['max-sec-requests'], '--max-sec-requests');
  const maxFetchCallsPerRun = parsePositiveInt(values['max-fetch-calls'], '--max-fetch-calls');
  const fetchBaseUrl = values['fetch-url'].trim().replace(/\/+$/, '');

  if (!values['token-stdin']) {
    throw new Error('Pass the p32 static fetch token via stdin with --token-stdin');
  }

  const config = loadConfig();
  assertValidBotInfoUrlForDomainVerify(config.botInfoUrl);
  if (!config.secUserAgent || config.secUserAgent.toLowerCase().includes('example.com')) {
    throw new Error('SEC_USER_AGENT in .env must be set with a real contact email (not example.com)');
  }
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL is required');
  }

  const fetchToken = await readStdinText();
  if (!fetchToken) {
    throw new Error('No fetch token received on stdin');
  }

  const fetchDbUrl = replaceDbHostForHostRunner(config.databaseUrl);
  const signalsDbUrl = replaceDbHostForHostRunner(config.signalsDatabaseUrl);

  const fetchPool = createPool(fetchDbUrl);
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsDbUrl);
  const edgarClient = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate: createPgSecRateGate(signalsPool),
    ...(config.secMaxRps !== undefined ? { maxRps: config.secMaxRps } : {}),
    maxRetries: 0,
    maxTotalRequests: maxSecRequestsPerRun,
    abortOnAny403: true,
    maxConsecutive429BeforeAbort: 2,
  });

  try {
    const report = await verifyCompanyDomains({
      pool: signalsPool,
      edgarClient,
      fetchBaseUrl,
      fetchToken,
      botInfoUrl: config.botInfoUrl,
      limitIssuers,
      maxSecRequestsPerRun,
      maxFetchCallsPerRun,
    });

    console.log(
      JSON.stringify(
        {
          botInfoUrl: config.botInfoUrl,
          userAgent: config.userAgent,
          edgarRequestsActual: edgarClient.getRequestCount(),
          ...report,
        },
        null,
        2,
      ),
    );
    if (report.aborted) {
      process.exitCode = 1;
    }
  } finally {
    await edgarClient.close();
    await signalsPool.end();
  }
}

main().catch((err) => {
  console.error('domain-verify failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
