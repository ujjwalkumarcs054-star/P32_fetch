import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { CONFIG_DEFAULTS } from '../config.js';

export type IncludeField = 'text' | 'html' | 'links' | 'meta';

export type FetchErrorCode =
  | 'blocked_address'
  | 'bad_scheme'
  | 'robots_disallowed'
  | 'timeout'
  | 'too_large'
  | 'blocked_by_site'
  | 'rate_limited'
  | 'pool_busy'
  | 'render_failed';

export const ROBOTS_BLOCK_REASONS = [
  'disallow_user_agent',
  'disallow_wildcard',
  'denylist',
  'robots_http_401_403',
  'robots_http_429',
  'robots_http_5xx',
  'robots_http_other',
  'robots_timeout',
  'robots_connection_error',
  'robots_too_large',
] as const;

export type RobotsBlockReason = (typeof ROBOTS_BLOCK_REASONS)[number];

export class FetchServiceError extends Error {
  readonly code: FetchErrorCode;
  readonly httpStatus: number;
  readonly retryAfterSeconds: number | undefined;
  readonly upstreamStatus: number | undefined;
  readonly robotsReason: RobotsBlockReason | undefined;

  constructor(
    code: FetchErrorCode,
    message: string,
    httpStatus = 400,
    retryAfterSeconds?: number,
    upstreamStatus?: number,
    robotsReason?: RobotsBlockReason,
  ) {
    super(message);
    this.name = 'FetchServiceError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterSeconds = retryAfterSeconds;
    this.upstreamStatus = upstreamStatus;
    this.robotsReason = robotsReason;
  }
}

export function sha256Prefixed(input: string | Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(input).digest('hex')}`;
}

export function isBotChallengeResponse(
  status: number,
  headers: Record<string, string>,
  bodyText: string,
): boolean {
  // Guardrail 8: No auto-retry on 403, 429, or bot challenges -> return blocked_by_site and stop.
  if (status === 403 || status === 429) {
    return true;
  }
  if (headers['cf-mitigated']?.toLowerCase().includes('challenge')) {
    return true;
  }
  if (status === 503 && bodyText.length < 32_768) {
    const lower = bodyText.toLowerCase();
    if (
      lower.includes('just a moment') ||
      lower.includes('cf-browser-verification') ||
      lower.includes('enable javascript and cookies to continue')
    ) {
      return true;
    }
  }
  return false;
}

export function extractContent(
  rawBody: string,
  contentType: string,
  includeSet: Set<IncludeField>,
  /** Extracted-text cap in bytes (FETCH_MAX_TEXT_BYTES). */
  maxTextBytes: number = CONFIG_DEFAULTS.maxTextBytes,
): {
  title: string | null;
  text: string;
  truncated: boolean;
  html: string | null;
  links?: Array<{ href: string; text: string }>;
  meta?: Record<string, string>;
} {
  const isHtml =
    contentType.includes('text/html') || contentType.includes('application/xhtml+xml');

  let title: string | null = null;
  let extractedText = rawBody;
  let links: Array<{ href: string; text: string }> | undefined;
  let meta: Record<string, string> | undefined;

  if (isHtml) {
    const $ = cheerio.load(rawBody);
    const rawTitle = $('title').first().text().trim();
    title = rawTitle.length > 0 ? rawTitle : null;

    if (includeSet.has('links')) {
      links = [];
      $('a[href]').each((_, el) => {
        const href = $(el).attr('href')?.trim();
        if (href) {
          links!.push({
            href,
            text: $(el).text().replace(/\s+/g, ' ').trim(),
          });
        }
      });
    }

    if (includeSet.has('meta')) {
      meta = {};
      $('meta').each((_, el) => {
        const key = $(el).attr('name')?.trim() || $(el).attr('property')?.trim();
        const content = $(el).attr('content');
        if (key && content !== undefined) {
          meta![key] = content;
        }
      });
    }

    $('script, style, noscript').remove();
    $('br, hr').replaceWith('\n');
    $(
      'h1, h2, h3, h4, h5, h6, p, div, li, tr, section, article, header, footer, nav, blockquote, pre, aside, main, dt, dd, figcaption',
    ).each((_, el) => {
      $(el).before('\n').after('\n');
    });
    $('td, th').each((_, el) => {
      $(el).after(' ');
    });
    extractedText = $('body').text() || $.root().text();
    extractedText = extractedText
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }

  let truncated = false;
  const textBuffer = Buffer.from(extractedText, 'utf8');
  if (textBuffer.length > maxTextBytes) {
    extractedText = textBuffer.subarray(0, maxTextBytes).toString('utf8');
    truncated = true;
  }

  return {
    title,
    text: extractedText,
    truncated,
    html: includeSet.has('html') ? rawBody : null,
    ...(links !== undefined ? { links } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

/**
 * Heuristic check for auto mode: returns true if an HTML response has scripts
 * and almost no visible static text (typical SPA / client-rendered JS shell).
 */
export function isEmptyJsShell(
  rawHtml: string,
  extractedText: string,
  thresholds: { minTextChars: number; markerTextChars: number } = {
    minTextChars: CONFIG_DEFAULTS.autoShellMinTextChars,
    markerTextChars: CONFIG_DEFAULTS.autoShellMarkerTextChars,
  },
): boolean {
  const lower = rawHtml.toLowerCase();
  if (!lower.includes('<script')) {
    return false;
  }
  const cleanLen = extractedText.trim().length;
  if (cleanLen === 0) {
    return true;
  }
  if (cleanLen < thresholds.minTextChars) {
    return (
      lower.includes('id="root"') ||
      lower.includes("id='root'") ||
      lower.includes('id="app"') ||
      lower.includes("id='app'") ||
      lower.includes('id="__next"') ||
      lower.includes('id="__nuxt"') ||
      lower.includes('<noscript') ||
      cleanLen < thresholds.markerTextChars
    );
  }
  return false;
}
