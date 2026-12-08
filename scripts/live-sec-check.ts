import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, loadMigrationConfig } from '../src/config.js';
import { collectorOptionsFromConfig } from '../src/p32/collector.js';
import { storeParsedFormD } from '../src/p32/dedupe.js';
import {
  buildDailyIndexUrl,
  createPgSecRateGate,
  EdgarClient,
  edgarClientOptionsFromConfig,
  parseDailyFormIndexStrict,
  type DailyIndexEntry,
} from '../src/p32/edgar-client.js';
import { parseFormDXml, type ParsedFormD } from '../src/p32/parser.js';
import {
  createPool,
  ensureRuntimeRolesAndSchemas,
  grantRuntimeSchemaPrivileges,
  runMigrations,
} from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

export const HARD_MAX_LIVE_SEC_REQUESTS = 8;

interface RequestRecord {
  index: number;
  url: string;
  status: number;
  bytes: number;
  durationMs: number;
}

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === 'postgres' && !fs.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

function withDatabaseName(rawUrl: string, dbName: string): string {
  const parsed = new URL(rawUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function getMostRecentUsBusinessDay(now: Date = new Date()): string {
  // Derive today's calendar date in America/New_York, then step back to the most recent
  // completed weekday (Mon-Fri), because SEC daily indexes publish after US market close.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const y = Number(parts.find((p) => p.type === 'year')!.value);
  const m = Number(parts.find((p) => p.type === 'month')!.value);
  const d = Number(parts.find((p) => p.type === 'day')!.value);

  const cursor = new Date(Date.UTC(y, m - 1, d));
  cursor.setUTCDate(cursor.getUTCDate() - 1);
  while (cursor.getUTCDay() === 0 || cursor.getUTCDay() === 6) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return cursor.toISOString().slice(0, 10);
}

function countAllIndexLinesByFormType(rawIndex: string): {
  delimiterStyle: 'pipe' | 'fixed_width' | 'mixed';
  totalDataRows: number;
  byFormType: Record<string, number>;
  unparsedLines: number;
} {
  const lines = rawIndex.split(/\r?\n/);
  let inRows = false;
  let sawPipe = false;
  let sawFixed = false;
  let totalDataRows = 0;
  let unparsedLines = 0;
  const counts = new Map<string, number>();

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!inRows) {
      if (/^-{5,}/.test(line.trim())) {
        inRows = true;
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    let formType: string | null = null;
    if (trimmed.includes('|')) {
      const parts = trimmed.split('|').map((s) => s.trim());
      if (parts.length >= 5 && parts[0]) {
        formType = parts[0];
        sawPipe = true;
      }
    } else {
      const colMatch =
        /^(\S+)\s+(.+?)\s+(\d{1,10})\s+(\d{4}-\d{2}-\d{2}|\d{8})\s+(edgar\/data\/\S+)$/i.exec(
          trimmed,
        );
      if (colMatch?.[1]) {
        formType = colMatch[1];
        sawFixed = true;
      }
    }

    if (!formType) {
      unparsedLines += 1;
      continue;
    }

    totalDataRows += 1;
    counts.set(formType, (counts.get(formType) ?? 0) + 1);
  }

  const delimiterStyle =
    sawPipe && sawFixed ? 'mixed' : sawPipe ? 'pipe' : 'fixed_width';
  const sortedEntries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  return {
    delimiterStyle,
    totalDataRows,
    byFormType: Object.fromEntries(sortedEntries),
    unparsedLines,
  };
}

function selectXmlFromIndexJson(rawJson: string): string | null {
  const json = JSON.parse(rawJson) as {
    directory?: { item?: Array<{ name?: unknown }> };
  };
  const items = json.directory?.item;
  if (!Array.isArray(items)) return null;
  const xmlNames = items
    .map((it) => (it && typeof it.name === 'string' ? it.name : null))
    .filter((name): name is string => Boolean(name && /\.xml$/i.test(name)));
  if (xmlNames.length === 0) return null;
  const exactPrimary = xmlNames.find((n) => n.toLowerCase() === 'primary_doc.xml');
  if (exactPrimary) return exactPrimary;
  const nonSummary = xmlNames.find((n) => {
    const lower = n.toLowerCase();
    return lower !== 'filingsummary.xml' && !lower.startsWith('xsl');
  });
  return nonSummary ?? xmlNames[0]!;
}

function describeWebsiteFormat(raw: unknown): string {
  if (raw === undefined) return 'undefined';
  if (raw === null) return 'null';
  if (typeof raw !== 'string') return `non-string(${typeof raw})`;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'empty_string';
  if (/^https:\/\//i.test(trimmed)) return 'non_empty_https_url';
  if (/^http:\/\//i.test(trimmed)) return 'non_empty_http_url';
  if (trimmed.includes('.')) return 'non_empty_bare_domain_or_host';
  return 'non_empty_other_string';
}

function summarizeParsedXmlWithoutPii(
  entry: DailyIndexEntry,
  parsed: ParsedFormD,
  fetchedUrl: string,
  usedFallbackIndexJson: boolean,
): Record<string, unknown> {
  const populatedFields: string[] = [];
  if (parsed.formType) populatedFields.push('formType');
  if (parsed.cik) populatedFields.push('cik');
  if (parsed.companyName) populatedFields.push('companyName');
  if (parsed.entityType) populatedFields.push('entityType');
  if (parsed.jurisdictionInc) populatedFields.push('jurisdictionInc');
  if (parsed.yearInc !== null) populatedFields.push('yearInc');
  if (parsed.hqCity) populatedFields.push('hqCity');
  if (parsed.hqStateOrCountry) populatedFields.push('hqStateOrCountry');
  if (parsed.industryGroup) populatedFields.push('industryGroup');
  if (parsed.revenueRange) populatedFields.push('revenueRange');
  if (parsed.exemptions.length > 0) populatedFields.push('exemptions');
  if (parsed.dateFirstSale) populatedFields.push('dateFirstSale');
  if (parsed.offeringAmount !== null || parsed.offeringIndefinite) populatedFields.push('offeringAmount');
  if (parsed.amountSold !== null) populatedFields.push('amountSold');
  if (parsed.investorCount !== null) populatedFields.push('investorCount');
  if (parsed.previousAccessionNo) populatedFields.push('previousAccessionNo');
  if (parsed.relatedPersons.length > 0) populatedFields.push('relatedPersons(countOnly)');

  return {
    accessionNo: entry.accessionNo,
    indexFormType: entry.formType,
    cik: parsed.cik,
    companyName: parsed.companyName,
    normalizedName: parsed.normalizedName,
    fetchedUrl,
    usedFallbackIndexJson,
    populatedFields,
    parsedValuesNonPii: {
      formType: parsed.formType,
      entityType: parsed.entityType,
      jurisdictionInc: parsed.jurisdictionInc,
      yearInc: parsed.yearInc,
      hqCity: parsed.hqCity,
      hqStateOrCountry: parsed.hqStateOrCountry,
      industryGroup: parsed.industryGroup,
      isFund: parsed.isFund,
      looksLikeVehicle: parsed.looksLikeVehicle,
      revenueRange: parsed.revenueRange,
      exemptions: parsed.exemptions,
      dateFirstSale: parsed.dateFirstSale,
      offeringAmount: parsed.offeringAmount,
      offeringIndefinite: parsed.offeringIndefinite,
      amountSold: parsed.amountSold,
      investorCount: parsed.investorCount,
      isAmendment: parsed.isAmendment,
      previousAccessionNo: parsed.previousAccessionNo,
      relatedPersonCount: parsed.relatedPersons.length,
    },
    unknownElements: parsed.unknownElements,
    matchesSyntheticAssumptions:
      parsed.unknownElements.length === 0 &&
      (entry.formType !== 'D/A' || parsed.previousAccessionNo !== null),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      day: { type: 'string' },
    },
  });

  const config = loadConfig();
  const migConfig = loadMigrationConfig();

  if (!config.secUserAgent) {
    throw new Error('SEC_USER_AGENT is required in .env to run scripts/live-sec-check.ts');
  }
  if (config.secUserAgent.toLowerCase().includes('example.com')) {
    throw new Error(
      'Refusing to contact SEC EDGAR: SEC_USER_AGENT still contains placeholder example.com',
    );
  }
  if (!config.signalsDatabaseUrl || !config.signalsRoDatabaseUrl) {
    throw new Error(
      'SIGNALS_DATABASE_URL and SIGNALS_RO_DATABASE_URL are required to run live-sec-check.ts',
    );
  }

  const targetDay = values.day?.trim() || getMostRecentUsBusinessDay();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDay)) {
    throw new Error(`--day must be YYYY-MM-DD (got "${targetDay}")`);
  }

  const adminBaseUrl = replaceDbHostForHostRunner(migConfig.migrationDatabaseUrl);
  const dbName = `fetch_test_${crypto.randomBytes(4).toString('hex')}`;
  const adminPool = createPool(adminBaseUrl);

  console.log(`[live-sec-check] Creating throwaway database ${dbName}`);
  await adminPool.query(`CREATE DATABASE "${dbName}"`);

  const migUrl = withDatabaseName(adminBaseUrl, dbName);
  const signalsUrl = withDatabaseName(
    replaceDbHostForHostRunner(config.signalsDatabaseUrl),
    dbName,
  );
  const migPool = createPool(migUrl);
  let signalsPool: ReturnType<typeof createPool> | null = null;
  let edgarClient: EdgarClient | null = null;

  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const candidateRoot = path.resolve(__dirname, '../migrations');
    const candidateDist = path.resolve(__dirname, '../../migrations');
    const migrationsDir = fs.existsSync(candidateRoot) ? candidateRoot : candidateDist;

    const fetchUser = new URL(replaceDbHostForHostRunner(config.databaseUrl)).username || 'fetch_app';
    const signalsUser = new URL(signalsUrl).username || 'signals_app';
    const signalsRoUser =
      new URL(replaceDbHostForHostRunner(config.signalsRoDatabaseUrl)).username || 'signals_ro';

    await ensureRuntimeRolesAndSchemas(migPool, {
      fetchDbUser: fetchUser,
      fetchDbPassword: null,
      signalsDbUser: signalsUser,
      signalsDbPassword: null,
      signalsRoDbUser: signalsRoUser,
      signalsRoDbPassword: null,
      postgresDb: dbName,
    });
    await runMigrations(migPool, migrationsDir);
    await grantRuntimeSchemaPrivileges(migPool, {
      fetchDbUser: fetchUser,
      signalsDbUser: signalsUser,
      signalsRoDbUser: signalsRoUser,
    });

    signalsPool = createPool(signalsUrl);
    const rateGate = createPgSecRateGate(signalsPool);
    edgarClient = new EdgarClient({
      secUserAgent: config.secUserAgent,
      ...edgarClientOptionsFromConfig(config),
      maxRetries: 0,
      rateGate,
    });

    let totalRequests = 0;
    let fallbackIndexJsonUsed = 0;
    const requestLogs: RequestRecord[] = [];

    const budgetedGet = async (
      url: string,
      opts?: { allowNotFound?: boolean },
    ): Promise<{ status: number; finalUrl: string; body: string }> => {
      if (totalRequests >= HARD_MAX_LIVE_SEC_REQUESTS) {
        throw new Error(
          `Aborted: reached hard cap of ${HARD_MAX_LIVE_SEC_REQUESTS} SEC requests before calling ${url}`,
        );
      }
      totalRequests += 1;
      const reqIndex = totalRequests;
      const startMs = performance.now();
      const res = await edgarClient!.getText(url, opts);
      const durationMs = Math.round(performance.now() - startMs);
      const bytes = Buffer.byteLength(res.body, 'utf8');
      requestLogs.push({
        index: reqIndex,
        url: res.finalUrl,
        status: res.status,
        bytes,
        durationMs,
      });
      return res;
    };

    // 1. Fetch 1 daily form index for the most recent business day
    const indexUrl = buildDailyIndexUrl(targetDay);
    const indexRes = await budgetedGet(indexUrl, { allowNotFound: true });
    if (indexRes.status !== 200) {
      console.log(
        JSON.stringify(
          {
            targetDay,
            indexStatus: indexRes.status,
            requests: requestLogs,
            totalRequests,
          },
          null,
          2,
        ),
      );
      throw new Error(`Daily index ${indexUrl} returned HTTP ${indexRes.status}`);
    }

    const indexLines = indexRes.body.split(/\r?\n/);
    const sepIdx = indexLines.findIndex((l) => /^-{5,}/.test(l.trim()));
    const headerLines = sepIdx >= 0 ? indexLines.slice(0, sepIdx + 1) : indexLines.slice(0, 12);
    const indexStats = countAllIndexLinesByFormType(indexRes.body);
    let strictParsed: ReturnType<typeof parseDailyFormIndexStrict>;
    let strictParseError: string | null = null;
    try {
      strictParsed = parseDailyFormIndexStrict(indexRes.body);
    } catch (err) {
      strictParseError = sanitizeErrorMessage(err);
      // Capture header/count diagnostics before failing on unexpected index format
      console.log(
        JSON.stringify(
          {
            targetDay,
            requests: requestLogs,
            headerLines,
            indexStats,
            strictParseError,
          },
          null,
          2,
        ),
      );
      throw err;
    }

    const formDEntries = strictParsed.entries.filter((e) => e.formType === 'D');
    const formDAEntries = strictParsed.entries.filter((e) => e.formType === 'D/A');

    const selectedEntries: DailyIndexEntry[] = [
      ...formDEntries.slice(0, 2),
      ...formDAEntries.slice(0, 1),
    ];

    // 2. Fetch primary_doc.xml for 2 Form D and 1 Form D/A (+ at most 3 -index.json fallbacks)
    const xmlReports: Array<Record<string, unknown>> = [];
    for (const entry of selectedEntries) {
      const primaryRes = await budgetedGet(entry.primaryXmlUrl, { allowNotFound: true });
      let rawXml: string | null = null;
      let usedFallback = false;
      let resolvedXmlUrl = primaryRes.finalUrl;

      if (primaryRes.status === 200) {
        rawXml = primaryRes.body;
      } else if (primaryRes.status === 404 && fallbackIndexJsonUsed < 3) {
        fallbackIndexJsonUsed += 1;
        const idxJsonRes = await budgetedGet(entry.indexJsonUrl, { allowNotFound: false });
        const fallbackFile = selectXmlFromIndexJson(idxJsonRes.body);
        if (fallbackFile && totalRequests < HARD_MAX_LIVE_SEC_REQUESTS) {
          const fallbackUrl = new URL(fallbackFile, entry.indexJsonUrl).toString();
          const altRes = await budgetedGet(fallbackUrl, { allowNotFound: false });
          rawXml = altRes.body;
          usedFallback = true;
          resolvedXmlUrl = altRes.finalUrl;
        }
      }

      if (!rawXml) {
        xmlReports.push({
          accessionNo: entry.accessionNo,
          indexFormType: entry.formType,
          error: `Could not retrieve XML within hard cap (primary status ${primaryRes.status})`,
        });
        continue;
      }

      const collectorOptions = collectorOptionsFromConfig(config);
      const parsed = parseFormDXml(rawXml, {
        ...(collectorOptions.formDMaxBytes !== undefined ? { maxBytes: collectorOptions.formDMaxBytes } : {}),
        ...(collectorOptions.vehicleRules ? { vehicleRules: collectorOptions.vehicleRules } : {}),
      });
      await storeParsedFormD(signalsPool, {
        accessionNo: entry.accessionNo,
        filedDate: entry.dateFiled,
        rawXml,
        sourceUrl: resolvedXmlUrl,
        parsed,
      });

      xmlReports.push(summarizeParsedXmlWithoutPii(entry, parsed, resolvedXmlUrl, usedFallback));
    }

    // 3. Fetch 1 data.sec.gov submissions JSON for one CIK from the daily index
    const subEntry = selectedEntries[0] ?? strictParsed.entries[0];
    let submissionsSummary: Record<string, unknown> | null = null;
    if (subEntry) {
      const cik10 = subEntry.cik.replace(/\D/g, '').padStart(10, '0');
      const subUrl = `https://data.sec.gov/submissions/CIK${cik10}.json`;
      const subRes = await budgetedGet(subUrl, { allowNotFound: true });
      if (subRes.status === 200) {
        const subJson = JSON.parse(subRes.body) as Record<string, unknown>;
        submissionsSummary = {
          cik: cik10,
          status: subRes.status,
          hasWebsiteField: Object.prototype.hasOwnProperty.call(subJson, 'website'),
          websiteFormat: describeWebsiteFormat(subJson['website']),
          hasInvestorWebsiteField: Object.prototype.hasOwnProperty.call(
            subJson,
            'investorWebsite',
          ),
          investorWebsiteFormat: describeWebsiteFormat(subJson['investorWebsite']),
          topLevelKeys: Object.keys(subJson),
        };
      } else {
        submissionsSummary = {
          cik: cik10,
          status: subRes.status,
        };
      }
    }

    const dbCountRes = await signalsPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM "signals".funding_events`,
    );

    const output = {
      targetDay,
      hardMaxRequests: HARD_MAX_LIVE_SEC_REQUESTS,
      totalRequestsExecuted: totalRequests,
      fallbackIndexJsonUsed,
      requests: requestLogs,
      indexSummary: {
        headerLines,
        delimiterStyle: indexStats.delimiterStyle,
        totalDataRows: indexStats.totalDataRows,
        unparsedLines: indexStats.unparsedLines,
        formDCount: formDEntries.length,
        formDACount: formDAEntries.length,
        formTypesCounted: Object.keys(indexStats.byFormType).length,
        byFormType: indexStats.byFormType,
      },
      throwawayDbRowsStored: Number.parseInt(dbCountRes.rows[0]?.cnt ?? '0', 10),
      xmlReports,
      submissionsSummary,
    };

    console.log(JSON.stringify(output, null, 2));
  } finally {
    if (edgarClient) {
      await edgarClient.close().catch(() => undefined);
    }
    if (signalsPool) {
      await signalsPool.end().catch(() => undefined);
    }
    await migPool.end().catch(() => undefined);
    await adminPool
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      )
      .catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
    console.log(`[live-sec-check] Dropped throwaway database ${dbName}`);
  }
}

main().catch((err) => {
  console.error('live-sec-check failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
