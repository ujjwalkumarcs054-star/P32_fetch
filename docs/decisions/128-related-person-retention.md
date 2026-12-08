# Decision 128: related-person data retention (P32)

- **Status:** decided by the owner (issue #128); implemented on branch `config-all` (2026-12-08).
- **Supersedes:** the Phase 5 note "retained for the lifetime of the public SEC filing record" and the Phase 6 note "KEEP WITH FILING FOR NOW, REVISIT BEFORE DEPLOY" in [../decisions.md](../decisions.md), and the "related-person retention" pending item in [../handover.md](../handover.md) section 4.
- **Config reference:** [../configuration.md](../configuration.md) (`P32_RELATED_PERSON_RETENTION_DAYS`).

## Decision

1. **Personal addresses are never stored.** Every `relatedPersonAddress` element is removed from the XML before it is written to `signals.funding_events.raw_xml`, at ingest (`storeParsedFormD` in `src/p32/dedupe.ts`). The parser still reads the original XML; only the stored copy is redacted. Company (issuer) addresses stay. From this change on no related person's address is stored anywhere (it was never stored in `funding_related_persons`; it was stored inside `raw_xml` until now).
2. **Names are deleted after a configurable period, default 90 days.** The period counts from `funding_events.first_seen_at`; there is no new column. `P32_RELATED_PERSON_RETENTION_DAYS` is a positive integer; there is no setting that keeps names forever.
3. **What "deleted" means for a filing past the period.** In one transaction per batch (about 100 filings):
   - the `signals.funding_related_persons` rows for the filing are deleted;
   - the `relatedPersonsList` section is removed from `raw_xml`;
   - the signer's name and title (`signatureName`, `nameOfSigner`, `signatureTitle` inside `signatureBlock`) are removed from `raw_xml`, because the signer is a natural person (decision on question 8 of the plan, same schedule as the names).
   Everything else in `raw_xml` is kept: issuer, issuer address, offering data, `issuerName`, `signatureDate`, `authorizedRepresentative`. The `funding_events` row itself is never deleted.
4. **Existing rows are cleaned by the same job, not by a migration.** On every run the job also removes any `relatedPersonAddress` still present in `raw_xml` of filings of any age (rows stored before this change). It matches only rows that still contain the element, so a second run changes nothing. No schema change, so `LATEST_SCHEMA_MIGRATION` is unchanged.
5. **Where it runs.** The existing [scripts/retention.ts](../../scripts/retention.ts), now started by a one-shot compose service under the `retention` profile (`docker compose --profile retention run --rm retention`). The owner schedules it on the server. It is deliberately **not** part of the P32 scheduler (which stays SEC-collector-only and owner-controlled). It needs `DATABASE_URL` (`fetch_app`, fetch-side retention) and `SIGNALS_DATABASE_URL` (`signals_app`, which already has `UPDATE`/`DELETE` on the `signals` tables; no grant changed). If `SIGNALS_DATABASE_URL` is missing the related-person part does not run, a clear line is logged and the exit code is 1, so the scheduler sees the failure instead of silently leaving names stored.
6. **Logging.** Counts only (`relatedPersonRowsDeleted`, `rawXmlListsRemoved`, `rawXmlSignersRemoved`, `rawXmlAddressesScrubbed`). Never names, accession numbers, XML or connection strings.
7. **One implementation.** `src/p32/redact.ts` removes elements with a small tokenizer (handles nesting, namespace prefixes, attributes, self-closing tags, comments, CDATA). The same functions serve ingest, the retention purge and the one-off address cleanup. If an element name still appears after removal (for example inside CDATA) the function fails closed: comments are dropped and the related-persons list removed; if that still fails, the stored copy becomes a fixed placeholder document. The parser has already rejected DOCTYPE/ENTITY before XML reaches it.

## Consequences and assumptions

- **Orphan promotion keeps the stub's clock.** A filing created as an orphan stub (a D/A whose root D was not seen) keeps the stub's earlier `first_seen_at` when the real root arrives. Names stored at promotion can therefore be purged by the next retention run if the stub was already older than the period.
- **Backfilled old filings start their clock at ingest**, not at the filing date: a filing from last year that is backfilled today keeps its names for the full period from today.
- **Re-ingesting a purged filing does not bring names back.** An existing accession is a no-op (`already_exists`); names are only written when a row is inserted or an orphan stub is promoted.
- **Retention scans `raw_xml` text.** Selecting filings that still hold person data uses a case-insensitive text match over `raw_xml`; the cost grows with the number of stored filings (roughly 290 Form D filings a day). It runs in batches with keyset pagination, so memory stays bounded for XML of up to 10 MiB.
- **Not covered:** broker/dealer and sales-compensation recipient names elsewhere in the XML (`salesCompensationList`) are not removed; they are mostly companies. Raise it if the owner wants them handled.
- **Display rule unchanged:** related-person names and `raw_xml` are never returned by any API (Phase 7). Whether names may ever be shown to customers remains an open Section 8 decision.

## Tests

`tests/p32-related-person-retention.test.ts` (throwaway database, synthetic fixtures): addresses are never stored at ingest; names and signer are purged only for filings past the period; legacy addresses are scrubbed; issuer address, offering data and every other column are unchanged; the redacted XML still parses to the same fields; a second run changes 0 rows; a shorter period reaches younger rows; the script exits 1 with a clear line when `SIGNALS_DATABASE_URL` is missing and logs counts only.
