import { CONFIG_DEFAULTS } from '../../src/config.js';

/**
 * Limits that `safeFetchStatic` requires on every request (it has no fallbacks of its own).
 * Built from the config defaults so tests exercise the same values production loads.
 */
export function fetchLimits(
  overrides: Partial<{
    timeoutMs: number;
    maxBytes: number;
    maxDecompressedBytes: number;
    maxRedirects: number;
  }> = {},
): { timeoutMs: number; maxBytes: number; maxDecompressedBytes: number; maxRedirects: number } {
  return {
    timeoutMs: CONFIG_DEFAULTS.defaultTimeoutMs,
    maxBytes: CONFIG_DEFAULTS.defaultMaxBytes,
    maxDecompressedBytes: CONFIG_DEFAULTS.maxDecompressedBytes,
    maxRedirects: CONFIG_DEFAULTS.fetchMaxRedirects,
    ...overrides,
  };
}

/** Options `startFilteringProxy` requires (no fallback for the idle timeout). */
export function proxyLimits(): { idleTimeoutMs: number } {
  return { idleTimeoutMs: CONFIG_DEFAULTS.proxyIdleTimeoutMs };
}
