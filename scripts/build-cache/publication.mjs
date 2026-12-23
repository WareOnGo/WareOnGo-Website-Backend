import pipeline from '../../services/imagePipelineRepository.cjs';
import { BuildRejection, CMS_PATHS, documentHash, validateManifest } from './contract.mjs';
import { latestGenerationId } from './store.mjs';

// A routine inventory rollover is safe. But once a newer CMS publication
// exists, finishing an older build must not restore removed or edited pages.
async function checkCmsRollover(tx, id, documents) {
  const latest = await latestGenerationId(tx);
  if (id === latest) return;
  const keys = CMS_PATHS.map(path => 'endpoint' + path);
  const published = await tx.$queryRaw`SELECT key, payload FROM public.wog_website_build_documents
    WHERE generation_id = ${latest}::uuid AND key = ANY(${keys}::text[])`;
  const pinned = documents.filter(doc => keys.includes(doc.key));
  if (documentHash(published) !== documentHash(pinned)) {
    throw new BuildRejection('a newer generation changed published CMS content');
  }
}

// New listings, approvals and WebP conversions need not invalidate an older
// build. Every URL *already selected* must still belong to its approved photo.
function validImages(row, current) {
  const { images, photos, photosWebp } = row;
  return Array.isArray(images) && Array.isArray(photos) && Array.isArray(photosWebp)
    && images.length === photos.length && images.length === photosWebp.length
    && images.every((photo, i) => photo.originalUrl === photos[i]
      && photo.webpUrl === photosWebp[i] && photo.displayUrl === (photo.webpUrl || photo.originalUrl)
      && current.some(live => live.id === photo.id && live.originalUrl === photo.originalUrl
        && (!photo.webpUrl || photo.webpUrl === live.webpUrl)
        && (!photo.jpegUrl || photo.jpegUrl === live.jpegUrl)));
}

// Called after downloadDataset has checked the immutable SQL payload. Re-read
// membership AND approvals from the primary in the same read-only snapshot.
export async function assertPublishable(db, { manifest, documents }) {
  if (manifest.purpose !== 'website-build') throw new Error('Unexpected generation purpose');
  const rows = documents.filter(doc => doc.key.startsWith('warehouse/')).map(doc => doc.payload);
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '60s'`;
    await checkCmsRollover(tx, manifest.id, documents);
    const ids = rows.map(({ listing }) => listing.id);
    const visible = await tx.warehouse.findMany({
      where: { id: { in: ids }, visibility: true }, select: { id: true, indexed: true },
    });
    const byId = new Map(visible.map(w => [w.id, w]));
    if (rows.some(({ listing }) => !byId.has(listing.id)
      || (listing.indexed && byId.get(listing.id).indexed === false))) {
      throw new BuildRejection('warehouse hidden, removed or deindexed');
    }
    const current = await new pipeline.ImagePipelineRepository(tx).readWebsiteApprovals(ids);
    for (const { listing, detail } of rows) {
      const approved = current.get(listing.id);
      if (!validImages(listing, approved) || !validImages(detail, approved)) {
        throw new BuildRejection('photo no longer approved or available');
      }
    }
  }, { isolationLevel: 'RepeatableRead', timeout: 90_000, maxWait: 10_000 });
  validateManifest(manifest);
}
