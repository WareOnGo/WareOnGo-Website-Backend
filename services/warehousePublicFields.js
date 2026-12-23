// One public-field contract for HTTP reads and offline build projections.
import gallery from './websiteImageGallery.cjs';
import { publicWarehouseCopy, warehouseContentUpdatedAt } from './warehouseCopy.js';
const roundCoord = value => typeof value === 'number' ? Math.round(value * 100) / 100 : null;

export const SPECIFICATIONS_SELECT = {
  id: true,
  // Site
  land_parcel_size: true,
  builtup_area: true,
  carpet_area: true,
  setbackArea: true,
  distance_from_highway: true,
  nearest_transport: true,
  ccRoads: true,
  wallAndSecurityRoom: true,
  // Structure
  plinthHeightFt: true,
  centreHeight: true,
  flooringType: true,
  floorStrengthPerSqm: true,
  // Docking
  gateSizeFt: true,
  dockApronLengthFt: true,
  dockDimension: true,
  dockPlatformType: true,
  canopyType: true,
  otherDockingSpecs: true,
  // Utilities & interiors
  ventilationType: true,
  ventilationAirChangesPerDay: true,
  insulationPresent: true,
  insulationType: true,
  lightingDetails: true,
  washroom_count: true,
  // Fire & compliance
  fire_exits: true,
  fire_compliance_cert_type: true,
  // Verification badge
  wogVerified: true,
  // Related spec table (1:1) — same whitelist principle; latitude,
  // longitude and embedding are deliberately not selected.
  warehouseData: {
    select: {
      fireNocAvailable: true,
      fireSafetyMeasures: true,
      landType: true,
      approachRoadWidth: true,
      dimensions: true,
      parkingDockingSpace: true,
      pollutionZone: true,
      powerKva: true,
      vaastuCompliance: true,
    },
  },
};

export const DETAIL_SELECT = {
  id: true,
  address: true,
  numberOfDocks: true,
  totalSpaceSqft: true,
  clearHeightFt: true,
  city: true,
  state: true,
  postalCode: true,
  warehouseType: true,
  zone: true,
  compliances: true,
  otherSpecifications: true,
  ratePerSqft: true,
  createdAt: true,
  statusUpdatedAt: true,
  indexed: true,
  ldp_copy: true,
  warehouseData: {
    select: {
      fireNocAvailable: true,
      fireSafetyMeasures: true,
      latitude: true,
      longitude: true,
    }
  }
};

export function formatWarehouseListing(w) {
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
    // Include imported copy in sitemap freshness without editing source facts.
    updatedAt: warehouseContentUpdatedAt(w.statusUpdatedAt, w.copyGeneratedAt),
    // false: leave the page out of the sitemap. Missing (older rows/fixtures) is indexed.
    indexed: w.indexed !== false,
    // Coordinates blurred to 2 decimals (~1.1 km) — micro-market without
    // the exact plot.
    latitude: roundCoord(w.warehouseData?.latitude),
    longitude: roundCoord(w.warehouseData?.longitude),
    fireNocAvailable: w.warehouseData?.fireNocAvailable,
    fireSafetyMeasures: w.warehouseData?.fireSafetyMeasures,
  };
}

export function formatWarehouseDetail(warehouse, images) {
  return {
    id: warehouse.id,
    address: warehouse.address,
    numberOfDocks: warehouse.numberOfDocks,
    totalSpaceSqft: warehouse.totalSpaceSqft,
    clearHeightFt: warehouse.clearHeightFt,
    city: warehouse.city,
    state: warehouse.state,
    postalCode: warehouse.postalCode,
    ...gallery.publicImageFields(images),
    warehouseType: warehouse.warehouseType,
    zone: warehouse.zone,
    compliances: warehouse.compliances,
    otherSpecifications: warehouse.otherSpecifications,
    ratePerSqft: warehouse.ratePerSqft,
    createdAt: warehouse.createdAt,
    ldp_copy: publicWarehouseCopy(warehouse.ldp_copy),
    // false: the page renders with robots noindex,follow.
    indexed: warehouse.indexed !== false,
    // Use the same content modification date in the detail schema and sitemap.
    updatedAt: warehouseContentUpdatedAt(warehouse.statusUpdatedAt, warehouse.ldp_copy?.generated_at),
    // googleLocation deliberately omitted — exact-pin URL is sensitive and
    // unused by the frontend (the map geocodes from the address instead).
    // Coordinates are rounded to 2 decimals (~1.1 km) so the micro-market is
    // conveyed without exposing the exact plot.
    latitude: roundCoord(warehouse.warehouseData?.latitude),
    longitude: roundCoord(warehouse.warehouseData?.longitude),
    fireNocAvailable: warehouse.warehouseData?.fireNocAvailable || null,
    fireSafetyMeasures: warehouse.warehouseData?.fireSafetyMeasures || null
  };
}

// Select again when formatting combined capture rows: never spread extra fields.
export function selectedFields(row, select) {
  if (!row) return row;
  return Object.fromEntries(Object.entries(select).map(([key, value]) =>
    [key, value === true ? row[key] : selectedFields(row[key], value.select)]));
}
export function formatWarehouseSpecifications(row) {
  const { warehouseData, ...specifications } = selectedFields(row, SPECIFICATIONS_SELECT);
  return { ...specifications, ...(warehouseData ?? {}) };
}
