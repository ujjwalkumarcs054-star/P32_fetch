import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { formatPrecisionSampleCsv, selectPrecisionSample } from '../src/p32/precision.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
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
      limit: { type: 'string', default: '50' },
      out: { type: 'string' },
    },
  });

  const limit = Number.parseInt(values.limit, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('--limit must be an integer between 1 and 1000');
  }

  const config = loadConfig();
  const rawSignalsConn = config.signalsRoDatabaseUrl ?? config.signalsDatabaseUrl;
  if (!rawSignalsConn) {
    throw new Error(
      'SIGNALS_RO_DATABASE_URL or SIGNALS_DATABASE_URL environment variable is required',
    );
  }
  const fetchDbUrl = replaceDbHostForHostRunner(config.databaseUrl);
  const signalsConn = replaceDbHostForHostRunner(rawSignalsConn);

  const fetchPool = createPool(fetchDbUrl);
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsConn);
  try {
    const sample = await selectPrecisionSample(signalsPool, {
      ...(values.seed ? { seed: values.seed } : {}),
      limit,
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
