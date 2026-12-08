import { CONFIG_DEFAULTS } from '../config.js';
import { filterNoise } from './noise.js';

export interface DiffResult {
  changed: boolean;
  similarity: number;
  added: string[];
  removed: string[];
  noise_filtered: number;
}

function computeLineLcsDiff(a: string[], b: string[], maxLcsLines: number): {
  added: string[];
  removed: string[];
  lcsLen: number;
} {
  const m = a.length;
  const n = b.length;

  // Fallback for huge pages to avoid O(m*n) memory blowup under 3g cap
  if (m > maxLcsLines || n > maxLcsLines) {
    const bSet = new Set(b);
    const aSet = new Set(a);
    const removed = a.filter((line) => !bSet.has(line));
    const added = b.filter((line) => !aSet.has(line));
    const lcsLen = Math.max(0, Math.min(a.length - removed.length, b.length - added.length));
    return { added, removed, lcsLen };
  }

  // Flat Int32Array DP table for speed and compact memory
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    const lineA = a[i];
    for (let j = n - 1; j >= 0; j--) {
      if (lineA === b[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      removed.push(a[i]!);
      i += 1;
    } else {
      added.push(b[j]!);
      j += 1;
    }
  }
  while (i < m) {
    removed.push(a[i]!);
    i += 1;
  }
  while (j < n) {
    added.push(b[j]!);
    j += 1;
  }

  return { added, removed, lcsLen: dp[0]! };
}

/**
 * Computes a noise-filtered, line-level LCS diff between two text snapshots.
 * Written fresh (no reference/diff.js).
 */
export function diffTexts(
  textA: string,
  textB: string,
  /** Line count above which a cheaper approximation replaces the full LCS matrix (DIFF_MAX_LCS_LINES). */
  maxLcsLines: number = CONFIG_DEFAULTS.diffMaxLcsLines,
): DiffResult {
  const cleanA = filterNoise(textA);
  const cleanB = filterNoise(textB);
  const { added, removed, lcsLen } = computeLineLcsDiff(
    cleanA.cleanLines,
    cleanB.cleanLines,
    maxLcsLines,
  );

  const totalLines = cleanA.cleanLines.length + cleanB.cleanLines.length;
  const similarity =
    totalLines === 0 ? 1 : Number(((2 * lcsLen) / totalLines).toFixed(4));

  return {
    changed: added.length > 0 || removed.length > 0,
    similarity,
    added,
    removed,
    noise_filtered: cleanA.noiseFiltered + cleanB.noiseFiltered,
  };
}
