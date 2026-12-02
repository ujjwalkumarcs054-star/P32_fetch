import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { enumerateCalendarDays, runBackfill } from '../src/p32/collector.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function yesterdayUtc(): string {
  const now = new Date();
  const y = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  return y.toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      since: { type: 'string', default: '2026-10-01' },
      until: { type: 'string', default: yesterdayUtc() },
    },
  });

  const config = loadConfig();
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL environment variable is required for P32 backfill');
  }

  const days = enumerateCalendarDays(values.since, values.until);

  const fetchPool = createPool(config.databaseUrl);
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(config.signalsDatabaseUrl);
  const rateGate = createPgSecRateGate(signalsPool);
  const client = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate,
    ...(config.secMaxRps !== undefined ? { maxRps: config.secMaxRps } : {}),
  });

  try {
    const result = await runBackfill({
      pool: signalsPool,
      client,
      days,
      logWarning: (msg) => console.warn(msg),
    });

    if (result.exitedDueToLock) {
      console.log(result.message);
      return;
    }

    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
    await signalsPool.end();
  }
}

main().catch((err) => {
  console.error('Backfill failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
