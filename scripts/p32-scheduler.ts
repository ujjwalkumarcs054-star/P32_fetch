import { loadConfig } from '../src/config.js';
import { collectorOptionsFromConfig } from '../src/p32/collector.js';
import {
  createPgSecRateGate,
  EdgarClient,
  edgarClientOptionsFromConfig,
} from '../src/p32/edgar-client.js';
import { schedulerLimitsFromConfig, startSchedulerLoop } from '../src/p32/scheduler.js';
import { createPool, poolLimitsFromConfig, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.p32SchedulerEnabled) {
    console.log('P32 scheduler disabled (P32_SCHEDULER_ENABLED=false); exiting.');
    return;
  }

  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL is required when P32_SCHEDULER_ENABLED=true');
  }
  if (!config.secUserAgent || config.secUserAgent.toLowerCase().includes('example.com')) {
    throw new Error(
      'SEC_USER_AGENT with a real contact email (not example.com) is required when P32_SCHEDULER_ENABLED=true',
    );
  }

  const fetchPool = createPool(config.databaseUrl, poolLimitsFromConfig(config));
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  if (config.slackAlertWebhookUrl) {
    console.log('Slack internal ops alerts enabled (https://hooks.slack.com/[REDACTED_WEBHOOK]).');
  } else {
    console.log('Slack alerts disabled (SLACK_ALERT_WEBHOOK_URL unset).');
  }

  const signalsPool = createPool(config.signalsDatabaseUrl, poolLimitsFromConfig(config));
  const rateGate = createPgSecRateGate(signalsPool);
  const client = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate,
    ...edgarClientOptionsFromConfig(config),
  });

  const handle = await startSchedulerLoop({
    pool: signalsPool,
    client,
    dailyHourUtc: config.p32SchedulerDailyHourUtc,
    weeklyHourUtc: config.p32SchedulerWeeklyHourUtc,
    environment: config.p32Environment ?? 'dev',
    slackWebhookUrl: config.slackAlertWebhookUrl ?? null,
    limits: schedulerLimitsFromConfig(config),
    collectorOptions: collectorOptionsFromConfig(config),
    slackTimeoutMs: config.slackAlertTimeoutMs,
    logInfo: (msg) => console.log(msg),
    logWarning: (msg) => console.warn(msg),
  });

  const shutdown = async () => {
    await handle.stop();
    await client.close();
    await signalsPool.end();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('P32 scheduler failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
