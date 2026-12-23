# Local SQL build read-model experiment

The `experiment/sql-build-cache-vanilla` branch contains a local assessment
harness. Warehouse ordering remains descending ID with no photo-ranking
buckets. Existing gallery approvals still apply.

The SQL path now includes adversarial source-capture, publication, download and
simulated daily-rollover tests. Scheduling on the existing 2 a.m. cron job
and incremental HTML builds are deferred. See the
[December 23 retest](../../../wareongo-website/docs/sql-build-cache-resync-2026-12-23.md)
and [original validation](../../../wareongo-website/docs/sql-build-cache-validation.md).

The industry term is an **application-maintained materialized read model**.
Each immutable generation is a **build snapshot**. It is stored in PostgreSQL
tables rather than a native materialized view because the image policy and
public serialization already live in JavaScript.

## Data flow

1. Run the unchanged frontend build against `source-server.mjs`, the existing
   public read routers in a private Podman network. Use local Redis, not the
   production Redis credentials. All non-GET/HEAD requests are rejected.
2. Export the static filter scopes from the completed source log using
   `scopes-from-log.mjs SOURCE_LOG SCOPES_JSON`.
3. `cli.mjs refresh API_BASE SCOPES_JSON MANIFEST_OUTPUT` captures published
   CMS responses, then reads inventory, specifications, approved images,
   geography and ordered scope membership in one read-only Repeatable Read
   transaction. The inventory transaction is bounded to two minutes. Scope
   membership uses the existing SQL `warehouseWhere` predicates.
4. The job inserts documents into `wog_website_build_documents` and a manifest
   into `wog_website_build_generations`, marking it ready in the same commit.
   It never writes to source warehouse, approval or CMS tables. A failed job
   rolls back the generation.
5. `cli.mjs download GENERATION_UUID OUTPUT_JSON` downloads that exact ready
   generation in bounded chunks. Counts, IDs, descending order, schema,
   image-policy version, expiry and a canonical SHA-256 checksum are checked
   before atomically publishing the local file.
6. `snapshot-server.mjs OUTPUT_JSON` serves the downloaded data in memory.
   Every frontend generator and SSR process uses this same local endpoint.
   It makes no database or live API calls. Missing scopes fail; there is no
   live-data fallback. Repeated requests still use HTTP locally, allowing the
   frontend pipeline to remain unchanged for this experiment.

The cache contains public responses only. Warehouse serializers and geography
derivations are shared with the existing API. Private fields and precise
coordinates are not persisted. Gallery database failures abort capture instead
of storing empty galleries. Neither refresh nor build invokes image-labeling
models or uploads assets.

## Reproduce

Use Node 24, Podman, a private network and isolated copies of both repositories
without `.env`, `.git`, `dist`, or `node_modules`. Keep generated files and build
outputs out of the working branches. Build the runtime image with:

```sh
podman build -t localhost/wog-build-assessment:node24 -f scripts/build-cache/Containerfile scripts/build-cache
```

Install dependencies using each repository's `npm ci --no-audit --no-fund` in
that runtime. Prisma must be generated for the container, not borrowed from a
different host platform. The two frontend runs can share locked dependencies,
but mount a **separate empty `node_modules/.cache`** for each run so image
processing starts cold in both. Do not reuse one run's generated source files.

Use these environment variables:

| Process | Environment |
| --- | --- |
| All experiment entry points | `BUILD_CACHE_EXPERIMENT=1` |
| Source API | `DATABASE_URL` with a bounded pool; `REDIS_HOST` and `REDIS_PORT` pointing at disposable Redis |
| Refresh/download/schema | `DATABASE_URL` with one connection; no production Redis, cloud storage or notification credentials |
| Refresh lifetime | Optional `BUILD_CACHE_MAX_AGE_HOURS`, default `4`; the daily-reuse test uses `30` (24 hours plus a six-hour test margin). This is not an agreed production freshness policy. |
| Snapshot API | Only `BUILD_CACHE_EXPERIMENT=1`; **no database credentials** |
| Frontend | `WAREONGO_API_BASE` and `VITE_API_BASE_URL` pointing at the private build API |

Create a private mode-0600 environment file containing only the database URL;
pass it using Podman's `--env-file`. Never print or commit that file. Cap the
frontend at `--cpus 4 --memory 4g --memory-swap 4g`. Run the two builds sequentially.
The source API uses one CPU, 768 MiB and a two-connection database pool.

Schema setup is a separate, one-time command:

```sh
BUILD_CACHE_EXPERIMENT=1 node scripts/build-cache/cli.mjs schema
```

It executes only the dedicated `schema.sql`, transactionally. It intentionally
fails if these tables already exist. Do not use `prisma db push` or apply the
repository's entire migration history to an existing Supabase database.
Tables have RLS enabled and all grants revoked from PUBLIC, `anon`,
`authenticated` and `service_role`. The current experiment uses the configured
server database role. A future production worker should receive a dedicated
role scoped to source reads and these two tables. See [Supabase's access
guidance](https://supabase.com/docs/guides/database/postgres/row-level-security).

For each frontend run execute `node scripts/benchmark-build.mjs`. This runs
every command in the real `npm run build` script and writes `build-timing.json`.
It sets `VERCEL_ENV=preview` and clears `INDEXNOW_FORCE`, so IndexNow skips its
external notification. Image publishing steps copy assets into local `dist`.
Use the same private API hostname in both runs. Save `podman logs`, inspect exit
codes and fetch `/__benchmark` before stopping either API.

To verify daily reuse, refresh with `BUILD_CACHE_MAX_AGE_HOURS=30`, then run
the following in a container with no external network or database credentials.

```sh
node scripts/build-cache/verify-daily.mjs DATASET_JSON SCOPES_JSON
```

The verifier advances a local clock to 24 hours after capture. It checks the
ordered IDs and pagination of every prepared filter, all public collections
and a warehouse detail and specification. It then checks availability one
millisecond before expiry and HTTP 503 at expiry.

Compare completed outputs with the frontend's
`scripts/compare-builds.mjs BASELINE_DIST CACHED_DIST REPORT_JSON`. It compares
every loader payload (ignoring only `fetchedAt`), both route maps, catalogue
coverage and complete sitemap XML. It also checks rendered body markup,
SEO metadata, structured data and catalogue hydration across HTML files,
including pages beyond the first.

The test suite uses only a disposable local database:

```sh
BUILD_CACHE_TEST_DATABASE_URL=postgresql://postgres:local-build-fixture@127.0.0.1:55439/wog_listing_filters npm run test:build-cache
WAREHOUSE_FILTER_TEST_DATABASE_URL=postgresql://postgres:local-build-fixture@127.0.0.1:55439/wog_listing_filters npm run test:warehouse-filters
```

Use the actual loopback port assigned to the disposable PostgreSQL container.
The cache command runs its files sequentially: they create/drop fixture tables
and terminate one of their own SQL connections to verify rollback. Never run
these integration tests against application data. Without the explicit local
fixture URL, SQL integration is reported as skipped, not as a successful SQL run.

Coverage includes public-field and live API parity, approval/visibility/new-ID
changes during Repeatable Read capture, CMS and approval-store failures, malformed
generations, large inventories, publication rollback, overlapping generations,
keyset chunk boundaries, daily rollover, exact expiry, missing/corrupted data,
atomic local-file publication, and HTTP pagination/read-only behavior.

Schema version 3 adds published `/listing-hubs` data, reviewed warehouse copy
and consistent indexing flags and content dates. Earlier generations require
a fresh capture. The two SQL tables have the same structure. Micromarket-only
filters use the backend's current alias and cross-city rules.

## Interpretation and current limits

- Report refresh, SQL persistence, download and rendering separately, then add
  them for the total. Dependency installation and initial image pulls are
  setup costs, not included in the two rendering timings. Record resource
  limits, dependency versions and whether image caches were cold.
- This first assessment obtains scopes from the completed vanilla build.
  Production must emit a scope plan from frontend route enumeration before
  refresh. The log is an experiment input, not a proposed production dependency.
  New or renamed scopes intentionally fail until included in the plan.
- Inventory, images and aggregate data share a database snapshot. CMS responses
  are captured immediately before it, so the whole dataset has a recorded
  capture window rather than a cross-service transactional snapshot. The live
  baseline may also observe source changes during its run; inspect parity
  failures instead of automatically suppressing them.
- Generations default to four hours; the daily-reuse assessment explicitly uses
  a 30-hour lifetime. They are selected by UUID and never silently extend their
  expiry. A server whose generation expires returns 503 for health and data;
  metrics remain available. A build crossing expiry fails visibly.
  There is no periodic schedule, automatic retention or latest-generation
  pointer in this experiment. Rendered HTML is still rebuilt in full.
- **This is not ready for production publication.** Reusing data requires
  visibility/approval revocation handling and a publication freshness check,
  plus failure alerts and cleanup. Expiry alone is not a revocation mechanism.
  The local API adapter acknowledges the existing fresh-read wire contract
  while identifying its pinned generation in a separate header; it is not a
  public replacement for live inventory search.
- Benchmark artifacts contain a private API hostname and are local previews.
  Do not upload them as a production deployment. No Vercel deployment or
  production backend change is part of this experiment. Production integration
  must select the snapshot for generators and SSR while keeping browser search
  on the live public API; it must not ship the benchmark's API URL override.
- Cleanup only containers and files created for this assessment. Cached
  generations can be removed explicitly by their UUID from
  `wog_website_build_generations` (documents cascade). Never delete other
  projects' Podman containers, volumes or image caches to make room.
