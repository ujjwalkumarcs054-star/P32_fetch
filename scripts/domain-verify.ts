import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import {
  assertValidBotInfoUrlForDomainVerify,
  domainVerifyLimitsFromConfig,
  domainVerifyRulesFromConfig,
  verifyCompanyDomains,
} from '../src/p32/domain-verify.js';
import {
  createPgSecRateGate,
  EdgarClient,
  edgarClientOptionsFromConfig,
} from '../src/p32/edgar-client.js';
import { createPool, poolLimitsFromConfig, verifyLatestMigration } from '../src/shared/db.js';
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
      // Limits default to config (P32_DOMAIN_VERIFY_*); these flags override them for this run only.
      limit: { type: 'string' },
      'max-sec-requests': { type: 'string' },
      'max-fetch-calls': { type: 'string' },
      'token-stdin': { type: 'boolean', default: false },
    },
  });

  const config = loadConfig();
  const configLimits = domainVerifyLimitsFromConfig(config);
  const limitIssuers =
    values.limit !== undefined ? parsePositiveInt(values.limit, '--limit') : configLimits.limitIssuers;
  const maxSecRequestsPerRun =
    values['max-sec-requests'] !== undefined
      ? parsePositiveInt(values['max-sec-requests'], '--max-sec-requests')
      : configLimits.maxSecRequestsPerRun;
  const maxFetchCallsPerRun =
    values['max-fetch-calls'] !== undefined
      ? parsePositiveInt(values['max-fetch-calls'], '--max-fetch-calls')
      : configLimits.maxFetchCallsPerRun;
  const fetchBaseUrl = values['fetch-url'].trim().replace(/\/+$/, '');

  if (!values['token-stdin']) {
    throw new Error('Pass the p32 static fetch token via stdin with --token-stdin');
  }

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

  const fetchPool = createPool(fetchDbUrl, poolLimitsFromConfig(config));
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsDbUrl, poolLimitsFromConfig(config));
  const edgarClient = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate: createPgSecRateGate(signalsPool),
    ...edgarClientOptionsFromConfig(config),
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
      maxConsecutiveNetworkFailures: configLimits.maxConsecutiveNetworkFailures,
      rules: domainVerifyRulesFromConfig(config),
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
