Both backends use `labeled_warehouse_images` automatically. There are no read or
write feature flags to configure. Original URLs, labels and captions are preserved;
WebP and compressed JPEG have explicit variant and processing fields. Original
JPEG files remain untouched.
`Warehouse.media` remains the membership/order source, with legacy `photos` as a
fallback only when `media.images` is absent.

Keep the enrichment EC2 worker deployed before enabling processing triggers.
The dashboard registers pending images and reads labels; it no longer runs a
scheduled label/approval/proximity worker. The shared Supabase schema is already
applied. Public list/detail responses select approved photos using the website
fields in that same table. They include at most eight useful T1/T2 photos, aiming
for an indoor/outdoor balance using the original scene classifications. Approved
T3 photos only fill a soft minimum of four; sparse galleries can contain fewer.
BLOCK, REVIEW, pending, failed, missing, document/unknown, and UNUSABLE images
never fill a quota. Exact source hashes deduplicate photos. Useful overview views
receive cover preference, with stable ordering for ties.

Both current Luna and Sol Batch assessments are supported. Original URL and
recorded source hash identify the assessed immutable R2 object; a replacement
must use a new URL and receive a new assessment. Request handlers do not download
originals or invoke models. `websiteOverride` is reserved for trusted staff writes:
`{ decision, sourceSha256, reviewedBy, reviewedAt, reason, qualityTier? }`. Only a
matching source hash and complete review metadata can override an assessment.
Malformed or stale overrides withhold the image. This release adds no override UI.

`images`, legacy `photos`, and `photosWebp` contain the same selected gallery in
the same order. Null WebP slots retain positional alignment. A failed WebP can
fall back only to its selected original when the browser supports its format.
HEIC/TIFF-only entries without a compatible WebP are excluded. No usable approved photos produces explicit
empty arrays for the existing “Images available on request” frontend state.
Approval-read errors produce empty galleries, never unfiltered originals.

Each website `images` entry is exactly the shared `serializeImage` contract (the
dashboard's integration test compares it verbatim). Beside it, `imageQuality`
carries one entry per image, in the same order, with four fields from
`websiteImageGallery.cjs`, so the website can choose a showcase photo across
galleries (state overview city cards and market figure):
`qualityTier` (the effective T1/T2/T3 after overrides and the resolution
ceiling), `coverSuitable` (the computed cover flag used above), and `width` /
`height` (assessed source pixels). `imageContract.cjs` is unchanged;
the assessment itself is never published. The fields are
read fresh with the gallery. Quality changes within a nonempty gallery do not
change its listing bucket or policy header. See `API.md` "Gallery Images".

List results use two buckets before pagination: at least one eligible website
photo first, then no eligible photos, with descending warehouse IDs inside each
bucket. A sparse approved T3 gallery still counts as having photos. The bucket
reader checks current canonical media membership, groups shared URLs, and reuses
the gallery's approval gate instead of maintaining a second approval policy.

List cache keys use `v10-images-first` and a hash of the eligible warehouse IDs.
One shared bucket-membership entry has a 30-second TTL and simultaneous cold
requests share its lookup. This avoids fetching every assessment on every page
request. Explicit warehouse/image-cache invalidation also clears this entry.
`Cache-Control: no-cache` bypasses it. Simultaneous fresh requests share an ongoing
scan in a separate slot from cached reads; the result is released on completion.
A failed uncached ranking lookup returns
503 and is not cached. Full catalogue walks use `sort=id` and skip the lookup.

Cached buckets control ranking only. Gallery membership, visibility, approvals,
and overrides are read fresh on every response, including for no-photo buckets,
including cache hits. Public responses send `X-Wareongo-Image-Policy:
approved-4-8-v1` and require HTTP revalidation. Compression, dashboard/PPT readers,
and the legacy storage projection continue using the unfiltered image registry.
No warehouse media, photos, image rows, or R2 objects are changed by these readers.

A read-only preview on 2026-09-25 selected 10,375 image references across 2,142
visible warehouses, from 14,957 current references. 659 galleries had fewer than
four photos; 81 had none (13 already had no images, 68 became empty after the
approval/usefulness rules). These listings keep the existing request-images state;
rejected originals are not a fallback. This is inventory coverage, not an accuracy
claim about model decisions.

`POST /maintenance/webp` retains its existing authentication and asynchronous
acknowledgement, forwarding work to the warehouse enricher EC2. GET forwards its
persisted status. The CMS nightly build trigger is unchanged. This backend no
longer launches a compression sweep from that route. There is no local processing
fallback on EC2 failure. The unused Redis HTTP job runner and older
photo-column-only compressor have been removed. The explicit table-driven
compression CLI remains available for
maintenance, with the same per-image claims. Deploy the enricher first and wait
for any old compression job to finish before publishing the handoff.

`POST /maintenance/image-cache` clears warehouse response caches. Its bearer token
is HMAC-SHA256(R2_SECRET_ACCESS_KEY.trim(), 'wareongo:image-cache-invalidate:v1').
The dashboard's optional `IMAGE_PIPELINE_CACHE_URL` can point to that HTTPS endpoint
for immediate invalidation. Without it, existing cache expiry handles updates.
Rebuild the static site after deploying this backend so prerendered galleries,
listing/overview covers, image sitemaps, structured data and OG images consume the
filtered API. Existing generated pages and image assets are not purged by a
backend release. Subsequent static HTML follows the current build cadence;
processing never starts a website deployment. Independently authored featured
assets without an image-registry association need separate editorial review.

The legacy `photosWebp` projection remains for existing consumers and checks that
media/photos still match before writing. It never updates media or deletes
originals. If processing needs to be paused, pause its existing trigger and keep a
backend version that understands pending rows. Do not restore the old row-existence
label worker after pending rows have been registered. Queues and removing legacy
columns remain separate work.

Checks: `npm run test:website-images`, `npm run test:webp`,
`npm run test:warehouse-filters`, `npm run test:cache`, and `prisma validate`.
`npm run test:website-images:integration` uses the existing isolated local
image-pipeline test database via `TEST_DATABASE_URL` and exercises real SQL/HTTP,
shared images, rejected legacy URLs, media removals, and later review changes.
Never run these fixture suites against production. No new database migration is
needed: the website columns already exist; this Prisma schema mirrors them.
The dashboard backend's `tests/image-pipeline/integration.cjs` exercises both real
HTTP readers and WebP repository against isolated local PostgreSQL with no feature
flags; set `IMAGE_PIPELINE_WEBSITE_ROOT` if using a different checkout location.
