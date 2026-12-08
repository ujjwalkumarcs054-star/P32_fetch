import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { formatPrecisionSampleCsv, selectPrecisionSample } from '../src/p32/precision.js';
import { createPool, poolLimitsFromConfig, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === 'postgres' && !fsSync.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string' },
      // Default sample size comes from config (P32_PRECISION_SAMPLE_SIZE); --limit overrides it per run.
      limit: { type: 'string' },
      out: { type: 'string' },
    },
  });

  const config = loadConfig();
  const limit =
    values.limit !== undefined ? Number.parseInt(values.limit, 10) : config.p32PrecisionSampleSize;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('--limit must be an integer between 1 and 1000');
  }

  const rawSignalsConn = config.signalsRoDatabaseUrl ?? config.signalsDatabaseUrl;
  if (!rawSignalsConn) {
    throw new Error(
      'SIGNALS_RO_DATABASE_URL or SIGNALS_DATABASE_URL environment variable is required',
    );
  }
  const fetchDbUrl = replaceDbHostForHostRunner(config.databaseUrl);
  const signalsConn = replaceDbHostForHostRunner(rawSignalsConn);

  const fetchPool = createPool(fetchDbUrl, poolLimitsFromConfig(config));
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsConn, poolLimitsFromConfig(config));
  try {
    const sample = await selectPrecisionSample(signalsPool, {
      ...(values.seed ? { seed: values.seed } : {}),
      limit,
      techGroups: config.p32TechIndustryGroups,
    });
    const csv = formatPrecisionSampleCsv(sample.rows);

    if (values.out) {
      const outDir = path.dirname(values.out);
      if (outDir && outDir !== '.') {
        await fs.mkdir(outDir, { recursive: true });
      }
      await fs.writeFile(values.out, csv, 'utf8');
      console.log(
        `Seed: ${sample.seed} (sampled ${sample.rows.length} of ${sample.totalEligible} eligible issuers -> ${values.out})`,
      );
    } else {
      console.error(
        `Seed: ${sample.seed} (sampled ${sample.rows.length} of ${sample.totalEligible} eligible issuers)`,
      );
      process.stdout.write(csv);
    }
  } finally {
    await signalsPool.end();
  }
}

main().catch((err) => {
  console.error('Precision sample export failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
