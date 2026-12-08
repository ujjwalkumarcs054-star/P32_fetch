import type { AddressInfo } from 'node:net';
import { MockAgent } from 'undici';
import { describe, expect, it } from 'vitest';
import { type AppConfig, loadConfig, withDefaults } from '../src/config.js';
import {
  assertValidBotInfoUrlForDomainVerify,
  DEFAULT_MAX_FETCH_CALLS_PER_RUN,
  evaluatePageVerification,
  generateCompanyDomainCandidates,
  isParkedOrPlaceholderPage,
  normalizeDomainFromWebsite,
  verifyCompanyDomains,
} from '../src/p32/domain-verify.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { createThrowawayTestDb } from './helpers/throwaway-db.js';

describe('Phase 8: P32 Domain Verification (Offline Only, Static FETCH + Parked Guards)', { timeout: 90_000 }, () => {
  it('generates at most 4 candidates strictly from normalized company names (never related-person names)', () => {
    expect(generateCompanyDomainCandidates('acme robotics')).toEqual([
      'acmerobotics.com',
      'acmerobotics.ai',
      'acmerobotics.io',
      'acmerobotics.co',
    ]);
    expect(generateCompanyDomainCandidates('acme robotics')).toHaveLength(4);
    expect(generateCompanyDomainCandidates('')).toEqual([]);

    expect(normalizeDomainFromWebsite('https://www.acme.io/about')).toBe('www.acme.io');
    expect(normalizeDomainFromWebsite('http://127.0.0.1/admin')).toBeNull();
    expect(normalizeDomainFromWebsite('https://user:pass@example.com')).toBeNull();
  });

  it('detects parked domains, for-sale text, placeholders, and non-matching non-parked pages', () => {
    expect(
      isParkedOrPlaceholderPage({
        finalUrl: 'https://www.sedoparking.com/parked',
        title: 'Parked Page',
        text: 'This domain may be for sale',
      }).parked,
    ).toBe(true);

    expect(
      isParkedOrPlaceholderPage({
        finalUrl: 'https://acme.ai/',
        title: 'acme.ai - Buy this domain today',
        text: 'Inquire about this domain now on our marketplace.',
      }).parked,
    ).toBe(true);

    expect(
      isParkedOrPlaceholderPage({
        finalUrl: 'https://acme.ai/',
        title: 'Coming Soon',
        text: 'Website coming soon.',
      }).parked,
    ).toBe(true);

    expect(
      isParkedOrPlaceholderPage({
        finalUrl: 'https://acme.ai/',
        title: 'Ok',
        text: 'Hello',
      }).parked,
    ).toBe(true);

    const issuer = {
      company_name: 'Acme Robotics Inc.',
      normalized_name: 'acme robotics',
      hq_city: 'Austin',
      hq_state_or_country: 'TX',
    };

    // Case 1: Non-parked reachable 200 page with NO company name match -> confidence 'none'
    const noMatch = evaluatePageVerification({
      issuer,
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.com/',
        title: 'Completely Unrelated Gardening Supply',
        text: 'Buy seeds, shovels, and compost bins online with fast shipping nationwide.',
      },
    });
    expect(noMatch.confidence).toBe('none');

    // Case 2: Name match WITHOUT corroborating signal -> confidence 'guess'
    const guessMatch = evaluatePageVerification({
      issuer,
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.com/',
        title: 'Acme Robotics — Autonomous Systems',
        text: 'We build modular actuators and factory automation controllers.',
      },
    });
    expect(guessMatch.confidence).toBe('guess');
    expect(guessMatch.corroboratingSignals).toEqual([]);

    // Case 3a: Name match WITH HQ city corroboration -> confidence 'verified'
    const verifiedCity = evaluatePageVerification({
      issuer,
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.com/',
        title: 'Acme Robotics',
        text: 'Acme Robotics manufactures warehouse robots in Austin for logistics teams.',
      },
    });
    expect(verifiedCity.confidence).toBe('verified');
    expect(verifiedCity.corroboratingSignals).toContain('hq_city');

    // Case 3b: Name match WITH HQ state (case-sensitive 2-letter or full state name) -> 'verified'
    const verifiedState = evaluatePageVerification({
      issuer: { ...issuer, hq_city: null, hq_state_or_country: 'IN' },
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.ai/',
        title: 'Acme Robotics',
        text: 'Acme Robotics operates in engineering facilities across IN.',
      },
    });
    expect(verifiedState.confidence).toBe('verified');
    expect(verifiedState.corroboratingSignals).toContain('hq_state');

    // Lowercase "in" alone must NOT count as state IN corroboration!
    const lowercaseInNoCorrob = evaluatePageVerification({
      issuer: { ...issuer, hq_city: null, hq_state_or_country: 'IN' },
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.ai/',
        title: 'Acme Robotics',
        text: 'Acme Robotics is working in robotics engineering.',
      },
    });
    expect(lowercaseInNoCorrob.confidence).toBe('guess');

    // Case 3c: Name match WITH exact legal company_name -> 'verified'
    const verifiedLegal = evaluatePageVerification({
      issuer: { ...issuer, hq_city: null, hq_state_or_country: null },
      source: 'name_candidate',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acmerobotics.io/',
        title: 'Acme Robotics Inc',
        text: 'Copyright 2026 Acme Robotics Inc. All rights reserved.',
      },
    });
    expect(verifiedLegal.confidence).toBe('verified');
    expect(verifiedLegal.corroboratingSignals).toContain('legal_name');

    // Case 4: SEC submissions website reachable + not parked -> 'verified'
    const secVerified = evaluatePageVerification({
      issuer,
      source: 'sec_submissions',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://acme-official.com/',
        title: 'Official Product Portal',
        text: 'Enterprise automation software platform with global deployment.',
      },
    });
    expect(secVerified.confidence).toBe('verified');
    expect(secVerified.corroboratingSignals).toEqual(['sec_submissions']);
  });

  it('runs end-to-end through live offline POST /v1/fetch with dedicated p32 static token, obeys robots.txt, enforces the configured call cap & manual protection', async () => {
    // Unified domain-verify limits (library and CLI share the config values): 150 fetch calls per run (was 50 in the library).
    expect(DEFAULT_MAX_FETCH_CALLS_PER_RUN).toBe(150);
    const db = await createThrowawayTestDb();

    const secMockAgent = new MockAgent();
    secMockAgent.disableNetConnect();
    const secPool = secMockAgent.get('https://data.sec.gov');

    const fetchMockAgent = new MockAgent();
    fetchMockAgent.disableNetConnect();

    const p32FetchToken = generateRawToken();
    const tokenStore: TokenStore = {
      async listActiveTokens() {
        return [
          {
            caller_name: 'p32',
            token_hash: hashToken(p32FetchToken),
            requests_per_minute: 500,
            render_budget_per_day: 0, // zero render budget; must succeed purely via static mode
            allowed_modes: ['static'],
            max_bytes: 5 * 1024 * 1024,
            scopes: [],
          },
        ];
      },
    };

    const config: AppConfig = withDefaults({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: db.fetchUrl,
      signalsRoDatabaseUrl: db.signalsRoUrl,
      botInfoUrl: 'https://bot.namekart-test.invalid/bot',
      userAgent: 'NamekartFetch/1.0 (+https://bot.namekart-test.invalid/bot)',
      defaultTimeoutMs: 5000,
      renderDefaultTimeoutMs: 20000,
      maxTimeoutMs: 30000,
      defaultMaxBytes: 5 * 1024 * 1024,
      maxDecompressedBytes: 20 * 1024 * 1024,
      browserMaxConcurrent: 2,
      browserMaxQueue: 10,
      browserRecyclePages: 200,
      browserRecycleMinutes: 30,
      shotsDir: '/tmp/phase8-unused',
      shotsMaxBytes: 5 * 1024 * 1024 * 1024,
      domainMinIntervalMs: 1,
      robotsCacheTtlMs: 86_400_000,
      metricsToken: generateRawToken(),
    });

    const allowRobots = 'User-agent: *\nAllow: /\n';
    const disallowRobots = 'User-agent: *\nDisallow: /\n';

    const mockHost = (origin: string, html: string, robots = allowRobots) => {
      const p = fetchMockAgent.get(origin);
      p.intercept({ path: '/robots.txt', method: 'GET' }).reply(200, robots).persist();
      p.intercept({ path: '/', method: 'GET' })
        .reply(200, html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        .persist();
    };

    // 1. SEC submissions issuer (cik 0000100001)
    secPool
      .intercept({ path: '/submissions/CIK0000100001.json', method: 'GET' })
      .reply(200, JSON.stringify({ website: 'https://sub-verified.example' }));
    mockHost(
      'https://sub-verified.example',
      '<html><head><title>Portal</title></head><body><p>Authorized cloud infrastructure software.</p></body></html>',
    );

    // 2. Name + City match -> verified (cik 0000100002 -> acmerobotics.com)
    secPool.intercept({ path: '/submissions/CIK0000100002.json', method: 'GET' }).reply(200, JSON.stringify({}));
    mockHost(
      'https://acmerobotics.com',
      '<html><head><title>Acme Robotics</title></head><body><p>Acme Robotics in Austin, TX.</p></body></html>',
    );

    // 3. Name match WITHOUT corroboration -> guess (cik 0000100003 -> quietchip.ai)
    secPool.intercept({ path: '/submissions/CIK0000100003.json', method: 'GET' }).reply(200, JSON.stringify({}));
    mockHost(
      'https://quietchip.ai',
      '<html><head><title>QuietChip</title></head><body><p>QuietChip builds edge silicon modules.</p></body></html>',
    );

    // 4. Non-parked page with NO name match + parked .com -> none (domain stays NULL!)
    secPool.intercept({ path: '/submissions/CIK0000100004.json', method: 'GET' }).reply(200, JSON.stringify({}));
    mockHost(
      'https://deltaoptics.com',
      '<html><head><title>For Sale</title></head><body><p>This domain is for sale courtesy of marketplace.</p></body></html>',
    );
    mockHost(
      'https://deltaoptics.io',
      '<html><head><title>Bakery Blog</title></head><body><p>Sourdough bread recipes and oven baking tips.</p></body></html>',
    );

    // 5. Robots disallowed -> blocked by POST /v1/fetch -> none (domain stays NULL!)
    secPool.intercept({ path: '/submissions/CIK0000100005.json', method: 'GET' }).reply(200, JSON.stringify({}));
    mockHost(
      'https://secretlabs.com',
      '<html><head><title>Secret Labs Inc</title></head><body><p>Secret Labs Inc Austin TX</p></body></html>',
      disallowRobots,
    );

    // 6. Cap-skipped issuer (never fetched when maxFetchCallsPerRun=6 hit)
    secPool.intercept({ path: '/submissions/CIK0000100006.json', method: 'GET' }).reply(200, JSON.stringify({}));
    mockHost(
      'https://cappedco.com',
      '<html><head><title>Capped Co</title></head><body><p>Capped Co software</p></body></html>',
    );

    const app = await buildServer({
      config,
      pool: db.fetchPool,
      signalsRoPool: db.signalsRoPool,
      tokenStore,
      testHooks: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
        createDispatcher: () => fetchMockAgent,
      },
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const fetchBaseUrl = `http://127.0.0.1:${port}`;

    try {
      await db.signalsPool.query(
        `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
      );

      // Seed DB with in-scope tech companies, a manual override row, a fund row (excluded), and a related person whose name must NEVER be searched!
      const rows = [
        ['0000100001-26-000001', '2026-11-11', '0000100001', 'Sub Verified Inc.', 'sub verified', 'Austin', 'TX', 'Other Technology', false, null, 'none', null],
        ['0000100002-26-000001', '2026-11-10', '0000100002', 'Acme Robotics Inc.', 'acme robotics', 'Austin', 'TX', 'Other Technology', false, null, 'none', null],
        ['0000100003-26-000001', '2026-11-09', '0000100003', 'QuietChip Labs Inc.', 'quietchip', 'Austin', 'TX', 'Semiconductors', false, null, 'none', null],
        ['0000100004-26-000001', '2026-11-08', '0000100004', 'Delta Optics Corp.', 'delta optics', 'Austin', 'TX', 'Other Technology', false, null, 'none', null],
        ['0000100005-26-000001', '2026-11-07', '0000100005', 'Secret Labs Inc.', 'secret labs', 'Austin', 'TX', 'Other Technology', false, null, 'none', null],
        ['0000100006-26-000001', '2026-11-06', '0000100006', 'Capped Co Inc.', 'capped co', 'Austin', 'TX', 'Other Technology', false, null, 'none', null],
        // Must NEVER be overwritten: manual source
        ['0000100007-26-000001', '2026-11-05', '0000100007', 'Manual Co Inc.', 'manual co', 'Austin', 'TX', 'Other Technology', false, 'handpicked.example', 'verified', 'manual'],
        // Fund excluded from tech verification scope
        ['0000100008-26-000001', '2026-11-04', '0000100008', 'Venture Fund LP', 'venture fund', 'Austin', 'TX', 'Pooled Investment Fund', true, null, 'none', null],
      ] as const;

      for (const r of rows) {
        const ins = await db.signalsPool.query<{ id: number }>(
          `INSERT INTO "signals".funding_events
             (accession_no, form_type, filed_date, cik, company_name, normalized_name,
              hq_city, hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
              is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url,
              domain, domain_confidence, domain_source)
           VALUES ($1, 'D', $2::date, $3, $4, $5, $6, $7, $8, $9, false, false, $1, false, '<edgarSubmission/>', 'https://www.sec.gov/x.xml', $10, $11, $12)
           RETURNING id`,
          [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11]],
        );
        // Related person whose name must NEVER appear in DNS lookups!
        await db.signalsPool.query(
          `INSERT INTO "signals".funding_related_persons (event_id, name, roles) VALUES ($1, 'Zephaniah FounderName', ARRAY['Director'])`,
          [ins.rows[0]!.id],
        );
      }

      const dnsLookedUp: string[] = [];
      const resolvable = new Set([
        'acmerobotics.com',
        'quietchip.ai',
        'deltaoptics.com',
        'deltaoptics.io',
        'secretlabs.com',
        'cappedco.com',
      ]);

      const edgarClient = new EdgarClient({
        secUserAgent: 'NamekartPhase8Test/1.0 (ops@example.invalid)',
        rateGate: createPgSecRateGate(db.signalsPool),
        maxRps: 3,
        testHooks: { createDispatcher: () => secMockAgent },
      });

      const report = await verifyCompanyDomains({
        pool: db.signalsPool,
        edgarClient,
        fetchBaseUrl,
        fetchToken: p32FetchToken,
        botInfoUrl: config.botInfoUrl,
        maxFetchCallsPerRun: 6, // 1 + 1 + 1 + 2 + 1 = 6 calls; leaves 0000100006 skippedDueToFetchCap
        testHooks: {
          dnsLookup: async (hostname) => {
            dnsLookedUp.push(hostname);
            return resolvable.has(hostname);
          },
        },
      });

      // Proves related person's name was never turned into domain candidates
      expect(dnsLookedUp.some((h) => h.includes('zephaniah') || h.includes('foundername'))).toBe(false);

      expect(report.verifiedCount).toBe(2);
      expect(report.guessCount).toBe(1);
      expect(report.noneCount).toBe(2);
      expect(report.fetchCallsUsed).toBe(6);
      expect(report.secRequestsUsed).toBe(5);
      expect(report.robotsBlockedCount).toBe(1);
      expect(report.unreachableCount).toBe(0);
      expect(report.robotsByReason).toEqual({ disallow_wildcard: 1 });
      expect(report.parkedOrForSaleCount).toBe(1);
      expect(report.placeholderCount).toBe(0);
      expect(report.verifiedBySignal).toEqual({
        sec_submissions: 1,
        hq_city: 1,
        hq_state: 1,
      });
      expect(report.skippedDueToFetchCap).toEqual(['0000100006-26-000001']);

      // Verify exact DB state including NULL domain for 'none', untouched 'manual' row, and corroborating signals
      const dbState = await db.signalsPool.query<{
        accession_no: string;
        domain: string | null;
        domain_confidence: string;
        domain_source: string | null;
        domain_corroborating_signals: string[];
      }>(
        `SELECT accession_no, domain, domain_confidence, domain_source, domain_corroborating_signals
         FROM "signals".funding_events
         ORDER BY cik`,
      );
      const byAcc = new Map(dbState.rows.map((r) => [r.accession_no, r]));
      expect(byAcc.get('0000100001-26-000001')).toMatchObject({
        domain: 'sub-verified.example',
        domain_confidence: 'verified',
        domain_source: 'sec_submissions',
        domain_corroborating_signals: ['sec_submissions'],
      });
      expect(byAcc.get('0000100002-26-000001')).toMatchObject({
        domain: 'acmerobotics.com',
        domain_confidence: 'verified',
        domain_source: 'name_candidate',
        domain_corroborating_signals: ['hq_city', 'hq_state'],
      });
      expect(byAcc.get('0000100003-26-000001')).toMatchObject({
        domain: 'quietchip.ai',
        domain_confidence: 'guess',
        domain_source: 'name_candidate',
        domain_corroborating_signals: [],
      });
      expect(byAcc.get('0000100004-26-000001')).toMatchObject({
        domain: null,
        domain_confidence: 'none',
        domain_source: null,
      });
      expect(byAcc.get('0000100005-26-000001')).toMatchObject({
        domain: null,
        domain_confidence: 'none',
        domain_source: null,
      });
      expect(byAcc.get('0000100007-26-000001')).toMatchObject({
        domain: 'handpicked.example',
        domain_confidence: 'verified',
        domain_source: 'manual',
      });

      // Confirm fetches were logged under caller 'p32' via static mode only (0 renders)
      const fetchLogs = await db.fetchPool.query<{ caller_name: string; mode_used: string }>(
        `SELECT caller_name, mode_used FROM "fetch".fetch_logs WHERE caller_name = 'p32'`,
      );
      expect(fetchLogs.rowCount).toBe(6);
      expect(fetchLogs.rows.every((l) => l.mode_used === 'static')).toBe(true);

      await edgarClient.close();
    } finally {
      await app.close();
      await secMockAgent.close();
      await fetchMockAgent.close();
      await db.drop();
    }
  });

  it('matches PARKED_DOMAINS strictly by exact host or subdomain (never substring) and covers new Phase 9 parked hosts/phrases', () => {
    // Substring false-positive regression guards: dan.com / atom.com / sav.com substrings
    for (const legitHost of ['https://jordan.com/', 'https://phantom.com/', 'https://nasav.com/']) {
      const check = isParkedOrPlaceholderPage({
        finalUrl: legitHost,
        title: 'Legitimate Technology Company',
        text: 'Enterprise software platform delivering observability and automated deployment pipelines.',
      });
      expect(check.parked).toBe(false);
    }

    // Exact or true subdomain matches -> for_sale_or_parked -> confidence none
    const parkedHosts = [
      'www.dan.com',
      'sedo.com',
      'sub.epik.com',
      'porkbun.com',
      'namesilo.com',
      'efty.com',
      'domainnamesales.com',
      'uniregistry.com',
    ];
    for (const host of parkedHosts) {
      const check = isParkedOrPlaceholderPage({
        finalUrl: `https://${host}/landing`,
        title: 'Domain Landing',
        text: 'Welcome to this web property landing portal with several words.',
      });
      expect(check.parked).toBe(true);
      expect(check.category).toBe('for_sale_or_parked');
    }

    // New Phase 9 for-sale phrases -> none even if company name appears on page
    const forSalePhrases = [
      'Related Searches: robotics software automation',
      'This domain may be for sale to qualified buyers.',
      'Lease to own this domain name starting today.',
      'Buy now for $4,995 instant transfer.',
      'Parked by registrar services free courtesy page.',
    ];
    for (const snippet of forSalePhrases) {
      const evalRes = evaluatePageVerification({
        issuer: {
          company_name: 'Jordan Systems Inc.',
          normalized_name: 'jordan systems',
          hq_city: 'Austin',
          hq_state_or_country: 'TX',
        },
        source: 'name_candidate',
        page: {
          ok: true,
          httpStatus: 200,
          upstreamStatus: 200,
          finalUrl: 'https://jordan.com/',
          title: 'Jordan Systems',
          text: `Jordan Systems Austin TX ${snippet}`,
        },
      });
      expect(evalRes.confidence).toBe('none');
      expect(evalRes.corroboratingSignals).toEqual([]);
    }
  });

  it('splits placeholder/coming-soon pages from for-sale: guess only when company name is shown, otherwise none, and never verified', () => {
    const issuer = {
      company_name: 'Phantom Optics Inc.',
      normalized_name: 'phantom optics',
      hq_city: 'Boston',
      hq_state_or_country: 'MA',
    };

    const placeholderTexts = [
      'Site Coming Soon',
      'Website coming soon — stay tuned.',
      'Launching soon in stealth mode.',
      'Our new web experience is under construction.',
      'This is a placeholder page while we build.',
      'Coming soon.',
    ];

    for (const phrase of placeholderTexts) {
      // Name present on placeholder page -> guess (even with HQ city/state or sec_submissions, NEVER verified)
      const withNameCandidate = evaluatePageVerification({
        issuer,
        source: 'name_candidate',
        page: {
          ok: true,
          httpStatus: 200,
          upstreamStatus: 200,
          finalUrl: 'https://phantom.com/',
          title: 'Phantom Optics',
          text: `${phrase} Phantom Optics Inc. Boston MA.`,
        },
      });
      expect(withNameCandidate.confidence).toBe('guess');
      expect(withNameCandidate.isPlaceholder).toBe(true);

      const withSecSubmission = evaluatePageVerification({
        issuer,
        source: 'sec_submissions',
        page: {
          ok: true,
          httpStatus: 200,
          upstreamStatus: 200,
          finalUrl: 'https://phantom.com/',
          title: 'Phantom Optics',
          text: `${phrase} Phantom Optics Boston MA.`,
        },
      });
      expect(withSecSubmission.confidence).toBe('guess');
      expect(withSecSubmission.isPlaceholder).toBe(true);

      // Name absent on placeholder page -> none
      const withoutName = evaluatePageVerification({
        issuer,
        source: 'name_candidate',
        page: {
          ok: true,
          httpStatus: 200,
          upstreamStatus: 200,
          finalUrl: 'https://phantom.com/',
          title: 'New Web Site',
          text: `${phrase} Please check back later.`,
        },
      });
      expect(withoutName.confidence).toBe('none');
      expect(withoutName.isPlaceholder).toBe(true);
    }
  });

  it('refuses to make any live website request when BOT_INFO_URL is unset or contains example.com', async () => {
    // 1. Direct validator checks
    expect(() => assertValidBotInfoUrlForDomainVerify(undefined)).toThrowError(/BOT_INFO_URL is unset or empty/i);
    expect(() => assertValidBotInfoUrlForDomainVerify('')).toThrowError(/BOT_INFO_URL is unset or empty/i);
    expect(() => assertValidBotInfoUrlForDomainVerify('   ')).toThrowError(/BOT_INFO_URL is unset or empty/i);
    expect(() => assertValidBotInfoUrlForDomainVerify('https://example.com/bot')).toThrowError(/example\.com/i);
    expect(() => assertValidBotInfoUrlForDomainVerify('HTTP://SUB.EXAMPLE.COM/info')).toThrowError(/example\.com/i);
    expect(() => assertValidBotInfoUrlForDomainVerify('not-a-valid-url')).toThrowError(/valid http\/https URL/i);
    expect(assertValidBotInfoUrlForDomainVerify('https://bot.namekart-research.invalid/info')).toBe(
      'https://bot.namekart-research.invalid/info',
    );

    // 2. When BOT_INFO_URL is omitted in env, loadConfig() defaults to https://example.com/bot
    const unsetEnvCfg = loadConfig({
      DATABASE_URL: 'postgres://fetch_app:pw@127.0.0.1:5432/fetch_service',
    });
    expect(unsetEnvCfg.botInfoUrl).toBe('https://example.com/bot');

    // 3. verifyCompanyDomains refuses immediately BEFORE touching DB, DNS, or POST /v1/fetch
    let dbQueryCalls = 0;
    let dnsCalls = 0;
    const mockFetchAgent = new MockAgent();
    mockFetchAgent.disableNetConnect();

    const countingPool = {
      async query() {
        dbQueryCalls += 1;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Parameters<typeof verifyCompanyDomains>[0]['pool'];

    try {
      for (const badBotInfoUrl of [
        undefined,
        '',
        '   ',
        unsetEnvCfg.botInfoUrl,
        'https://bot.example.com/crawler',
      ]) {
        await expect(
          verifyCompanyDomains({
            pool: countingPool,
            fetchBaseUrl: 'http://127.0.0.1:3000',
            fetchToken: 'unused-token',
            ...(badBotInfoUrl !== undefined ? { botInfoUrl: badBotInfoUrl } : {}),
            testHooks: {
              fetchDispatcher: mockFetchAgent,
              dnsLookup: async () => {
                dnsCalls += 1;
                return true;
              },
            },
          }),
        ).rejects.toThrowError(/Refusing domain verification: BOT_INFO_URL/i);
      }

      expect(dbQueryCalls).toBe(0);
      expect(dnsCalls).toBe(0);
    } finally {
      await mockFetchAgent.close();
    }
  });

  it('aborts after 10 consecutive network errors (timeouts/connection failures) and classifies fetch outcome counts', async () => {
    const db = await createThrowawayTestDb();
    const fetchMock = new MockAgent();
    fetchMock.disableNetConnect();

    try {
      // Seed 4 issuers whose 4 candidates each (= 16 potential fetches) return consecutive network errors
      for (let i = 1; i <= 4; i += 1) {
        const acc = `000088000${i}-26-000001`;
        await db.signalsPool.query(
          `INSERT INTO "signals".funding_events (
             accession_no, form_type, filed_date, cik, company_name, normalized_name,
             hq_city, hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
             is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url
           ) VALUES (
             $1, 'D', '2026-12-01', $2, $3, $4,
             'Austin', 'TX', 'Technology', false, false,
             false, $1, false, '<x/>', 'https://www.sec.gov/x.xml'
           )`,
          [acc, `000088000${i}`, `NetFail ${i} Inc.`, `netfail${i}`],
        );
      }

      // First 5 calls: timeout; next 5 calls: render_failed (connection failure) => 10 consecutive -> abort!
      let callNum = 0;
      fetchMock
        .get('http://127.0.0.1:3099')
        .intercept({ path: '/v1/fetch', method: 'POST' })
        .reply(() => {
          callNum += 1;
          if (callNum <= 5) {
            return {
              statusCode: 504,
              data: JSON.stringify({ error: 'timeout', message: 'Request timed out' }),
              responseOptions: { headers: { 'content-type': 'application/json' } },
            };
          }
          return {
            statusCode: 500,
            data: JSON.stringify({ error: 'render_failed', message: 'connect ECONNREFUSED' }),
            responseOptions: { headers: { 'content-type': 'application/json' } },
          };
        })
        .persist();

      const report = await verifyCompanyDomains({
        pool: db.signalsPool,
        fetchBaseUrl: 'http://127.0.0.1:3099',
        fetchToken: 'test-token',
        botInfoUrl: 'https://bot.namekart-test.invalid/bot',
        maxFetchCallsPerRun: 50,
        testHooks: {
          fetchDispatcher: fetchMock,
          dnsLookup: async () => true,
        },
      });

      expect(report.aborted).toBe(true);
      expect(report.abortReason).toContain('10 consecutive fetch calls failed with network errors');
      expect(report.fetchCallsUsed).toBe(10);
      expect(report.consecutiveNetworkFailures).toBe(10);
      expect(report.fetchOutcomesByCategory).toEqual({
        ok200: 0,
        robots: 0,
        unreachable: 0,
        blocked_address: 0,
        timeout: 5,
        other: 5,
      });
    } finally {
      await fetchMock.close();
      await db.drop();
    }
  });

  it('records bounded robots_reason sub-reasons in fetch_logs and separates unreachable timeouts/connection errors from real robots disallows in domain-verify reports', async () => {
    const db = await createThrowawayTestDb();
    const fetchMock = new MockAgent();
    fetchMock.disableNetConnect();
    const secMock = new MockAgent();
    secMock.disableNetConnect();

    const p32FetchToken = generateRawToken();
    const tokenStore: TokenStore = {
      async listActiveTokens() {
        return [
          {
            caller_name: 'p32',
            token_hash: hashToken(p32FetchToken),
            requests_per_minute: 500,
            render_budget_per_day: 0,
            allowed_modes: ['static'],
            max_bytes: 5 * 1024 * 1024,
            scopes: [],
          },
        ];
      },
    };

    const config: AppConfig = withDefaults({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: db.fetchUrl,
      signalsRoDatabaseUrl: db.signalsRoUrl,
      botInfoUrl: 'https://bot.namekart-test.invalid/bot',
      userAgent: 'NamekartFetch/1.0 (+https://bot.namekart-test.invalid/bot)',
      defaultTimeoutMs: 5000,
      renderDefaultTimeoutMs: 20000,
      maxTimeoutMs: 30000,
      defaultMaxBytes: 5 * 1024 * 1024,
      maxDecompressedBytes: 20 * 1024 * 1024,
      browserMaxConcurrent: 2,
      browserMaxQueue: 10,
      browserRecyclePages: 200,
      browserRecycleMinutes: 30,
      shotsDir: '/tmp/phase10-robots-unused',
      shotsMaxBytes: 5 * 1024 * 1024 * 1024,
      domainMinIntervalMs: 1,
      robotsCacheTtlMs: 86_400_000,
      metricsToken: generateRawToken(),
    });

    const secPool = secMock.get('https://data.sec.gov');
    const scenarios = [
      { cik: '0000770001', norm: 'uaagent', website: null, host: 'uaagent.com', kind: 'ua_disallow' },
      { cik: '0000770002', norm: 'starbot', website: null, host: 'starbot.com', kind: 'star_disallow' },
      { cik: '0000770003', norm: 'denyissuer', website: 'https://linkedin.com/company/x', host: null, kind: 'denylist' },
      { cik: '0000770004', norm: 'rob403', website: null, host: 'rob403.com', kind: 'http403' },
      { cik: '0000770005', norm: 'rob503', website: null, host: 'rob503.com', kind: 'http503' },
      { cik: '0000770006', norm: 'rob429', website: null, host: 'rob429.com', kind: 'http429' },
      { cik: '0000770007', norm: 'robtime', website: null, host: 'robtime.com', kind: 'timeout' },
      { cik: '0000770008', norm: 'robconn', website: null, host: 'robconn.com', kind: 'conn' },
      { cik: '0000770009', norm: 'robbig', website: null, host: 'robbig.com', kind: 'too_large' },
    ] as const;

    const resolvable = new Set<string>();
    for (const sc of scenarios) {
      secPool
        .intercept({ path: `/submissions/CIK${sc.cik}.json`, method: 'GET' })
        .reply(200, JSON.stringify(sc.website ? { website: sc.website } : {}));
      if (!sc.host) continue;
      resolvable.add(sc.host);
      const p = fetchMock.get(`https://${sc.host}`);
      if (sc.kind === 'ua_disallow') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(
          200,
          'User-agent: NamekartFetch\nDisallow: /\n\nUser-agent: *\nAllow: /\n',
        );
      } else if (sc.kind === 'star_disallow') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(200, 'User-agent: *\nDisallow: /\n');
      } else if (sc.kind === 'http403') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(403, 'Forbidden');
      } else if (sc.kind === 'http503') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(503, 'Backend unavailable');
      } else if (sc.kind === 'http429') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(429, 'Too many requests');
      } else if (sc.kind === 'timeout') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).replyWithError(
          Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' }),
        );
      } else if (sc.kind === 'conn') {
        p.intercept({ path: '/robots.txt', method: 'GET' }).replyWithError(
          Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), { code: 'ECONNREFUSED' }),
        );
      } else if (sc.kind === 'too_large') {
        // robots.txt over the 512 KB wire cap -> robots_too_large (reported as unreachable, still fail-closed)
        p.intercept({ path: '/robots.txt', method: 'GET' }).reply(200, 'a'.repeat(600 * 1024), {
          headers: { 'content-type': 'text/plain' },
        });
      }
    }

    const app = await buildServer({
      config,
      pool: db.fetchPool,
      signalsRoPool: db.signalsRoPool,
      tokenStore,
      testHooks: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
        createDispatcher: () => fetchMock,
      },
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const fetchBaseUrl = `http://127.0.0.1:${port}`;

    try {
      await db.signalsPool.query(
        `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
      );
      for (const sc of scenarios) {
        const acc = `0000${sc.cik.slice(-6)}-26-000001`;
        await db.signalsPool.query(
          `INSERT INTO "signals".funding_events (
             accession_no, form_type, filed_date, cik, company_name, normalized_name,
             hq_city, hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
             is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url
           ) VALUES (
             $1, 'D', '2026-12-01', $2, $3, $4,
             'Austin', 'TX', 'Technology', false, false,
             false, $1, false, '<x/>', 'https://www.sec.gov/x.xml'
           )`,
          [acc, sc.cik, `${sc.norm} Corp.`, sc.norm],
        );
      }

      const edgarClient = new EdgarClient({
        secUserAgent: 'NamekartPhase10Test/1.0 (ops@synthetic-test.invalid)',
        rateGate: createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined }),
        maxRps: 500,
        testHooks: { createDispatcher: () => secMock, sleepFn: async () => undefined },
      });

      const report = await verifyCompanyDomains({
        pool: db.signalsPool,
        edgarClient,
        fetchBaseUrl,
        fetchToken: p32FetchToken,
        botInfoUrl: config.botInfoUrl,
        maxFetchCallsPerRun: 50,
        maxSecRequestsPerRun: 20,
        testHooks: { dnsLookup: async (h) => resolvable.has(h) },
      });

      // Confidence results remain unchanged ('none' for every blocked/unreachable issuer)
      expect(report.verifiedCount).toBe(0);
      expect(report.guessCount).toBe(0);
      expect(report.noneCount).toBe(9);
      expect(report.aborted).toBe(false);

      // Reporting splits real robots disallows (6) from unreachable robots timeouts/connection errors/too-large files (3)
      expect(report.robotsBlockedCount).toBe(6);
      expect(report.unreachableCount).toBe(3);
      expect(report.fetchOutcomesByCategory).toEqual({
        ok200: 0,
        robots: 6,
        unreachable: 3,
        blocked_address: 0,
        timeout: 0,
        other: 0,
      });
      expect(report.robotsByReason).toEqual({
        disallow_user_agent: 1,
        disallow_wildcard: 1,
        denylist: 1,
        robots_http_401_403: 1,
        robots_http_5xx: 1,
        robots_http_429: 1,
        robots_timeout: 1,
        robots_connection_error: 1,
        robots_too_large: 1,
      });

      // Verify exact bounded enum values stored in "fetch".fetch_logs (zero URLs or bodies)
      const logRows = await db.fetchPool.query<{ requested_url: string; error_code: string; robots_reason: string | null }>(
        `SELECT requested_url, error_code, robots_reason FROM "fetch".fetch_logs ORDER BY requested_url`,
      );
      expect(logRows.rows).toHaveLength(9);
      const byUrl = new Map(logRows.rows.map((r) => [r.requested_url, r.robots_reason]));
      expect(byUrl.get('https://uaagent.com/')).toBe('disallow_user_agent');
      expect(byUrl.get('https://starbot.com/')).toBe('disallow_wildcard');
      expect(byUrl.get('https://linkedin.com/')).toBe('denylist');
      expect(byUrl.get('https://rob403.com/')).toBe('robots_http_401_403');
      expect(byUrl.get('https://rob503.com/')).toBe('robots_http_5xx');
      expect(byUrl.get('https://rob429.com/')).toBe('robots_http_429');
      expect(byUrl.get('https://robtime.com/')).toBe('robots_timeout');
      expect(byUrl.get('https://robconn.com/')).toBe('robots_connection_error');
      expect(byUrl.get('https://robbig.com/')).toBe('robots_too_large');

      // CHECK constraint prevents storing free-form strings in robots_reason
      await expect(
        db.fetchPool.query(
          `INSERT INTO "fetch".fetch_logs (id, caller_name, requested_url, mode_used, error_code, robots_reason)
           VALUES ('ftc_badreason', 'p32', 'https://bad.example/', 'static', 'robots_disallowed', 'https://secret-body-leak.example/')`,
        ),
      ).rejects.toThrow();

      await edgarClient.close();
    } finally {
      await app.close();
      await fetchMock.close();
      await secMock.close();
      await db.drop();
    }
  });
});
