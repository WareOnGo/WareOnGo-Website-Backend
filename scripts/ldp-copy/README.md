# Warehouse LDP copy backfill

This offline pipeline implements the 1 December 2026 LDP AI Content PRD using the
Warehouse entry QA SOP v0.3 and the PRD's explicit copy exceptions. The user
approved using that SOP to build the prompt, OpenAI Batch instead of Claude, a
new `ldp_copy` JSONB column, and existing templates as the fallback.

The source prompt is [writer.md](writer.md), version `ldp-prd-2026-12-02-v2`.
The independent factual-review prompt is [verifier.md](verifier.md). Both model
stages use OpenAI's `/v1/responses` through Batch, `gpt-6.2-sol`, strict JSON
schemas, low reasoning, and `store: false`. No synchronous generation is used.

## Storage and fallback

Only complete, nonempty, checked copy is written to `Warehouse.ldp_copy`:

```json
{
  "about": "...",
  "location": "...",
  "fit": null,
  "faqs": [{"q": "...", "a": "..."}],
  "meta": "...",
  "facts_hash": "sha256...",
  "generated_at": "ISO UTC timestamp",
  "prompt_version": "ldp-prd-2026-12-02-v2"
}
```

`fit` is null for tier B/BTS or missing suitability tags. Unusable copy remains
null and is recorded in the local review queue. Existing non-null JSON is never
overwritten, including editorial content. `ai_description` is untouched. Staged
warehouses have storage available but are not included in this live-record
backfill. Claims and verifier notes stay in private run artifacts.

The website renders complete generated blocks when available and retains the
existing template for missing or malformed sets. The original 2 December run
below used strict editorial gates; the 3 December full-cohort approval supersedes
its length and uniqueness requirements, as described at the end of this document.

## Preparation and gates

`export.py` selects only the required specification fields and rounded public
coordinates. It never selects owner/contact/address/pincode/true-pin fields.
Untrusted free text is screened as a whole field; unsafe or BAD values are
dropped, not repaired. Values with wrong units, placeholders and zero-valued
measurements are withheld. HP remains HP. BTS excludes building specifications.

`prepare.py` assigns tiers, uses the public `/micromarkets` comparisons, ranks
rare lead/FAQ facts against visible peers, and requires distinct opening facts.
It withholds records with too few rare FAQ topics instead of filling their FAQ
slots with common specifications. Listings without a recognised public locality
use the city cohort. Sale listings are outside this rental-copy run.

`maps.py` uses rounded pins and only `within 5 km` / `5 to 10 km` bands. It emits
counts and broad road/rail bands, no named POIs or actual distances. The available
OSM dataset does not contain village, residential-area or school categories, so
those inputs are omitted. Map facts never raise the tier.

Length interpretation: the narrative range excludes FAQs and meta. Tier A uses
120–180 About words, 40–70 Location words and 160–250 total narrative words;
tier B uses 80–100 / 40–50 and 120–150 total. BTS uses 90–110 / 40–70 and 130–180
total. All metas must be 140–155 characters. These ranges apply the PRD's tier
exceptions to its otherwise conflicting block and total lengths.

`validate.py` enforces schema, lengths, privacy, forbidden and absence claims,
numeric/spec evidence, complete claim coverage, FAQ topics, BTS restrictions,
map bands and narrative share. Every candidate is compared with all retained
copy using exact five-word shingles: global Jaccard <0.25, same area <0.20,
same-cluster Location <0.15, no shared eight-word phrase within a cluster, and
no eight-word phrase on more than 20 retained pages. An independent model check
must support every field. Automated review does not replace product's human
release review.
The final editorial pass also withholds obvious filler, source jargon and wording
that implies map distances are centred on the property. These remain in the
review queue with the template fallback.
Shingles are unioned across individual public fields; they do not create artificial
phrases across field boundaries. Grouped numbers such as `10,000` stay one token.

Failed copy gets exactly one content retry with failure reasons and shared
phrases. The retry changes the lead category where possible and selects a
different map slice for overlap failures. A second failure stays in the review
queue and falls back to templates. Batch infrastructure failures are surfaced
for inspection, never blindly resubmitted.

## Run and resume

Install `requirements.txt` in the desired Python environment. The scripts read
`DATABASE_URL` from this backend's `.env`. They use `OPENAI_API_KEY` from the
environment, or the existing sibling dashboard backend `.env`. Credentials are
never printed or copied into artifacts. Run directories/files are private.

The default artifact root is
`../ldp-ai-content-2026-12-02/backfill` relative to the backend. For a new frozen
snapshot, set `LDP_COPY_RUN_DIR` to a fresh directory. Never overwrite an active
snapshot or reuse a submitted job name.

```bash
python scripts/ldp-copy/preflight.py
python scripts/ldp-copy/export.py
python scripts/ldp-copy/prepare.py
python scripts/ldp-copy/maps.py
python scripts/ldp-copy/batch.py build catalog-v2-01
python scripts/ldp-copy/batch.py submit catalog-v2-01
python scripts/ldp-copy/finish.py catalog-v2-01
```

Each `finish.py` invocation advances the durable state machine and exits if an
external Batch is still running. It retrieves results, runs a verifier Batch,
validates, retries failures once, and verifies the retry. Reinvoke as needed;
the same saved input/job IDs are reused. A submission timeout reconciles against
provider metadata and refuses to create an ambiguous duplicate paid job.

Once verification completes, preview then import the accepted set:

```bash
python scripts/ldp-copy/import_copy.py ../ldp-ai-content-2026-12-02/backfill/final-validation.json
python scripts/ldp-copy/finish.py catalog-v2-01 --apply
```

`--apply` may also be supplied while waiting; storage happens only after all
checks complete. The importer locks both warehouse/source rows in chunks of 20,
compares their full permitted source snapshot, skips changed rows, and updates
only null `ldp_copy`. Existing content and all source fields are preserved. It
rechecks source values before each transaction commits. A restarted import
recognises its already-written rows without replacing their timestamps.

The key artifacts are `workflow.json`, each job's `state.json` and frozen
`records.json`, `validation.json`, `final-validation.json`, `import-result.json`,
and `completion-report.json`. The final report accounts for every warehouse,
fallback reasons, actual token usage and estimated Batch cost.

## Verification and release boundaries

```bash
python -m unittest discover -s scripts/ldp-copy -p 'test_*.py'
python scripts/ldp-copy/rehearse.py
```

The rehearsal uses temporary PostgreSQL tables and rolls back; it does not write
live warehouse rows. Tests cover private-field removal, bad units, BTS tiers,
evidence coverage, duplicate copy, and stale/occupied-row protection.

This backfill does not publish a layout, change indexability, submit sitemaps,
change title/H1/spec tables, or install a recurring regeneration task. Before
public release, complete the GSC baseline, product's 50-page factual spot check,
the Tier C indexing decision, rendering/fallback integration and sitemap update.
The stored facts hash/version supports a later event-driven regeneration hook;
that hook is not installed by this backfill.

## Completed run: 2 December 2026

All 3,114 Warehouse rows were assessed. The submitted cohort contained 1,399
records; 150 copies passed the final checks and were saved, and 1,249 remain on
the template fallback. All 150 stored JSON objects were read back and matched.
The other 1,715 records are listed with their exclusion reasons in
`../ldp-ai-content-2026-12-02/warehouses-excluded-from-ai-batch-2026-12-02.csv`
(path relative to the backend). The submitted cohort's outcomes are in
`ai-backfill-results-2026-12-02.csv` alongside it. Both legacy descriptions and
staged rows were preserved. Twenty-two pipeline tests and the temporary-table
database rehearsal passed. Actual token usage is in `completion-report.json`;
estimated total Batch cost, including the pilot and reviews, is $19.87.

## Public detail integration

`GET /warehouses/:id` selects `ldp_copy` for visible records and returns only
`about`, `location`, `fit`, `faqs` and `meta`. The shared `publicWarehouseCopy`
formatter requires the stored generation metadata and a complete text shape;
missing or malformed sets return `null`. Facts hashes, timestamps, prompt
versions, review notes and unknown keys are not included in the API response.
The legacy description, list endpoint and specification sheet are unchanged.

The approved frontend uses the existing description column, with H3 headings
for Location & access and optional Who this suits. It checks nonempty plain text
and FAQ structure before replacing the description, FAQs and metadata as a set.
Concise descriptions and metadata are accepted regardless of tier length ranges.
Missing or malformed copy retains the existing templates. Both the
visible FAQ answers and FAQPage JSON-LD use the same selected set.

Release the backend first, then rebuild the static frontend using the updated
API (or a newly captured build snapshot). Existing static pages keep their
previous payload until rebuilt. The frontend release is separately approved;
this backend change does not generate copy during requests or deployment.

Backend checks: `node --test tests/warehouse-copy.test.js
tests/website-image-api.test.js` and the Python unit tests above. The database
column migration must precede the backend release; it was applied and verified
as part of this backfill.

API references: [Batch](https://developers.openai.com/api/docs/guides/batch) and
[model documentation](https://developers.openai.com/api/docs/models/gpt-6.2-sol).

## 3 December: publish the full original cohort

The owner explicitly approved all 1,399 original cohort records after seeing the
137 visible results of the first release. Keep the 150 existing copies and fill
the remaining 1,249 with concise, source-backed copy. Word counts, shared phrases,
metadata character counts and rare-fact scores no longer block publication.
The original cohort has 1,234 visible records and 165 hidden records. Copy storage
does not change visibility, indexing flags, specifications or legacy descriptions.

`writer-full-cohort.md` and `full_cohort.py` implement this separate policy as
`ldp-prd-2026-12-03-concise-v1`. They reuse the cleaned fact sheets only when the
current source hash still matches. No contacts, pins or stale market comparisons
are sent. The Batch output includes private field-to-fact evidence. Validation
checks structure, nonempty plain text, supported numbers, FAQ counts and evidence
IDs; it does not claim an independent model review or full semantic verification.
Provider/structural failures get a targeted correction job without repeating
successful requests. No empty or declined generation result is published.

Use a fresh run directory containing `sources.json` from a read-only export of
the explicit original cohort. Never rerun `finish.py` against this new policy.

```bash
export LDP_COPY_RUN_DIR=/path/to/new/full-cohort-run
python scripts/ldp-copy/full_cohort.py prepare concise-01 --original-records /path/to/original/catalog-v2-01/records.json
python scripts/ldp-copy/batch.py submit concise-01
python scripts/ldp-copy/batch.py poll concise-01
python scripts/ldp-copy/full_cohort.py validate concise-01
# Only if validation identifies failed requests:
python scripts/ldp-copy/full_cohort.py prepare concise-02 --retry-of concise-01
python scripts/ldp-copy/batch.py submit concise-02
python scripts/ldp-copy/batch.py poll concise-02
python scripts/ldp-copy/full_cohort.py validate concise-02
# Include the correction job only if one was needed:
python scripts/ldp-copy/full_cohort.py import concise-01 concise-02
python scripts/ldp-copy/full_cohort.py import concise-01 concise-02 --apply
```

The importer requires a valid result for every missing cohort ID before writing.
It locks each chunk's warehouse and source rows, rechecks source hashes, writes
only SQL-null copy, checks the JSONB readback and source preservation, and saves
a resumable audit. Concurrent source/editorial changes abort rather than being
overwritten. Existing descriptions are preserved. Rebuild the static frontend
after importing, then compare all visible cohort pages with their stored copy.

Tests: `python -m unittest discover -s scripts/ldp-copy -p 'test*.py'`.

The list and detail APIs now expose `updatedAt` as the later of the warehouse's
source edit timestamp and `ldp_copy.generated_at`. The list query selects only
that JSON timestamp, not the copy/audit payload. Cache namespace
`warehouses:v12-content-date` prevents older cached dates from reaching the next
build. The frontend uses this date for warehouse sitemap `lastmod` and schema
`dateModified`; it omits unknown sitemap dates instead of substituting build time.
Database source timestamps are not rewritten for copy publication.
