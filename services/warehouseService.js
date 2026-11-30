import { createHash } from 'node:crypto';
import pipeline from './imagePipelineRepository.cjs';
import gallery from './websiteImageGallery.cjs';
import prisma from '../models/prismaClient.js';
import redisService from './redisService.js';
import { readWarehouseQuery, warehouseQueries } from './warehouseListingQuery.js';

// Blur coordinates to 2 decimal places (~1.1 km) — enough to place a listing
// in its micro-market without revealing the exact plot.
const roundCoord = (value) =>
  typeof value === 'number' ? Math.round(value * 100) / 100 : null;

const IMAGE_BUCKET_KEY = 'warehouses:v10-images-first:buckets';
const IMAGE_BUCKET_TTL = 30;
export class WarehouseRankingUnavailableError extends Error {}

class WarehouseService {
  imageBucketsInFlight = null;
  freshImageBucketsInFlight = null;
  imageBucketGeneration = 0;

  async readImageBuckets({ bypassCache }) {
    const generation = this.imageBucketGeneration;
    const read = async () => {
      if (!bypassCache) {
        try {
          const cached = await redisService.get(IMAGE_BUCKET_KEY);
          if (cached) {
            const ids = JSON.parse(cached);
            if (Array.isArray(ids) && ids.every((id, i) => Number.isInteger(id) && id > 0
              && id <= 2147483647 && (i === 0 || id > ids[i - 1]))) return ids;
          }
        } catch { /* A cache failure must not prevent a fresh ranking read. */ }
      }
      const ids = await new pipeline.ImagePipelineRepository(prisma).readWebsiteImageWarehouseIds();
      if (ids === null) throw new WarehouseRankingUnavailableError('Warehouse ranking is temporarily unavailable');
      if (!bypassCache && generation === this.imageBucketGeneration) {
        try { await redisService.setEx(IMAGE_BUCKET_KEY, IMAGE_BUCKET_TTL, JSON.stringify(ids)); }
        catch { /* Ranking remains usable without Redis. */ }
      }
      return ids;
    };
    // Share simultaneous scans, but keep fresh builds separate from reads that
    // can use Redis. Completed fresh results are never retained or cached.
    const slot = bypassCache ? 'freshImageBucketsInFlight' : 'imageBucketsInFlight';
    if (!this[slot]) {
      const pending = read().finally(() => {
        if (this[slot] === pending) this[slot] = null;
      });
      this[slot] = pending;
    }
    return this[slot];
  }

  async getWarehouses(input = {}, requestedPage = 1, requestedSize = 10, { bypassCache = false } = {}) {
    const query = readWarehouseQuery(input, requestedPage, requestedSize);
    const { filters, page, pageSize } = query;
    // Catalogue walks use stable ID order. Visitor ranking has a short shared
    // cache; actual gallery approvals are always read fresh below.
    const imageWarehouseIds = filters.sort === 'id' ? []
      : await this.readImageBuckets({ bypassCache });
    const imageBuckets = createHash('sha256').update(JSON.stringify(imageWarehouseIds)).digest('hex');
    // Cache listing fields only, with a separate entry for each bucket state.
    const cacheKey = `warehouses:v10-images-first:page:${page}:size:${pageSize}:filters:${JSON.stringify(filters)}:images:${imageBuckets}`;

    // Try to get data from Redis cache first
    if (!bypassCache) {
      try {
        const cachedData = await redisService.get(cacheKey);
        if (cachedData) {
          console.log(`Cache HIT for key: ${cacheKey}`);
          return this.withWebsiteImages(JSON.parse(cachedData));
        }
      } catch (cacheError) {
        console.log('Cache read error:', cacheError);
        // Continue with database query if cache fails
      }
    }

    console.log(`Cache ${bypassCache ? 'BYPASS' : 'MISS'} for key: ${cacheKey}`);

    const { rows, count } = warehouseQueries(query, imageWarehouseIds ?? []);
    // Count and page observe one snapshot, including if a listing is updated
    // between these reads. Both filter before LIMIT/OFFSET in PostgreSQL.
    const [warehouses, [{ total: totalWarehouses }]] = await prisma.$transaction([
      prisma.$queryRaw(rows), prisma.$queryRaw(count),
    ], { isolationLevel: 'RepeatableRead' });

    const formattedWarehouses = warehouses.map(w => {
      return {
        id: w.id,
        address: w.address,
        city: w.city,
        state: w.state,
        // Match Prisma's scalar-list decoding for older null array columns.
        totalSpaceSqft: w.totalSpaceSqft ?? [],
        clearHeightFt: w.clearHeightFt,
        compliances: w.compliances,
        otherSpecifications: w.otherSpecifications,
        ratePerSqft: w.ratePerSqft,
        warehouseType: w.warehouseType,
        zone: w.zone,
        numberOfDocks: w.numberOfDocks,
        flooringType: w.flooringType,
        // Locality tags (String[]). Emitted raw — the frontend decides which
        // values are page-worthy (see src/loaders/locationLoader.ts).
        micromarket: Array.isArray(w.micromarket) ? w.micromarket : [],
        // Prisma @updatedAt (status_updated_at) — exposed as updatedAt so the
        // sitemap can emit honest <lastmod> values.
        updatedAt: w.statusUpdatedAt,
        // Coordinates blurred to 2 decimals (~1.1 km) — micro-market without
        // the exact plot.
        latitude: roundCoord(w.warehouseData?.latitude),
        longitude: roundCoord(w.warehouseData?.longitude),
        fireNocAvailable: w.warehouseData?.fireNocAvailable,
        fireSafetyMeasures: w.warehouseData?.fireSafetyMeasures,
      };
    });

    const totalPages = Math.ceil(totalWarehouses / pageSize);

    const responseData = {
      data: formattedWarehouses,
      pagination: {
        totalItems: totalWarehouses,
        totalPages,
        currentPage: page,
        pageSize,
      },
    };

    // Cache the result
    if (!bypassCache) {
      try {
        const cacheTTL = parseInt(process.env.CACHE_TTL) || 300;
        await redisService.setEx(cacheKey, cacheTTL, JSON.stringify(responseData));
        console.log(`Cached data with key: ${cacheKey} for ${cacheTTL} seconds`);
      } catch (cacheError) {
        console.log('Cache write error:', cacheError);
      }
    }

    return this.withWebsiteImages(responseData);
  }

  async withWebsiteImages(responseData) {
    // Cached bucket membership controls ordering, never permission to show a
    // photo. New approvals and removals must also affect the second bucket.
    const imageMap = await new pipeline.ImagePipelineRepository(prisma).readWebsiteImages(
      responseData.data.map(w => w.id));
    return { ...responseData,
      data: responseData.data.map(w => ({ ...w, ...gallery.publicImageFields(imageMap.get(w.id)) })) };
  }

  async clearWarehouseCache() {
    // A pre-invalidation scan must not refill the cleared bucket cache later.
    this.imageBucketGeneration++;
    this.imageBucketsInFlight = null;
    this.freshImageBucketsInFlight = null;
    const stream = await redisService.scanIterator({
      TYPE: 'string',
      MATCH: 'warehouses:*',
      COUNT: 100
    });

    const keys = [];
    // node-redis v5 scanIterator yields batches (arrays of keys) per iteration;
    // v4 yielded single keys. Handle both shapes.
    for await (const batch of stream) {
      keys.push(...(Array.isArray(batch) ? batch : [batch]));
    }

    if (keys.length > 0) {
      await redisService.del(keys);
      console.log(`Cleared ${keys.length} cache entries using SCAN`);
      return {
        message: 'Cache cleared successfully',
        clearedKeys: keys.length
      };
    } else {
      return {
        message: 'No cache entries found to clear'
      };
    }
  }
}

export default new WarehouseService();
