import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { resetPermanentFailures } from '../src/p32/collector.js';
import { createPool, poolLimitsFromConfig, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      accession: { type: 'string' },
      all: { type: 'boolean', default: false },
    },
  });

  const config = loadConfig();
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL (signals_app) environment variable is required');
  }

  const fetchPool = createPool(config.databaseUrl, poolLimitsFromConfig(config));
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(config.signalsDatabaseUrl, poolLimitsFromConfig(config));
  try {
    const res = await resetPermanentFailures(signalsPool, {
      ...(values.accession ? { accessionNo: values.accession } : {}),
      ...(values.all ? { all: true } : {}),
    });
    console.log(
      JSON.stringify({
        ok: true,
        scope: values.all ? 'all' : values.accession,
        clearedCount: res.clearedCount,
      }),
    );
  } finally {
    await signalsPool.end();
  }
}

main().catch((err) => {
  console.error('reset-permanent-failures failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
