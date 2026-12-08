import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LATEST_SCHEMA_MIGRATION } from '../src/shared/db.js';

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '..', 'migrations');

describe('LATEST_SCHEMA_MIGRATION guard', () => {
  it('is the highest-numbered file in migrations/ (bump it whenever a migration is added)', () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{3}_.+\.sql$/.test(name))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    expect(LATEST_SCHEMA_MIGRATION).toBe(files[files.length - 1]);
  });
});
