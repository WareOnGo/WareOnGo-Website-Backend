const { randomUUID } = require('node:crypto');
const { imageUrls, imagesForWarehouse } = require('./imageContract.cjs');
const { selectWebsiteImages, hasWebsiteImages } = require('./websiteImageGallery.cjs');

const STAGES = new Set(['label', 'document', 'webp']);
const MAX_ATTEMPTS = 5;
const refs = `SELECT w.id AS "warehouseId", w.visibility, u.url
  FROM "Warehouse" w CROSS JOIN LATERAL unnest(public.wareongo_image_urls(w.media::jsonb, w.photos)) u(url)`;
const columns = `l.id, l."imageUrl", l.classification, l.description, l.confidence,
  l."documentKind", l."webpUrl", l."jpegUrl"`;
const missing = { label: 'l.classification IS NULL', document: `l.classification = 'DOCUMENT' AND l."documentKind" IS NULL`, webp: 'TRUE' };
function stageName(stage) {
    if (!STAGES.has(stage)) throw new Error('Invalid image processing stage');
    return stage;
}

// No network/model calls inside transactions. Every publication is guarded by
// the current per-image lease; workers own disjoint groups of result columns.
class ImagePipelineRepository {
    constructor(prisma) { this.prisma = prisma; }

    async register(warehouseId = null) {
        return this.prisma.$executeRawUnsafe(`
          INSERT INTO labeled_warehouse_images ("warehouseId", "imageUrl", "labelStatus", "webpStatus")
          SELECT min("warehouseId"), url, 'PENDING', 'PENDING' FROM (${refs}
            WHERE ($1::integer IS NULL OR w.id = $1)) r GROUP BY url
          ON CONFLICT ("imageUrl") DO UPDATE SET "unreferencedAt" = NULL
          WHERE labeled_warehouse_images."unreferencedAt" IS NOT NULL`, warehouseId);
    }

    async reconcile() {
        const registered = await this.register();
        // Retention only. Never delete labels, originals or compressed metadata.
        const retained = await this.prisma.$executeRawUnsafe(`
          UPDATE labeled_warehouse_images l SET "unreferencedAt" = now()
          WHERE "unreferencedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM (${refs}) r WHERE r.url = l."imageUrl")`);
        return { registered, retained };
    }

    async claim(stage, { limit = 50, warehouseId = null } = {}) {
        stageName(stage);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid image batch size');
        // An interrupted final attempt becomes visible as an exhausted failure.
        await this.prisma.$executeRawUnsafe(`UPDATE labeled_warehouse_images SET "${stage}Status" = 'FAILED',
          "${stage}Error" = 'Worker lease expired after final attempt', "${stage}ClaimToken" = NULL,
          "${stage}LeaseUntil" = NULL, "${stage}NextAttemptAt" = NULL
          WHERE "${stage}Status" = 'RUNNING' AND "${stage}LeaseUntil" < now() AND "${stage}Attempts" >= $1`, MAX_ATTEMPTS);
        const token = randomUUID();
        return this.prisma.$queryRawUnsafe(`WITH active AS MATERIALIZED (
            SELECT url, bool_or(visibility) AS visible FROM (${refs}
              WHERE ($3::integer IS NULL OR w.id = $3)) r GROUP BY url
          ), picked AS (
            SELECT l.id FROM labeled_warehouse_images l JOIN active a ON a.url = l."imageUrl"
            WHERE ${missing[stage]} AND l."${stage}Attempts" < $4 AND (
              (l."${stage}Status" IN ('PENDING','FAILED') AND
                (l."${stage}NextAttemptAt" IS NULL OR l."${stage}NextAttemptAt" <= now())) OR
              (l."${stage}Status" = 'RUNNING' AND l."${stage}LeaseUntil" < now())
            ) ORDER BY a.visible DESC NULLS LAST, l."${stage}Attempts", l.id
            LIMIT $1 FOR UPDATE OF l SKIP LOCKED
          ) UPDATE labeled_warehouse_images l SET "${stage}Status" = 'RUNNING',
            "${stage}ClaimToken" = $2, "${stage}LeaseUntil" = now() + interval '5 minutes',
            "${stage}Attempts" = l."${stage}Attempts" + 1
          FROM picked WHERE l.id = picked.id RETURNING l.id, l."warehouseId", l."imageUrl",
            l."${stage}ClaimToken", l."${stage}Attempts", l."webpObjectKey", l."webpVersion"`, limit, token, warehouseId, MAX_ATTEMPTS);
    }

    async complete(stage, row, result) {
        stageName(stage);
        const token = row[`${stage}ClaimToken`];
        let assignments;
        if (stage === 'label') assignments = `classification = ($3::jsonb->>'classification')::"ImageClass",
          description = $3::jsonb->>'description', model = $3::jsonb->>'model',
          confidence = ($3::jsonb->>'confidence')::double precision, "labelledAt" = now(),
          "documentKind" = ($3::jsonb->>'documentKind')::"DocumentKind",
          "documentStatus" = CASE WHEN $3::jsonb->>'classification' = 'DOCUMENT' AND $3::jsonb->>'documentKind' IS NULL
            THEN 'PENDING' ELSE 'READY' END`;
        else if (stage === 'document') assignments = `"documentKind" = ($3::jsonb->>'documentKind')::"DocumentKind"`;
        else assignments = `"storageBucket" = $3::jsonb->>'storageBucket',
          "originalObjectKey" = $3::jsonb->>'originalObjectKey', "webpUrl" = $3::jsonb->>'webpUrl',
          "webpObjectKey" = $3::jsonb->>'webpObjectKey', "webpBytes" = ($3::jsonb->>'webpBytes')::bigint,
          "webpAt" = ($3::jsonb->>'webpAt')::timestamptz, "webpCheckedAt" = now(),
          "webpVersion" = $3::jsonb->>'webpVersion'`;
        return this.prisma.$executeRawUnsafe(`UPDATE labeled_warehouse_images SET ${assignments},
          "${stage}Status" = 'READY', "${stage}Error" = NULL, "${stage}NextAttemptAt" = NULL,
          "${stage}ClaimToken" = NULL, "${stage}LeaseUntil" = NULL
          WHERE id = $1 AND "${stage}ClaimToken" = $2 AND "${stage}LeaseUntil" > now() AND "imageUrl" = $4`,
        row.id, token, JSON.stringify(result), row.imageUrl);
    }

    async fail(stage, row, reason, { unsupported = false, deferred = false } = {}) {
        stageName(stage);
        const attempts = row[`${stage}Attempts`];
        const next = deferred ? null : attempts >= MAX_ATTEMPTS || unsupported ? null
            : new Date(Date.now() + Math.min(24 * 60, 5 * 2 ** (attempts - 1)) * 60_000);
        return this.prisma.$executeRawUnsafe(`UPDATE labeled_warehouse_images SET
          "${stage}Status" = $3, "${stage}Error" = $4, "${stage}NextAttemptAt" = $5::timestamptz,
          "${stage}Attempts" = GREATEST(0, "${stage}Attempts" - $6),
          "${stage}ClaimToken" = NULL, "${stage}LeaseUntil" = NULL
          WHERE id = $1 AND "${stage}ClaimToken" = $2 AND "${stage}LeaseUntil" > now() AND "imageUrl" = $7`,
        row.id, row[`${stage}ClaimToken`], deferred ? 'PENDING' : unsupported ? 'UNSUPPORTED' : 'FAILED',
        deferred ? null : String(reason).slice(0, 500), next, deferred ? 1 : 0, row.imageUrl);
    }

    async backlog(stage) {
        stageName(stage);
        const rows = await this.prisma.$queryRawUnsafe(`SELECT l."${stage}Status" AS status, count(*)::int AS count
          FROM labeled_warehouse_images l WHERE ${missing[stage]}
          AND EXISTS (SELECT 1 FROM (${refs}) r WHERE r.url = l."imageUrl") GROUP BY l."${stage}Status"`);
        return Object.fromEntries(rows.map(row => [row.status, row.count]));
    }

    async rowsForWarehouses(ids) {
        if (!ids.length) return [];
        return this.prisma.$queryRawUnsafe(`SELECT w.id AS "warehouseId", u.url AS "originalUrl", ${columns}
          FROM "Warehouse" w CROSS JOIN LATERAL
            unnest(public.wareongo_image_urls(w.media::jsonb, w.photos)) WITH ORDINALITY u(url, ord)
          LEFT JOIN labeled_warehouse_images l ON l."imageUrl" = u.url
          WHERE w.id IN (SELECT value::int FROM jsonb_array_elements_text($1::jsonb)) ORDER BY w.id, u.ord`, JSON.stringify(ids));
    }

    async readImages(warehouses) {
        const urls = [...new Set(warehouses.flatMap(imageUrls))];
        const rows = urls.length ? await this.prisma.$queryRawUnsafe(`SELECT ${columns} FROM labeled_warehouse_images l
          WHERE l."imageUrl" IN (SELECT jsonb_array_elements_text($1::jsonb))`, JSON.stringify(urls)) : [];
        const byUrl = new Map(rows.map(row => [row.imageUrl, row]));
        return new Map(warehouses.map(w => [w.id, imagesForWarehouse(w, byUrl)]));
    }

    async readWebsiteImageWarehouseIds() {
        try {
            // Check each referenced image once, even when several warehouses
            // share it. Fetch only approval metadata, never full galleries.
            // SQL narrows candidates; the gallery's gate makes the decision.
            const rows = await this.prisma.$queryRawUnsafe(`SELECT
              array_agg(DISTINCT r."warehouseId") AS "warehouseIds", l.classification, l."imageUrl", l."webpUrl",
              l."websiteStatus", l."websiteDecision", l."websiteQualityTier", l."websiteAssessedAt", l."websiteOverride",
              CASE WHEN jsonb_typeof(l."websiteAssessment") = 'object' THEN
                l."websiteAssessment" - 'batchReview' - 'evidence' - 'decisionReason' - 'qualityReason'
              END AS "websiteAssessment"
              FROM (${refs} WHERE w.visibility = true) r
              JOIN labeled_warehouse_images l ON l."imageUrl" = r.url
              WHERE l."websiteStatus" = 'READY' AND l.classification IN ('INDOOR', 'OUTDOOR')
                AND (l."websiteDecision" = 'ALLOW' OR l."websiteOverride" IS NOT NULL)
              GROUP BY l.id`);
            const ids = new Set();
            for (const row of rows) {
                if (hasWebsiteImages([row])) for (const id of row.warehouseIds) ids.add(id);
            }
            return [...ids].sort((a, b) => a - b);
        } catch (error) {
            console.error('Website image ranking unavailable', { code: error.code || error.name });
            return null;
        }
    }

    async readWebsiteImages(ids) {
        const galleries = new Map(ids.map(id => [id, []]));
        if (!ids.length) return galleries;
        try {
            // Membership and approval are fresh even for a cached listing page.
            // Resolve shared URLs from current media, never the row's first owner.
            const rows = await this.prisma.$queryRawUnsafe(`SELECT w.id AS "warehouseId", ${columns},
              l."websiteStatus", l."websiteDecision", l."websiteQualityTier", l."websiteAssessedAt", l."websiteOverride",
              CASE WHEN jsonb_typeof(l."websiteAssessment") = 'object' THEN
                l."websiteAssessment" - 'batchReview' - 'evidence' - 'decisionReason' - 'qualityReason'
              END AS "websiteAssessment"
              FROM "Warehouse" w CROSS JOIN LATERAL
                unnest(public.wareongo_image_urls(w.media::jsonb, w.photos)) WITH ORDINALITY u(url, ord)
              LEFT JOIN labeled_warehouse_images l ON l."imageUrl" = u.url
              WHERE w.visibility = true AND w.id IN (SELECT value::int FROM jsonb_array_elements_text($1::jsonb))
              ORDER BY w.id, u.ord`, JSON.stringify(ids));
            for (const row of rows) galleries.get(row.warehouseId)?.push(row);
            return new Map([...galleries].map(([id,images]) => [id,selectWebsiteImages(images)]));
        } catch (error) {
            console.error('Website image approvals unavailable; returning empty galleries', { code: error.code || error.name });
            return new Map(ids.map(id => [id, []]));
        }
    }
}

// The warehouse write has already committed. Registration failures are repaired
// by reconciliation; they must not tell a submitter their accepted write failed.
async function registerWarehouseImages(prisma, warehouseId) {
    try { await new ImagePipelineRepository(prisma).register(warehouseId); }
    catch { console.error('Image registration deferred to reconciliation', { warehouseId }); }
}

module.exports = { ImagePipelineRepository, registerWarehouseImages, MAX_ATTEMPTS };
