import crypto from 'node:crypto';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { CONFIG_DEFAULTS } from '../config.js';
import {
  extractContent,
  FetchServiceError,
  isBotChallengeResponse,
  sha256Prefixed,
  type IncludeField,
} from './extract.js';
import { filterNoise } from './noise.js';
import {
  startFilteringProxy,
  type BlockedProxyEvent,
  type FilteringProxy,
  type FilteringProxyOptions,
  type FilteringProxyTestHooks,
} from './proxy.js';
import type { DomainRateLimiter } from './rate-limit.js';
import type { RobotsChecker } from './robots.js';
import { SsrfError, systemDnsLookup, vetUrl, type DnsLookupFn } from './ssrf.js';

export type WaitUntilOption = 'domcontentloaded' | 'load' | 'networkidle';
export type ScreenshotOption = 'none' | 'viewport' | 'full';

export interface RenderRequest {
  url: string;
  waitUntil?: WaitUntilOption;
  waitSelector?: string;
  include?: IncludeField[];
  screenshot?: ScreenshotOption;
  maxBytes?: number;
  timeoutMs?: number;
  userAgent: string;
  robotsChecker?: RobotsChecker;
  rateLimiter?: DomainRateLimiter;
}

export interface RenderResult {
  id: string;
  requested_url: string;
  final_url: string;
  redirects: string[];
  status: number;
  mode_used: 'render';
  content_type: string;
  headers: Record<string, string>;
  bytes: number;
  truncated: boolean;
  fetched_at: string;
  timing_ms: {
    dns: number;
    total: number;
  };
  title: string | null;
  text: string;
  html: string | null;
  links?: Array<{ href: string; text: string }>;
  meta?: Record<string, string>;
  content_hash: string;
  text_hash: string;
  screenshotBuffer?: {
    buffer: Buffer;
    width: number;
    height: number;
  };
}

export interface BrowserPoolTestHooks extends FilteringProxyTestHooks {
  ignoreHttpsErrorsForTest?: boolean;
}

/** Every limit defaults to the value in src/config.ts; production passes the loaded config explicitly. */
export interface BrowserPoolOptions {
  maxConcurrent?: number;
  maxQueue?: number;
  defaultRenderTimeoutMs?: number;
  maxRenderTimeoutMs?: number;
  recyclePages?: number;
  recycleMs?: number;
  /** Fallback wire-byte cap when a render request carries no maxBytes (FETCH_DEFAULT_MAX_BYTES). */
  defaultMaxBytes?: number;
  /** Extracted-text cap in bytes (FETCH_MAX_TEXT_BYTES). */
  maxTextBytes?: number;
  /** Retry-After seconds returned when the pool is busy (BROWSER_BUSY_RETRY_AFTER_SECONDS). */
  busyRetryAfterSeconds?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  screenshotMaxHeightPx?: number;
  screenshotWebpQuality?: number;
  /** Idle timeout for the local filtering proxy (PROXY_IDLE_TIMEOUT_MS). */
  proxyIdleTimeoutMs?: number;
  robotsChecker?: RobotsChecker;
  testHooks?: BrowserPoolTestHooks;
}

export interface BrowserPoolStats {
  activeCount: number;
  queueLength: number;
  pagesRendered: number;
  recycleCount: number;
  proxyPort: number;
}

function mapProxyBlockToError(
  code: string | undefined,
  message: string,
  robotsReason?: import('./extract.js').RobotsBlockReason,
): FetchServiceError {
  if (code === 'bad_scheme') {
    return new FetchServiceError('bad_scheme', message, 400);
  }
  if (code === 'robots_disallowed') {
    return new FetchServiceError('robots_disallowed', message, 403, undefined, undefined, robotsReason);
  }
  return new FetchServiceError('blocked_address', message, 400);
}

export class BrowserPool {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly defaultRenderTimeoutMs: number;
  private readonly maxRenderTimeoutMs: number;
  private readonly recyclePages: number;
  private readonly recycleMs: number;
  private readonly defaultMaxBytes: number;
  private readonly maxTextBytes: number;
  private readonly busyRetryAfterSeconds: number;
  private readonly viewportWidth: number;
  private readonly viewportHeight: number;
  private readonly screenshotMaxHeightPx: number;
  private readonly screenshotWebpQuality: number;
  private readonly proxyIdleTimeoutMs: number;
  private readonly robotsChecker: RobotsChecker | undefined;
  private readonly testHooks: BrowserPoolTestHooks | undefined;
  private readonly dnsLookup: DnsLookupFn;

  private proxy: FilteringProxy | null = null;
  private browser: Browser | null = null;
  private browserLaunchPromise: Promise<Browser> | null = null;
  private browserLaunchedAt = 0;
  private pagesSinceLaunch = 0;
  private needsRecycle = false;
  private recycleCount = 0;
  private closed = false;

  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];
  private readonly recentBlockedEvents: BlockedProxyEvent[] = [];

  constructor(options: BrowserPoolOptions = {}) {
    const D = CONFIG_DEFAULTS;
    this.maxConcurrent = options.maxConcurrent ?? D.browserMaxConcurrent;
    this.maxQueue = options.maxQueue ?? D.browserMaxQueue;
    this.defaultRenderTimeoutMs = options.defaultRenderTimeoutMs ?? D.renderDefaultTimeoutMs;
    this.maxRenderTimeoutMs = options.maxRenderTimeoutMs ?? D.maxTimeoutMs;
    this.recyclePages = options.recyclePages ?? D.browserRecyclePages;
    this.recycleMs = options.recycleMs ?? D.browserRecycleMinutes * 60 * 1000;
    this.defaultMaxBytes = options.defaultMaxBytes ?? D.defaultMaxBytes;
    this.maxTextBytes = options.maxTextBytes ?? D.maxTextBytes;
    this.busyRetryAfterSeconds = options.busyRetryAfterSeconds ?? D.browserBusyRetryAfterSeconds;
    this.viewportWidth = options.viewportWidth ?? D.browserViewportWidth;
    this.viewportHeight = options.viewportHeight ?? D.browserViewportHeight;
    this.screenshotMaxHeightPx = options.screenshotMaxHeightPx ?? D.screenshotMaxHeightPx;
    this.screenshotWebpQuality = options.screenshotWebpQuality ?? D.screenshotWebpQuality;
    this.proxyIdleTimeoutMs = options.proxyIdleTimeoutMs ?? D.proxyIdleTimeoutMs;
    this.robotsChecker = options.robotsChecker;
    this.testHooks = options.testHooks;
    this.dnsLookup = options.testHooks?.dnsLookup ?? systemDnsLookup;
  }

  getLaunchArgs(proxyUrl: string): string[] {
    return [
      `--proxy-server=${proxyUrl}`,
      '--proxy-bypass-list=<-loopback>',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-first-run',
    ];
  }

  getStats(): BrowserPoolStats {
    return {
      activeCount: this.activeCount,
      queueLength: this.waitQueue.length,
      pagesRendered: this.pagesSinceLaunch,
      recycleCount: this.recycleCount,
      proxyPort: this.proxy?.port ?? 0,
    };
  }

  getRecentBlockedEvents(): BlockedProxyEvent[] {
    return [...this.recentBlockedEvents];
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new FetchServiceError('render_failed', 'BrowserPool is closed', 503);
    }
    if (!this.proxy) {
      const hooks: FilteringProxyOptions = {
        idleTimeoutMs: this.proxyIdleTimeoutMs,
        ...(this.robotsChecker ? { robotsChecker: this.robotsChecker } : {}),
        ...(this.testHooks?.dnsLookup ? { dnsLookup: this.testHooks.dnsLookup } : {}),
        ...(this.testHooks?.connectOverride
          ? { connectOverride: this.testHooks.connectOverride }
          : {}),
        onBlocked: (event) => {
          this.recentBlockedEvents.push(event);
          if (this.recentBlockedEvents.length > 200) {
            this.recentBlockedEvents.shift();
          }
          this.testHooks?.onBlocked?.(event);
        },
      };
      this.proxy = await startFilteringProxy(hooks);
    }
  }

  private async getOrLaunchBrowser(): Promise<Browser> {
    await this.ensureStarted();

    const shouldRecycle =
      this.needsRecycle ||
      this.pagesSinceLaunch >= this.recyclePages ||
      (this.browser !== null && Date.now() - this.browserLaunchedAt >= this.recycleMs);

    if (shouldRecycle && this.browser && this.activeCount === 0) {
      await this.recycleBrowser();
    }

    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }

    if (this.browserLaunchPromise) {
      return this.browserLaunchPromise;
    }

    const proxyUrl = this.proxy!.url;
    this.browserLaunchPromise = chromium
      .launch({
        headless: true,
        args: this.getLaunchArgs(proxyUrl),
      })
      .then((launched) => {
        this.browser = launched;
        this.browserLaunchedAt = Date.now();
        this.pagesSinceLaunch = 0;
        this.needsRecycle = false;
        launched.on('disconnected', () => {
          if (this.browser === launched) {
            this.browser = null;
          }
        });
        return launched;
      })
      .finally(() => {
        this.browserLaunchPromise = null;
      });

    return this.browserLaunchPromise;
  }

  private async recycleBrowser(): Promise<void> {
    const old = this.browser;
    this.browser = null;
    this.needsRecycle = false;
    this.pagesSinceLaunch = 0;
    if (old) {
      this.recycleCount += 1;
      await old.close().catch(() => {});
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return;
    }
    if (this.waitQueue.length >= this.maxQueue) {
      throw new FetchServiceError(
        'pool_busy',
        `Browser pool busy (${this.activeCount} active, ${this.waitQueue.length} queued)`,
        429,
        this.busyRetryAfterSeconds,
      );
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.activeCount += 1;
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    } else if (
      this.activeCount === 0 &&
      (this.needsRecycle ||
        this.pagesSinceLaunch >= this.recyclePages ||
        (this.browser !== null && Date.now() - this.browserLaunchedAt >= this.recycleMs))
    ) {
      void this.recycleBrowser();
    }
  }

  private async captureWebpScreenshot(
    context: BrowserContext,
    page: Page,
    mode: 'viewport' | 'full',
  ): Promise<{ buffer: Buffer; width: number; height: number }> {
    const cdp = await context.newCDPSession(page);
    try {
      const width = this.viewportWidth;
      let height = this.viewportHeight;
      if (mode === 'full') {
        const dims = await page.evaluate(() => ({
          scrollHeight: Math.max(
            document.documentElement?.scrollHeight ?? 0,
            document.body?.scrollHeight ?? 0,
          ),
        }));
        height = Math.min(
          Math.max(dims.scrollHeight, this.viewportHeight),
          this.screenshotMaxHeightPx,
        );
      }
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'webp',
        quality: this.screenshotWebpQuality,
        captureBeyondViewport: mode === 'full',
        clip: {
          x: 0,
          y: 0,
          width,
          height,
          scale: 1,
        },
      });
      return {
        buffer: Buffer.from(data, 'base64'),
        width,
        height,
      };
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  async render(request: RenderRequest): Promise<RenderResult> {
    const totalStart = performance.now();

    let initialVetted;
    try {
      initialVetted = await vetUrl(request.url, this.dnsLookup);
    } catch (err) {
      if (err instanceof SsrfError) {
        throw new FetchServiceError(err.code, err.message, 400);
      }
      throw err;
    }

    const activeRobotsChecker = request.robotsChecker ?? this.robotsChecker;
    await this.acquireSlot();
    const blockedBaseline = this.recentBlockedEvents.length;
    let context: BrowserContext | null = null;
    let page: Page | null = null;

    try {
      const browser = await this.getOrLaunchBrowser();
      this.pagesSinceLaunch += 1;

      const timeoutMs = Math.min(
        request.timeoutMs ?? this.defaultRenderTimeoutMs,
        this.maxRenderTimeoutMs,
      );
      const maxWireBytes = request.maxBytes ?? this.defaultMaxBytes;

      context = await browser.newContext({
        userAgent: request.userAgent,
        acceptDownloads: false,
        permissions: [],
        ignoreHTTPSErrors: Boolean(this.testHooks?.ignoreHttpsErrorsForTest),
        viewport: { width: this.viewportWidth, height: this.viewportHeight },
      });

      let robotsDisallowedErr: FetchServiceError | null = null;

      await context.route('**/*', async (route) => {
        const req = route.request();
        const reqUrl = req.url();
        const lower = reqUrl.toLowerCase();
        if (
          !lower.startsWith('http://') &&
          !lower.startsWith('https://') &&
          lower !== 'about:blank'
        ) {
          await route.abort('accessdenied');
          return;
        }

        if (
          activeRobotsChecker &&
          req.isNavigationRequest() &&
          lower !== 'about:blank' &&
          reqUrl !== request.url
        ) {
          try {
            await activeRobotsChecker.checkUrl(reqUrl);
          } catch (err) {
            if (err instanceof FetchServiceError && err.code === 'robots_disallowed') {
              if (req.frame() === page?.mainFrame()) {
                robotsDisallowedErr = err;
              }
              await route.abort('accessdenied');
              return;
            }
          }
        }

        await route.continue();
      });

      page = await context.newPage();
      page.setDefaultTimeout(timeoutMs);
      page.setDefaultNavigationTimeout(timeoutMs);

      const redirects: string[] = [];
      let totalObservedBytes = 0;
      let sizeExceeded = false;
      let mainFrameBlockedProxyBody: { error?: string; message?: string } | null = null;

      page.on('response', (res) => {
        const req = res.request();
        const status = res.status();
        const headers = res.headers();

        if (headers['retry-after'] && (status === 429 || status === 503)) {
          try {
            const host = new URL(res.url()).hostname;
            request.rateLimiter?.recordRetryAfter(host, headers['retry-after']);
          } catch {
            // ignore malformed url
          }
        }

        if (req.isNavigationRequest() && req.frame() === page?.mainFrame()) {
          if (status >= 300 && status < 400 && headers['location']) {
            try {
              redirects.push(new URL(headers['location'], res.url()).toString());
            } catch {
              redirects.push(headers['location']);
            }
          }
          if (status === 403 && headers['content-type']?.includes('application/json')) {
            void res
              .json()
              .then((json: unknown) => {
                if (json && typeof json === 'object') {
                  mainFrameBlockedProxyBody = json as { error?: string; message?: string };
                }
              })
              .catch(() => {});
          }
        }

        const contentLength = Number.parseInt(headers['content-length'] ?? '0', 10);
        if (Number.isFinite(contentLength) && contentLength > 0) {
          totalObservedBytes += contentLength;
          if (totalObservedBytes > maxWireBytes) {
            sizeExceeded = true;
          }
        }
      });

      let mainResponse;
      try {
        mainResponse = await page.goto(request.url, {
          waitUntil: request.waitUntil ?? 'load',
          timeout: timeoutMs,
        });
      } catch (err) {
        if (robotsDisallowedErr) {
          throw robotsDisallowedErr;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('timeout')) {
          this.needsRecycle = true;
          throw new FetchServiceError('timeout', `Render timed out after ${timeoutMs}ms`, 504);
        }

        const newBlocked = this.recentBlockedEvents.slice(blockedBaseline);
        const navBlock = newBlocked.find((ev) => ev.method === 'CONNECT' || ev.method === 'GET');
        if (navBlock) {
          throw mapProxyBlockToError(navBlock.code, navBlock.message, navBlock.robotsReason);
        }

        const lastRedirect = redirects[redirects.length - 1];
        if (lastRedirect) {
          try {
            await vetUrl(lastRedirect, this.dnsLookup);
          } catch (vetErr) {
            if (vetErr instanceof SsrfError) {
              throw new FetchServiceError(vetErr.code, vetErr.message, 400);
            }
          }
          if (activeRobotsChecker) {
            await activeRobotsChecker.checkUrl(lastRedirect);
          }
        }

        if (
          msg.includes('ERR_ACCESS_DENIED') ||
          msg.includes('ERR_INVALID_URL') ||
          msg.includes('ERR_UNSAFE_REDIRECT')
        ) {
          throw new FetchServiceError('bad_scheme', `Blocked browser navigation: ${msg}`, 400);
        }

        throw new FetchServiceError('render_failed', `Browser render failed: ${msg}`, 502);
      }

      if (robotsDisallowedErr) {
        throw robotsDisallowedErr;
      }

      if (mainFrameBlockedProxyBody) {
        const blockedInfo = mainFrameBlockedProxyBody as {
          error?: string;
          robots_reason?: import('./extract.js').RobotsBlockReason;
          message?: string;
        };
        throw mapProxyBlockToError(
          blockedInfo.error,
          blockedInfo.message ?? 'Blocked by filtering proxy',
          blockedInfo.robots_reason,
        );
      }

      const postGotoBlocked = this.recentBlockedEvents.slice(blockedBaseline);
      const finalNavUrl = page.url();
      const matchingNavBlock = postGotoBlocked.find((ev) => ev.url === finalNavUrl);
      if (matchingNavBlock) {
        throw mapProxyBlockToError(
          matchingNavBlock.code,
          matchingNavBlock.message,
          matchingNavBlock.robotsReason,
        );
      }

      // Re-check robots.txt on every redirect hop and final URL (including HTTPS 3xx redirects)
      if (activeRobotsChecker) {
        for (const hopUrl of redirects) {
          await activeRobotsChecker.checkUrl(hopUrl);
        }
        if (finalNavUrl && finalNavUrl !== 'about:blank' && finalNavUrl !== request.url) {
          await activeRobotsChecker.checkUrl(finalNavUrl);
        }
      }

      if (sizeExceeded) {
        throw new FetchServiceError(
          'too_large',
          `Rendered response exceeded wire limit of ${maxWireBytes} bytes`,
          413,
        );
      }

      if (request.waitSelector) {
        const elapsed = performance.now() - totalStart;
        const remaining = Math.max(500, timeoutMs - Math.round(elapsed));
        try {
          await page.waitForSelector(request.waitSelector, { timeout: remaining });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.toLowerCase().includes('timeout')) {
            this.needsRecycle = true;
            throw new FetchServiceError(
              'timeout',
              `Timed out waiting for selector "${request.waitSelector}"`,
              504,
            );
          }
          throw new FetchServiceError('render_failed', msg, 502);
        }
      }

      const status = mainResponse?.status() ?? 200;
      const responseHeaders = mainResponse?.headers() ?? {};
      const html = await page.content();
      const htmlBytes = Buffer.byteLength(html, 'utf8');

      if (Math.max(totalObservedBytes, htmlBytes) > maxWireBytes) {
        throw new FetchServiceError(
          'too_large',
          `Rendered HTML exceeded limit of ${maxWireBytes} bytes`,
          413,
        );
      }

      if (isBotChallengeResponse(status, responseHeaders, html)) {
        throw new FetchServiceError(
          'blocked_by_site',
          `Target returned status ${status} or bot challenge`,
          422,
        );
      }

      const includeSet = new Set<IncludeField>(request.include ?? ['text']);
      includeSet.add('text');

      const extracted = extractContent(html, 'text/html', includeSet, this.maxTextBytes);
      const { cleanText } = filterNoise(extracted.text);

      let screenshotBuffer: { buffer: Buffer; width: number; height: number } | undefined;
      if (request.screenshot === 'viewport' || request.screenshot === 'full') {
        screenshotBuffer = await this.captureWebpScreenshot(context, page, request.screenshot);
      }

      const totalMs = Math.round(performance.now() - totalStart);

      return {
        id: `ftc_${crypto.randomBytes(12).toString('hex')}`,
        requested_url: request.url,
        final_url: page.url(),
        redirects,
        status,
        mode_used: 'render',
        content_type: 'text/html',
        headers: responseHeaders,
        bytes: Math.max(totalObservedBytes, htmlBytes),
        truncated: extracted.truncated,
        fetched_at: new Date().toISOString(),
        timing_ms: {
          dns: initialVetted.dnsMs,
          total: totalMs,
        },
        title: extracted.title,
        text: extracted.text,
        html: extracted.html,
        ...(extracted.links !== undefined ? { links: extracted.links } : {}),
        ...(extracted.meta !== undefined ? { meta: extracted.meta } : {}),
        content_hash: sha256Prefixed(html),
        text_hash: sha256Prefixed(cleanText),
        ...(screenshotBuffer !== undefined ? { screenshotBuffer } : {}),
      };
    } finally {
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
      this.releaseSlot();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }
    const proxy = this.proxy;
    this.proxy = null;
    if (proxy) {
      await proxy.close().catch(() => {});
    }
  }
}
