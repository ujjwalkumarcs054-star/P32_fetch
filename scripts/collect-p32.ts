import { loadConfig } from '../src/config.js';
import { collectDays } from '../src/p32/collector.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function getLastNUtcDays(n: number): string[] {
  const days: string[] = [];
  const now = new Date();
  for (let offset = 1; offset <= n; offset += 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    days.push(d.toISOString().slice(0, 10));
  }
  return days.reverse();
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL environment variable is required for P32 collector');
  }

  const daysArgIdx = process.argv.indexOf('--days');
  const numDays =
    daysArgIdx >= 0 && process.argv[daysArgIdx + 1]
      ? Number.parseInt(process.argv[daysArgIdx + 1]!, 10)
      : 3;
  if (!Number.isFinite(numDays) || numDays <= 0 || numDays > 30) {
    throw new Error('--days must be an integer between 1 and 30');
  }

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
    const days = getLastNUtcDays(numDays);
    const result = await collectDays({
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
  console.error('Collector failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
