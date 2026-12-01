import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('../config/listing-hubs.json', import.meta.url), 'utf8'));
export const listingHubRedirects = config.redirects;

/** Retired pages retain their warehouse tags and filter choices. */
export const isRetiredListingHub = path => Object.hasOwn(listingHubRedirects, path);

/** Old filters continue matching while the database rename is being synchronized. */
export const micromarketTagSlugs = slug => ['secunderabad', 'sikandarabad'].includes(slug)
  ? ['secunderabad', 'sikandarabad'] : [slug];
