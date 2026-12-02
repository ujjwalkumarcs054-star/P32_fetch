# P32 Domain Precision Sample & Human Labeling Guide

**Allowed `human_label` values (exact lowercase strings):**

- `correct` — `domain` is the issuer's real official company website. (When `domain` is blank and no company site exists, use `no_domain_exists`.)
- `wrong` — `domain` is incorrect (belongs to an unrelated business, is parked/for-sale, or points to the wrong entity), **or** `domain_confidence` is `none` (`domain` is blank) even though the company does have a real website (put that domain in `correct_domain`).
- `no_domain_exists` — you searched and confirmed the issuer currently has no official company domain (for example a brand-new entity or stealth vehicle); leave `correct_domain` blank.
- `unknown` — ambiguous / cannot tell reliably after reasonable inspection (excluded from precision denominator, reported separately).

> **Zero invented labels:** Every row in an exported sample leaves `correct_domain`, `human_label`, and `notes` blank. `scripts/score-precision-sample.ts` refuses to score if **any** row has a missing or unrecognized `human_label`.

---

## 1. Exporting a Reproducible 50-Row Sample

```bash
# Random seed (printed to stderr)
npx tsx scripts/export-precision-sample.ts --out /tmp/p32-sample.csv

# Deterministic / repeatable seed (always produces the exact same 50 rows)
npx tsx scripts/export-precision-sample.ts --seed phase9-check-1 --out /tmp/p32-sample.csv
```

Scope & safety guarantees:
- Samples up to 50 in-scope Form `D` issuers (`NOT is_fund`, `NOT orphan_amendment`, `NOT deleted_in_sec_index`, `industry_group` in `TECH_INDUSTRY_GROUPS`), **including rows with `domain_confidence = 'none'`**.
- Exact CSV columns:
  `accession_no,filed_date,cik,company_name,industry_group,hq_city,hq_state_or_country,domain,domain_confidence,domain_source,corroborating_signals,correct_domain,human_label,notes`
- Formula-injection safe (`=`, `+`, `-`, `@`, `\t`, `\r` cells prefixed with `'`), **never** exports `raw_xml` or related-person names.

---

## 2. How Precision Is Computed & Scored

Run the scorer after filling `human_label` on every row (and `correct_domain` whenever `human_label` is `wrong` or a `none` row actually has a site):

```bash
npx tsx scripts/score-precision-sample.ts --file /tmp/p32-sample.csv
```

Reported metrics:
- **Hit rate:** `rows with non-empty domain / totalRows` (plus `verified` share `verified.count / totalRows`).
- **`verified` precision & `guess` precision:** `correct / (correct + wrong + no_domain_exists)` (excluding `unknown` rows, which are printed separately). A predicted domain labeled `no_domain_exists` counts as `wrong` because no site should have been emitted.
- **`verified (only hq_state)` precision:** Precision computed strictly over `verified` rows whose **only** `corroborating_signals` entry is `hq_state`, so weak state-only false positives (e.g. generic California/Delaware mentions) are caught separately.
- **`guess (placeholder page)` precision:** Precision computed strictly over `guess` rows originating from placeholder / coming-soon pages (`name_candidate_placeholder` / `sec_submissions_placeholder`).
- **Missed count:** Rows labeled `wrong` plus `none`-confidence rows where a real domain exists (`correct_domain` supplied).
