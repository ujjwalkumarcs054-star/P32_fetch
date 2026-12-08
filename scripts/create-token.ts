import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/shared/db.js';
import {
  generateRawToken,
  hashToken,
  VALID_TOKEN_SCOPES,
  type FetchMode,
  type TokenScope,
} from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

const CALLER_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const VALID_MODES = new Set<FetchMode>(['static', 'render', 'auto']);

function parsePositiveInt(value: string, flag: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return n;
}

async function main(): Promise<void> {
  // Flag defaults come from config (TOKEN_DEFAULT_RPM, TOKEN_DEFAULT_RENDER_BUDGET, TOKEN_DEFAULT_MAX_BYTES).
  const config = loadConfig();
  const { values } = parseArgs({
    options: {
      caller: { type: 'string' },
      rpm: { type: 'string', default: String(config.tokenDefaultRpm) },
      'render-budget': { type: 'string', default: String(config.tokenDefaultRenderBudget) },
      modes: { type: 'string', default: 'static' },
      'max-bytes': { type: 'string', default: String(config.tokenDefaultMaxBytes) },
      scopes: { type: 'string', default: '' },
      rotate: { type: 'boolean', default: false },
    },
  });

  const callerName = values.caller?.trim();
  if (!callerName || !CALLER_RE.test(callerName)) {
    throw new Error('Missing or invalid --caller (expected lowercase alphanumeric, _, -)');
  }

  const rpm = parsePositiveInt(values.rpm, '--rpm');
  const renderBudget = parsePositiveInt(values['render-budget'], '--render-budget');
  const maxBytes = parsePositiveInt(values['max-bytes'], '--max-bytes');
  const modes = values.modes
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  if (modes.length === 0 || modes.some((m) => !VALID_MODES.has(m as FetchMode))) {
    throw new Error('--modes must be a comma-separated subset of static,render,auto');
  }

  const scopes = values.scopes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (scopes.some((s) => !VALID_TOKEN_SCOPES.has(s as TokenScope))) {
    throw new Error('--scopes must be a comma-separated subset of signals:read,signals:ops');
  }

  const pool = createPool(config.databaseUrl, {
    max: config.dbPoolMax,
    idleTimeoutMillis: config.dbIdleTimeoutMs,
    connectionTimeoutMillis: config.dbConnectTimeoutMs,
  });

  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);

  try {
    if (values.rotate) {
      await pool.query(
        `INSERT INTO "fetch".api_tokens
           (caller_name, token_hash, requests_per_minute, render_budget_per_day, allowed_modes, max_bytes, scopes, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], NULL)
         ON CONFLICT (caller_name) DO UPDATE SET
           token_hash = EXCLUDED.token_hash,
           requests_per_minute = EXCLUDED.requests_per_minute,
           render_budget_per_day = EXCLUDED.render_budget_per_day,
           allowed_modes = EXCLUDED.allowed_modes,
           max_bytes = EXCLUDED.max_bytes,
           scopes = EXCLUDED.scopes,
           revoked_at = NULL`,
        [callerName, tokenHash, rpm, renderBudget, modes, maxBytes, scopes],
      );
    } else {
      const result = await pool.query(
        `INSERT INTO "fetch".api_tokens
           (caller_name, token_hash, requests_per_minute, render_budget_per_day, allowed_modes, max_bytes, scopes)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[])
         ON CONFLICT (caller_name) DO NOTHING
         RETURNING id`,
        [callerName, tokenHash, rpm, renderBudget, modes, maxBytes, scopes],
      );
      if (result.rowCount === 0) {
        throw new Error(
          `Caller "${callerName}" already exists. Re-run with --rotate to issue a new token.`,
        );
      }
    }

    // Print plaintext token once to stdout; never log or persist plaintext.
    process.stdout.write(
      [
        `Created token for caller "${callerName}" (modes=${modes.join(',')}, scopes=${scopes.join(',') || 'none'}, rpm=${rpm}, max_bytes=${maxBytes}).`,
        'Save this token now — it is stored hashed and will NOT be shown again:',
        rawToken,
        '',
      ].join('\n'),
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Failed to create token:', sanitizeErrorMessage(err));
  process.exit(1);
});
