import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMigrationConfig } from '../src/config.js';
import {
  createPool,
  ensureRuntimeRolesAndSchemas,
  grantRuntimeSchemaPrivileges,
  runMigrations,
} from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

async function main(): Promise<void> {
  const migConfig = loadMigrationConfig();
  const pool = createPool(migConfig.migrationDatabaseUrl);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidateSrc = path.resolve(__dirname, '../migrations');
  const candidateDist = path.resolve(__dirname, '../../migrations');
  const migrationsDir = fs.existsSync(candidateSrc) ? candidateSrc : candidateDist;

  try {
    await ensureRuntimeRolesAndSchemas(pool, {
      fetchDbUser: migConfig.fetchDbUser,
      fetchDbPassword: migConfig.fetchDbPassword,
      signalsDbUser: migConfig.signalsDbUser,
      signalsDbPassword: migConfig.signalsDbPassword,
      signalsRoDbUser: migConfig.signalsRoDbUser,
      signalsRoDbPassword: migConfig.signalsRoDbPassword,
      postgresDb: migConfig.postgresDb,
    });

    const applied = await runMigrations(pool, migrationsDir);

    await grantRuntimeSchemaPrivileges(pool, {
      fetchDbUser: migConfig.fetchDbUser,
      signalsDbUser: migConfig.signalsDbUser,
      signalsRoDbUser: migConfig.signalsRoDbUser,
      signalsRoStatementTimeoutMs: migConfig.signalsRoStatementTimeoutMs,
    });

    if (applied.length === 0) {
      console.log('No new migrations to apply (roles and runtime privileges verified).');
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
