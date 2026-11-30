const { serializeImage } = require('./imageContract.cjs');

const POLICY_VERSION = 'approved-4-8-v1';
const TIERS = ['T1', 'T2', 'T3', 'UNUSABLE'];
const ASSESSMENT_VERSIONS = new Set(['website-approval-luna-v1', 'website-approval-sol-batch-v1']);
const SCENES = ['INDOOR', 'OUTDOOR'];
const OVERVIEWS = new Set(['INTERIOR_OVERVIEW', 'EXTERIOR_FACADE', 'LOADING_DOCK', 'YARD', 'LAND']);

// Match the website's isWarehouseImageUrl. Approved originals can still be
// HEIC/TIFF or otherwise unsuitable for a browser until a WebP is available.
function isWebsiteImageUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
        const url = new URL(value.trim());
        if (!['https:', 'http:'].includes(url.protocol)) return false;
        const path = decodeURIComponent(url.pathname);
        if (/\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(path)) return true;
        if (/\.[^/.]+$/.test(path)) return false;
        return ['media.wareongo.com', 'r2.dev', 'cloudinary.com', 'imgur.com', 'amazonaws.com',
            'googleusercontent.com', 'imagekit.io', 'picsum.photos', 'unsplash.com']
            .some(host => url.hostname === host || url.hostname.endsWith('.' + host));
    } catch { return false; }
}

function candidate(row, order) {
    const a = row.websiteAssessment;
    if (row.websiteStatus !== 'READY' || !row.websiteAssessedAt || !a
        || !ASSESSMENT_VERSIONS.has(a.version) || typeof a.model !== 'string' || !a.model.trim()
        || typeof a.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sourceSha256)
        || !SCENES.includes(row.classification) || !SCENES.includes(a.scene)
        || !Number.isFinite(a.sourceWidth) || !Number.isFinite(a.sourceHeight)
        || !(a.sourceWidth > 0 && a.sourceHeight > 0)) return null;

    let decision = row.websiteDecision, tier = row.websiteQualityTier;
    if (row.websiteOverride != null) {
        const override = row.websiteOverride;
        // Only trusted staff writers populate this field. An approval must be
        // bound to the assessed original; malformed/stale overrides withhold it.
        if (override.sourceSha256 !== a.sourceSha256 || typeof override.reviewedBy !== 'string' || !override.reviewedBy.trim()
            || typeof override.reviewedAt !== 'string' || !Number.isFinite(Date.parse(override.reviewedAt))
            || typeof override.reason !== 'string' || !override.reason.trim()
            || !['ALLOW','BLOCK','REVIEW'].includes(override.decision)) return null;
        decision = override.decision;
        tier = override.qualityTier ?? tier;
    } else if (a.decision !== decision || a.qualityTier !== tier || !Array.isArray(a.reasons) || a.reasons.length) return null;
    if (decision !== 'ALLOW' || !TIERS.slice(0,3).includes(tier)) return null;
    const image = serializeImage(row.imageUrl, row);
    if (!isWebsiteImageUrl(image.webpUrl) && !isWebsiteImageUrl(image.originalUrl)) return null;

    const modelTier = TIERS.includes(a.modelQualityTier) ? a.modelQualityTier : tier;
    const longest = Math.max(a.sourceWidth, a.sourceHeight);
    const ceiling = longest < 640 ? 'T3' : longest < 960 ? 'T2' : 'T1';
    if (TIERS.indexOf(tier) < TIERS.indexOf(ceiling)) tier = ceiling;
    const overview = OVERVIEWS.has(a.view);
    return { row, order, tier, modelTier, scene: row.classification, view: a.view,
        hash: a.sourceSha256, overview,
        cover: a.coverSuitable === true && overview && Math.min(a.sourceWidth, a.sourceHeight * 16 / 9) >= 640 };
}

// With the default gallery bounds, even one eligible T3 photo is displayed.
// Listing buckets must use this same approval gate, including staff overrides.
function hasWebsiteImages(rows) {
    return rows.some((row, order) => candidate(row, order) !== null);
}

// Approval is a hard gate; photographic quality controls only eligible images.
// Existing scene labels drive the split. The new model's scene cannot relabel
// an image or turn a document into a gallery photo.
function selectWebsiteImages(rows, { minimum = 4, maximum = 8 } = {}) {
    if (!Number.isInteger(minimum) || !Number.isInteger(maximum) || minimum < 0 || maximum < minimum) throw new Error('Invalid gallery bounds');
    const rank = (a,b) => TIERS.indexOf(a.tier)-TIERS.indexOf(b.tier);
    const seen = new Set();
    const candidates = rows.map(candidate).filter(Boolean)
        .sort((a,b) => rank(a,b) || Number(b.cover)-Number(a.cover) || a.order-b.order)
        .filter(item => { if (seen.has(item.hash)) return false; seen.add(item.hash); return true; });
    const pools = Object.fromEntries(SCENES.map(scene => [scene, candidates.filter(c => c.scene === scene && c.tier !== 'T3')]));
    const total = Math.min(maximum, pools.INDOOR.length + pools.OUTDOOR.length);
    const quota = { INDOOR: Math.min(Math.ceil(total/2), pools.INDOOR.length), OUTDOOR: Math.min(Math.floor(total/2), pools.OUTDOOR.length) };
    let remaining = total - quota.INDOOR - quota.OUTDOOR;
    for (const scene of SCENES) { const extra = Math.min(remaining,pools[scene].length-quota[scene]); quota[scene]+=extra; remaining-=extra; }
    const picked = [];
    while (picked.length < total) for (const scene of SCENES) if (quota[scene] > 0) {
        const views = new Set(picked.map(item => item.view));
        pools[scene].sort((a,b) => rank(a,b) || Number(views.has(a.view))-Number(views.has(b.view))
            || Number(b.cover)-Number(a.cover) || Number(b.overview)-Number(a.overview) || a.order-b.order);
        picked.push(pools[scene].shift()); quota[scene]--;
    }
    const weak = candidates.filter(c => c.tier === 'T3');
    while (weak.length && picked.length < minimum) {
        const counts = { INDOOR:0, OUTDOOR:0 }; for (const c of picked) counts[c.scene]++;
        weak.sort((a,b) => TIERS.indexOf(a.modelTier)-TIERS.indexOf(b.modelTier)
            || counts[a.scene]-counts[b.scene] || Number(b.overview)-Number(a.overview) || a.order-b.order);
        picked.push(weak.shift());
    }
    const cover = [...picked].sort((a,b) => Number(b.cover)-Number(a.cover)
        || Number(b.overview)-Number(a.overview) || rank(a,b) || a.order-b.order)[0];
    const ordered = cover ? [cover,...picked.filter(c => c !== cover)] : [];
    return ordered.map(publicImage);
}

// The shared contract plus what the website needs to pick a showcase photo
// across galleries: the effective tier (after the resolution ceiling), the
// computed cover flag, and the assessed source size. Additive; the shared
// serializer and the selection above are untouched.
const QUALITY_FIELDS = ['qualityTier', 'coverSuitable', 'width', 'height'];
function publicImage({ row, tier, cover }) {
    return { ...serializeImage(row.imageUrl,row), qualityTier: tier, coverSuitable: cover,
        width: row.websiteAssessment.sourceWidth, height: row.websiteAssessment.sourceHeight };
}

// `images` stays exactly the shared serializer's contract, which the dashboard
// compares against; the website-only quality fields travel in `imageQuality`,
// aligned by position like `photos` and `photosWebp`.
function publicImageFields(selected = []) {
    const images = selected.map(image => Object.fromEntries(Object.entries(image).filter(([key]) => !QUALITY_FIELDS.includes(key))));
    return { images, photos: images.map(image => image.originalUrl), photosWebp: images.map(image => image.webpUrl),
        imageQuality: selected.map(image => Object.fromEntries(QUALITY_FIELDS.map(key => [key, image[key] ?? null]))) };
}

module.exports = { POLICY_VERSION, selectWebsiteImages, publicImageFields, hasWebsiteImages };
