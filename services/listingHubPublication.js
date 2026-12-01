import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('../config/listing-hubs.json', import.meta.url), 'utf8'));

/** Retired pages retain their warehouse tags and filter choices. */
export const isRetiredListingHub = path => Object.hasOwn(config.redirects, path);
