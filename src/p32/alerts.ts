import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { CONFIG_DEFAULTS, validateSlackWebhookUrl } from '../config.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';

/** Alias of the config default (SLACK_ALERT_TIMEOUT_MS; single source: src/config.ts). */
export const SLACK_ALERT_TIMEOUT_MS = CONFIG_DEFAULTS.slackAlertTimeoutMs;

export type CollectorAlertType = 'run_failed' | 'run_aborted' | 'stale_collector';

export interface CollectorAlertPayload {
  environment: string;
  alertType: CollectorAlertType;
  runType: 'daily' | 'weekly_reconcile';
  status: string;
  counts: Record<string, number>;
  timestampUtc: string;
}

export interface SlackAlertTestHooks {
  /** Code-injected dispatcher for hitting a local mock endpoint in offline tests/demos. */
  dispatcher?: Dispatcher;
}

/**
 * Builds an internal ops alert payload containing strictly operational metadata:
 * environment, status, counts, run type, and UTC timestamp.
 * Never includes company names, related-person names, URLs, or stack traces.
 */
export function buildCollectorAlertPayload(payload: CollectorAlertPayload): {
  text: string;
  details: CollectorAlertPayload;
} {
  const countsSummary = Object.entries(payload.counts)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');

  const text = `[${payload.environment}] P32 ${payload.runType} ${payload.alertType}: status=${payload.status}, counts={${countsSummary}}, time=${payload.timestampUtc}`;
  return { text, details: payload };
}

/**
 * Sends an optional internal ops alert to a validated https://hooks.slack.com webhook
 * with a strict timeout (default 5 s, SLACK_ALERT_TIMEOUT_MS). Failures log a sanitized warning and never fail the run.
 */
export async function sendSlackAlert(params: {
  webhookUrl: string | null | undefined;
  payload: CollectorAlertPayload;
  logWarning?: ((msg: string) => void) | undefined;
  testHooks?: SlackAlertTestHooks | undefined;
  timeoutMs?: number | undefined;
}): Promise<boolean> {
  let validUrl: string | null;
  try {
    validUrl = validateSlackWebhookUrl(params.webhookUrl);
  } catch (err) {
    params.logWarning?.(`Slack alert skipped: ${sanitizeErrorMessage(err)}`);
    return false;
  }
  if (!validUrl) {
    return false;
  }

  const message = buildCollectorAlertPayload(params.payload);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    params.timeoutMs ?? CONFIG_DEFAULTS.slackAlertTimeoutMs,
  );

  try {
    const res = await undiciFetch(validUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: message.text,
      }),
      ...(params.testHooks?.dispatcher ? { dispatcher: params.testHooks.dispatcher } : {}),
    });
    await res.body?.cancel();
    if (!res.ok) {
      params.logWarning?.(`Slack alert delivery returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    params.logWarning?.(`Slack alert delivery failed: ${sanitizeErrorMessage(err)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
