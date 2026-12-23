import { DETAIL_SELECT, SPECIFICATIONS_SELECT, formatWarehouseDetail, formatWarehouseSpecifications } from '../services/warehousePublicFields.js';
import pipeline from '../services/imagePipelineRepository.cjs';
import gallery from '../services/websiteImageGallery.cjs';
import { requestCacheOptions } from '../utils/requestCacheOptions.js';
import prisma from '../models/prismaClient.js';
import { sanitizeForJSON } from '../utils/serialize.js';
import warehouseService from '../services/warehouseService.js';
import { WarehouseQueryError } from '../services/warehouseListingQuery.js';

export async function getWarehouses(req, res) {
  try {
    // Pagination
    const page = req.query.page ?? 1;
    const pageSize = req.query.pageSize ?? 10;

    // Extract filters from query parameters
    const filters = {
      maxId: req.query.maxId,
      city: req.query.city,
      state: req.query.state,
      micromarket: req.query.micromarket,
      locationMatch: req.query.locationMatch,
      warehouseType: req.query.warehouseType,
      zone: req.query.zone,
      contactPerson: req.query.contactPerson,
      compliances: req.query.compliances,
      address: req.query.address,
      minBudget: req.query.minBudget,
      maxBudget: req.query.maxBudget,
      minClearHeight: req.query.minClearHeight,
      maxClearHeight: req.query.maxClearHeight,
      minSpace: req.query.minSpace,
      maxSpace: req.query.maxSpace,
      spaceRanges: req.query.spaceRanges,
      fireNocAvailable: req.query.fireNocAvailable,
      hasCoordinates: req.query.hasCoordinates
    };

    const cacheOptions = requestCacheOptions(req, res);
    const result = await warehouseService.getWarehouses(filters, page, pageSize, cacheOptions);
    // SSG builds must not silently succeed against an older backend that
    // ignores native filters or the build's maximum warehouse ID.
    res.set('X-Wareongo-Listing-Filters', '3');
    res.set('X-Wareongo-Image-Policy', gallery.POLICY_VERSION);
    if (!cacheOptions.bypassCache) res.set('Cache-Control', 'no-cache');
    res.status(200).json(result);
  } catch (error) {
    if (error instanceof WarehouseQueryError) return res.status(400).json({ error: error.message });
    console.error('Error fetching warehouses:', error);
    res.status(500).json({ error: 'An error occurred while fetching warehouses.' });
  }
}

export async function clearWarehouseCache(req, res) {
  try {
    const result = await warehouseService.clearWarehouseCache();
    res.status(200).json(result);
  } catch (error) {
    console.error('Error clearing cache:', error);
    res.status(500).json({ error: 'Failed to clear cache' });
  }
}

export async function getWarehouseSpecifications(req, res) {
  try {
    const { id } = req.params;

    if (!id || isNaN(parseInt(id))) {
      return res.status(400).json({ error: 'Invalid warehouse ID format' });
    }

    const warehouseId = parseInt(id);

    // Explicit select whitelist — sensitive columns (owner/contact details,
    // latitude/longitude, googleLocation, embedding, internal commercials like
    // negotiated_rent) are never selected, so they can't leak via this endpoint.
    const warehouse = await prisma.warehouse.findUnique({
      where: {
        id: warehouseId,
        visibility: true,
      },
      select: SPECIFICATIONS_SELECT,
    });

    if (!warehouse) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    const response = formatWarehouseSpecifications(warehouse);

    res.status(200).json(sanitizeForJSON(response));
  } catch (error) {
    console.error('Error fetching warehouse specifications:', error);
    res.status(500).json({ error: 'An error occurred while fetching warehouse specifications' });
  }
}

export async function getWarehouseById(req, res) {
  try {
    const { id } = req.params;

    // Validate warehouse ID parameter
    if (!id || isNaN(parseInt(id))) {
      return res.status(400).json({ error: 'Invalid warehouse ID format' });
    }

    const warehouseId = parseInt(id);

    // Check if Prisma warehouse model is available
    if (!prisma.warehouse) {
      console.error('Prisma client does not have `warehouse` model. Did you run `prisma generate`?');
      return res.status(500).json({ error: 'Server misconfiguration: warehouse model not available' });
    }

    // Query database for warehouse with related WarehouseData (only visible
    // warehouses). Strict select whitelist — owner/contact columns and other
    // sensitive fields are never fetched from the DB, not just omitted from
    // the response.
    const warehouse = await prisma.warehouse.findUnique({
      where: {
        id: warehouseId,
        visibility: true
      },
      select: DETAIL_SELECT
    });

    // Handle warehouse not found or not visible
    if (!warehouse) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    const imageMap = await new pipeline.ImagePipelineRepository(prisma).readWebsiteImages([warehouse.id]);

    // Format response with parsed photos and related data (excluding contact info for privacy)
    const response = formatWarehouseDetail(warehouse, imageMap.get(warehouse.id));

    res.set('X-Wareongo-Image-Policy', gallery.POLICY_VERSION);
    res.set('Cache-Control', 'no-cache');
    res.status(200).json(sanitizeForJSON(response));
  } catch (error) {
    console.error('Error fetching warehouse details:', error);
    res.status(500).json({ error: 'An error occurred while fetching warehouse details' });
  }
}
