import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  formatPrecisionScoreReport,
  scorePrecisionSampleCsv,
} from '../src/p32/precision.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const filePath = values.file ?? positionals[0];
  if (!filePath) {
    throw new Error(
      'Usage: npx tsx scripts/score-precision-sample.ts --file <labeled-sample.csv> [--json]',
    );
  }

  const csvText = await fs.readFile(filePath, 'utf8');
  const report = scorePrecisionSampleCsv(csvText);

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatPrecisionScoreReport(report));
  }
}

main().catch((err) => {
  console.error('Precision scoring failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
