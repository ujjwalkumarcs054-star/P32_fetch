export interface NoiseFilterResult {
  cleanText: string;
  cleanLines: string[];
  noiseFiltered: number;
}

const VOLATILE_PATTERNS: RegExp[] = [
  // Relative time phrases ("updated 3 minutes ago", "2 hours ago", "just now")
  /\b(?:(?:last\s+)?(?:updated|modified|refreshed|checked|posted|seen)\s+)?(?:\d+|a|an)\s+(?:second|sec|minute|min|hour|hr|day|week|month|year)s?\s+ago\b/gi,
  /\b(?:last\s+)?(?:updated|modified|refreshed)\s*:?\s*just\s+now\b/gi,
  // ISO-8601 timestamps
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
  // Dynamic visitor/view counters
  /\b\d[\d,]*\s+(?:views?|visitors?|users?\s+online|readers?|subscribers?|downloads?)\b/gi,
  // Session / CSRF / nonce / cache-buster tokens
  /\b(?:csrf[_-]?token|session[_-]?id|nonce|request[_-]?id|trace[_-]?id|cache[_-]?bust|_ts)\s*[=:]\s*[A-Za-z0-9._-]{6,}\b/gi,
];

/**
 * Strips volatile noise (relative times, timestamps, counters, session tokens)
 * before computing text_hash or line-level diffs. Written fresh (no reference/noise.js).
 */
export function filterNoise(text: string): NoiseFilterResult {
  const rawLines = text.split(/\r?\n/);
  const cleanLines: string[] = [];
  let noiseFiltered = 0;

  for (const rawLine of rawLines) {
    let line = rawLine.trim();
    if (!line) continue;

    let lineHadNoise = false;
    for (const pattern of VOLATILE_PATTERNS) {
      pattern.lastIndex = 0;
      const replaced = line.replace(pattern, () => {
        lineHadNoise = true;
        return '';
      });
      line = replaced;
    }

    // Clean up leftover empty brackets/separators around stripped phrases
    if (lineHadNoise) {
      noiseFiltered += 1;
      line = line
        .replace(/\(\s*\)/g, '')
        .replace(/\[\s*\]/g, '')
        .replace(/^[\s|:;,-]+|[\s|:;,-]+$/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    }

    // Drop lines that only carried volatile label prefixes like "Updated:" or "Last updated"
    if (
      !line ||
      /^(?:last\s+)?(?:updated|modified|refreshed|checked|session|visitors?|views?)[:\s-]*$/i.test(
        line,
      )
    ) {
      if (!lineHadNoise && line) {
        noiseFiltered += 1;
      }
      continue;
    }

    cleanLines.push(line);
  }

  return {
    cleanText: cleanLines.join('\n'),
    cleanLines,
    noiseFiltered,
  };
}
