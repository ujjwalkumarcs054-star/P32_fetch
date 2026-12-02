import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

export type FetchMode = 'static' | 'render' | 'auto';

export interface CallerContext {
  callerName: string;
  requestsPerMinute: number;
  renderBudgetPerDay: number;
  allowedModes: FetchMode[];
  maxBytes: number;
}

interface TokenRow {
  caller_name: string;
  token_hash: string;
  requests_per_minute: number;
  render_budget_per_day: number;
  allowed_modes: string[];
  max_bytes: number;
}

export interface TokenStore {
  listActiveTokens(): Promise<TokenRow[]>;
}

export function createPgTokenStore(pool: Pool): TokenStore {
  return {
    async listActiveTokens(): Promise<TokenRow[]> {
      const res = await pool.query<TokenRow>(
        `SELECT caller_name, token_hash, requests_per_minute, render_budget_per_day, allowed_modes, max_bytes
         FROM "fetch".api_tokens
         WHERE revoked_at IS NULL`,
      );
      return res.rows;
    },
  };
}

/**
 * Generates a cryptographically random bearer token.
 * Plaintext must only be returned to the operator once by the CLI and never stored or logged.
 */
export function generateRawToken(): string {
  const bytes = crypto.randomBytes(32);
  return `nkf_${bytes.toString('base64url')}`;
}

/**
 * Computes the SHA-256 hex digest of a raw token for persistent storage and comparison.
 */
export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Constant-time SHA-256 digest comparison using crypto.timingSafeEqual.
 */
export function constantTimeHashEquals(expectedHex: string, candidateHex: string): boolean {
  if (expectedHex.length !== 64 || candidateHex.length !== 64) {
    return false;
  }
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(candidateHex, 'hex');
  if (a.length !== 32 || b.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const spaceIndex = authorizationHeader.indexOf(' ');
  if (spaceIndex <= 0) {
    return null;
  }
  const scheme = authorizationHeader.slice(0, spaceIndex);
  if (scheme.toLowerCase() !== 'bearer') {
    return null;
  }
  const token = authorizationHeader.slice(spaceIndex + 1).trim();
  if (!token || token.length < 16 || token.length > 256) {
    return null;
  }
  return token;
}

/**
 * Constant-time verification of a static Bearer secret (e.g. METRICS_TOKEN).
 * Fails closed when expectedToken is null/empty. Never logs either value.
 */
export function verifyStaticBearerToken(
  expectedToken: string | null | undefined,
  authorizationHeader: string | undefined,
): boolean {
  if (!expectedToken) {
    return false;
  }
  const candidate = extractBearerToken(authorizationHeader);
  if (!candidate) {
    return false;
  }
  return constantTimeHashEquals(hashToken(expectedToken), hashToken(candidate));
}

export async function authenticateBearerToken(
  store: TokenStore,
  authorizationHeader: string | undefined,
): Promise<CallerContext | null> {
  const rawToken = extractBearerToken(authorizationHeader);
  if (!rawToken) {
    return null;
  }

  const candidateHash = hashToken(rawToken);
  const rows = await store.listActiveTokens();

  // Scan all active rows without short-circuiting so comparison timing does not reveal row position.
  let matched: TokenRow | null = null;
  for (const row of rows) {
    if (constantTimeHashEquals(row.token_hash, candidateHash)) {
      matched = row;
    }
  }

  if (!matched) {
    return null;
  }

  const allowedModes = matched.allowed_modes.filter(
    (m): m is FetchMode => m === 'static' || m === 'render' || m === 'auto',
  );

  return {
    callerName: matched.caller_name,
    requestsPerMinute: matched.requests_per_minute,
    renderBudgetPerDay: matched.render_budget_per_day,
    allowedModes,
    maxBytes: matched.max_bytes,
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    caller?: CallerContext;
  }
}

export function makeAuthHook(store: TokenStore) {
  return async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const caller = await authenticateBearerToken(store, request.headers.authorization);
    if (!caller) {
      await reply.code(401).send({
        error: 'unauthorized',
        message: 'Valid Bearer token required',
      });
      return;
    }
    request.caller = caller;
  };
}
