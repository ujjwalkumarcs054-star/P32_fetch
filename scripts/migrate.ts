import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createPool, runMigrations } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidateSrc = path.resolve(__dirname, '../migrations');
  const candidateDist = path.resolve(__dirname, '../../migrations');
  const migrationsDir = fs.existsSync(candidateSrc) ? candidateSrc : candidateDist;

  try {
    const applied = await runMigrations(pool, migrationsDir);
    if (applied.length === 0) {
      console.log('No new migrations to apply.');
    } else {
      console.log(`Applied migrations: ${applied.join(', ')}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
