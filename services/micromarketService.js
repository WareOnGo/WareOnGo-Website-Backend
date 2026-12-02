import prisma from '../models/prismaClient.js';
import redisService from './redisService.js';
import { isRetiredListingHub } from './listingHubPublication.js';

/**
 * The single source of truth for micromarkets: which ones exist, which earn a
 * page, and every figure derived from their inventory.
 *
 * This lived in three places before — the website's route loader, the website's
 * sitemap script, and the CMS — each with its own copy of the parsing rules for
 * free-text rates and clear heights. Three copies of a derivation is three
 * chances to show an editor one median while the site publishes another, which
 * is the worst failure available to this feature. It lives here now because the
 * database is here: everything downstream reads, nothing re-derives.
 *
 * Consumers:
 *   wareongo-website  src/loaders/locationLoader.ts   (renders the pages)
 *   wareongo-website  scripts/lib/locations.mjs       (sitemap + footer links)
 *   wareongo-cms      lib/micromarkets-api.ts         (editor screens)
 */

/** A micromarket needs this many listings before it gets a page of its own. */
export const MICROMARKET_MIN_LISTINGS = 5;

/**
 * Its parent city supplies the {city} URL segment and is the breadcrumb target,
 * so nesting under a near-empty city page helps nobody.
 */
export const PARENT_CITY_MIN_LISTINGS = 6;

export const CITY_ALIASES = {
  bangalore: 'Bengaluru',
  bombay: 'Mumbai',
  calcutta: 'Kolkata',
  madras: 'Chennai',
  gurgaon: 'Gurugram',
  'chhatrapati sambhajinagar / aurangabad': 'Aurangabad',
};

export const titleCase = (s) =>
  s
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

export const canonicalCity = (raw) => {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (!lower) return null;
  return CITY_ALIASES[lower] ?? titleCase(lower);
};

/**
 * States carry no aliases — there is no "Bombay" for Maharashtra — so this is
 * title casing alone. It exists as its own function rather than as a call to
 * titleCase so that the two canonicalisations stay separable if a state ever
 * does need one.
 */
export const canonicalState = (raw) => {
  const value = String(raw ?? '').trim();
  if (!/^[a-zA-Z][a-zA-Z\s&-]{2,79}$/.test(value) || /^(none|null|unknown|not available)$/i.test(value)) return null;
  return titleCase(value.replace(/\s+/g, ' '));
};

export const slugifyCity = (name) => name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

/** Keeps '/' readable as a separator: "Alipur/Budhpur" -> "alipur-budhpur". */
export const slugifyMicromarket = (name) =>
  String(name)
    .toLowerCase()
    .replace(/[\s/]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

/** One state per canonical city, shared by all of its overview pages. */
export function parentStatesFor(listings) {
  const votes = new Map();
  for (const listing of listings) {
    const city = canonicalCity(listing.city);
    const state = canonicalState(listing.state);
    if (!city || !state) continue;
    const states = votes.get(city) ?? new Map();
    states.set(state, (states.get(state) ?? 0) + 1);
    votes.set(city, states);
  }
  return new Map(Array.from(votes, ([city, states]) => [
    city,
    Array.from(states).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
  ]));
}

/** The city column also holds locality fragments ("Sector 78, Badshahpur"). */
export const isRealCityName = (name) => name.length > 2 && !name.includes(',');

/**
 * Some rows carry an unresolved micro_market row id (32 base62 characters) where
 * a name should be, because the tagging tool wrote the foreign key through.
 * Those are not places and must never become pages.
 */
const MICROMARKET_ID_RE = /^[A-Za-z0-9]{32}$/;
export const isNamedMicromarket = (raw) => {
  const v = String(raw ?? '').trim();
  return v.length > 2 && !MICROMARKET_ID_RE.test(v);
};

// ----- derivation -----------------------------------------------------------

/** Leading number out of free text: "8", "8-10", "₹22 / sq ft", "35 ft". */
const firstNumber = (raw) => {
  if (!raw) return null;
  const m = /(\d+(?:\.\d+)?)/.exec(String(raw));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
};

/**
 * The ceiling on a believable per-sq-ft rate.
 *
 * Warehouse rent in this market is tens of rupees a square foot. Above this the
 * cell holds a monthly total or a typo, and the listing contributes no rate
 * rather than a guess.
 *
 * Mirrored as RATE_CEILING in wareongo-website src/services/warehouseAPI.ts,
 * which gates the figure on a listing card the same way. Change both together.
 */
export const RATE_CEILING = 500;

/**
 * A believable per-sq-ft rate out of the free-text column, or null.
 *
 * firstNumber is not enough here, and the failure was live: it reads the "1" out
 * of "1st floor-150 sft, 2nd floor-120 sft" and out of "1,10,000 per month", so
 * nine of the sixty-three micromarkets that earn a page reported a rent range
 * starting at ₹1. The public page only renders that range once an editor
 * publishes content for it, but the CMS shows an editor the computed figure
 * straight away, which is where a ₹1 floor was being read.
 *
 * Ordinals, comma-grouped totals, lakh/crore figures and dates are therefore
 * dropped before the first in-band number is taken. Heights and docks keep
 * using firstNumber — none of these patterns show up in those columns.
 */
export const rateNumber = (raw) => {
  if (!raw) return null;
  const text = String(raw)
    .replace(/\b\d+\s*(?:st|nd|rd|th)\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:lac|lakh|lakhs|lacs|cr|crore|crores)\b/gi, ' ')
    .replace(/\b\d{1,3}(?:,\d{2,3})+\b/g, ' ')
    .replace(/\b\d{1,2}\s*[-/]\s*\d{1,2}\s*[-/]\s*\d{2,4}\b/g, ' ');
  const matches = text.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const m of matches) {
    const n = Number(m);
    if (Number.isFinite(n) && n > 0 && n <= RATE_CEILING) return n;
  }
  return null;
};

/**
 * Land, open plots and build-to-suit sites. They stay in the listing count and
 * in the grid — a tenant looking for a BTS site should find it — and are out of
 * every computed figure, because they have no clear height, no docks and often
 * no rent.
 */
const isUnbuilt = (type) => /\b(land|plot|bts)\b|build[\s-]*to[\s-]*suit/i.test(type ?? '');

const CONSTRUCTION_LABELS = [
  [/peb/i, 'PEB'],
  [/rcc/i, 'RCC'],
  [/cold/i, 'Cold storage'],
  [/shed/i, 'Shed'],
];

const constructionLabel = (raw) => {
  const v = raw?.trim();
  if (!v) return null;
  for (const [re, label] of CONSTRUCTION_LABELS) if (re.test(v)) return label;
  return v;
};

/**
 * Flooring is free text with no controlled vocabulary, so this normalises the
 * spellings that recur and otherwise reports what was typed. Inventing buckets
 * would put a taxonomy on the page the data doesn't support.
 */
const flooringLabel = (raw) => {
  const v = raw?.trim().replace(/\s+/g, ' ');
  if (!v || /^(n\/?a|none|nil|not specified|-+)$/i.test(v)) return null;
  if (/vdf/i.test(v)) return 'VDF';
  if (/fm\s*-?\s*2/i.test(v)) return 'FM2';
  if (/trimix/i.test(v)) return 'Trimix';
  if (/ipc|plain cement/i.test(v)) return 'IPC';
  return v.charAt(0).toUpperCase() + v.slice(1);
};

/** Commercial change-of-land-use, recorded in the free-text compliances column. */
const hasCommercialClu = (compliances) => /\bclu\b|change of land[- ]?use/i.test(compliances ?? '');

const median = (nums) => {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Published min to max with no trimming, so a wide spread reads as wide. */
const spread = (nums) =>
  nums.length === 0
    ? null
    : { min: Math.min(...nums), median: Math.round(median(nums)), max: Math.max(...nums) };

const mix = (labels, denominator, limit) => {
  const counts = new Map();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return Array.from(counts.entries())
    .map(([label, count]) => ({
      label,
      count,
      share: denominator > 0 ? Math.round((count / denominator) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, limit);
};

const firstSize = (sizes) => {
  const first = Array.isArray(sizes) ? sizes[0] : sizes;
  return typeof first === 'number' && first > 100 ? first : null;
};

/**
 * The smallest monthly rent (rate x the card's size) a listing needs to count
 * towards a computed figure. Below it the listing is a shop or a room rather
 * than warehouse stock, and it pulls every rent, size and share towards a
 * market the page is not about. It stays in the listing count and the grid.
 * A listing with no parsed rate or size has no known rent and is not excluded
 * on this ground.
 *
 * Mirrored as MIN_MONTHLY_RENT in wareongo-website src/lib/statListings.ts.
 * Change both together.
 */
export const MIN_MONTHLY_RENT = 70000;

/** Whether a listing counts towards computed figures: built stock not known to rent below MIN_MONTHLY_RENT. */
export const countsInStats = (row) => {
  if (isUnbuilt(row.warehouseType)) return false;
  const rate = rateNumber(row.ratePerSqft);
  const size = firstSize(row.totalSpaceSqft);
  return rate === null || size === null || rate * size >= MIN_MONTHLY_RENT;
};

export function statsFor(rows) {
  const built = rows.filter(countsInStats);
  const flooring = built.map((r) => flooringLabel(r.flooringType)).filter(Boolean);

  return {
    listings: rows.length,
    measured: built.length,
    rent: spread(built.map((r) => rateNumber(r.ratePerSqft)).filter((n) => n !== null)),
    size: spread(built.map((r) => firstSize(r.totalSpaceSqft)).filter((n) => n !== null)),
    clearHeight: spread(built.map((r) => firstNumber(r.clearHeightFt)).filter((n) => n !== null && n > 0)),
    docksMedian: (() => {
      const docks = built.map((r) => firstNumber(r.numberOfDocks)).filter((n) => n !== null && n > 0);
      return docks.length > 0 ? Math.round(median(docks)) : null;
    })(),
    construction: mix(built.map((r) => constructionLabel(r.warehouseType)).filter(Boolean), built.length, 4),
    // Flooring's denominator is the rows that record one, not the whole belt —
    // "16% VDF" would otherwise mean "16% of everything, and no idea about the
    // rest", which is not how it reads on a page.
    flooring: mix(flooring, flooring.length, 3),
    fireNoc: built.filter((r) => r.fireNocAvailable === true).length,
    commercialClu: built.filter((r) => hasCommercialClu(r.compliances)).length,
  };
}

// ----- assembly -------------------------------------------------------------

// Bump on any response-shape change, or cached entries are served against the
// new contract — which is exactly what happened when listingIds was added and
// the old payload kept coming back.
//   v1: first release
//   v2: gained listingIds
//   v3: gained peers
//   v4: rents parsed by rateNumber, so the values themselves move
//   v5: parentState/stateSlug identify overview URLs.
//   v6: peers include their listing path for the shared editorial template.
//   v7: merged pages retire and the duplicate Aurangabad city is canonicalized.
//   v8: listings renting under MIN_MONTHLY_RENT a month leave every computed figure.
const CACHE_KEY = 'micromarkets:v8';
const CACHE_TTL_SECONDS = 600;

class MicromarketService {
  async getMicromarkets({ bypassCache = false } = {}) {
    if (!bypassCache) {
      try {
        const cached = await redisService.get(CACHE_KEY);
        if (cached) return JSON.parse(cached);
      } catch (err) {
        console.log('[micromarkets] cache read failed, computing:', err.message);
      }
    }

    const rows = await prisma.warehouse.findMany({
      where: { visibility: true },
      select: {
        id: true,
        city: true,
        state: true,
        micromarket: true,
        totalSpaceSqft: true,
        clearHeightFt: true,
        compliances: true,
        ratePerSqft: true,
        warehouseType: true,
        numberOfDocks: true,
        flooringType: true,
        warehouseData: { select: { fireNocAvailable: true } },
      },
    });

    const listings = rows.map((r) => ({ ...r, fireNocAvailable: r.warehouseData?.fireNocAvailable ?? null }));
    const parentStates = parentStatesFor(listings);

    // Cities allowed to host a micromarket page, mapped to their page slug.
    const cityTotals = new Map();
    for (const l of listings) {
      const city = canonicalCity(l.city);
      if (city) cityTotals.set(city, (cityTotals.get(city) ?? 0) + 1);
    }
    const hostCities = new Map();
    for (const [city, total] of cityTotals) {
      if (isRealCityName(city) && total >= PARENT_CITY_MIN_LISTINGS) hostCities.set(city, slugifyCity(city));
    }

    // Group by tag. Deduped per listing, so a row tagged with the same locality
    // twice counts once.
    const groups = new Map();
    for (const l of listings) {
      const tags = [
        ...new Set(
          (Array.isArray(l.micromarket) ? l.micromarket : [])
            .map((m) => String(m).trim())
            .filter(isNamedMicromarket),
        ),
      ];
      const city = canonicalCity(l.city);
      for (const name of tags) {
        const slug = slugifyMicromarket(name);
        if (!slug) continue;
        // First spelling seen wins as the display name: the values are already
        // properly cased, and title-casing would mangle "Alipur/Budhpur".
        const entry = groups.get(slug) ?? { name, rows: [], cities: new Map() };
        entry.rows.push(l);
        if (city) entry.cities.set(city, (entry.cities.get(city) ?? 0) + 1);
        groups.set(slug, entry);
      }
    }

    const data = Array.from(groups.entries())
      .map(([slug, entry]) => {
        // Most listings wins, but only among cities that can host a page, so a
        // micromarket whose top city is a junk value still nests under its
        // next-best real one instead of losing its page.
        const parent = Array.from(entry.cities.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .find(([city]) => hostCities.has(city));
        const parentCity = parent?.[0] ?? null;
        const parentState = parentStates.get(parentCity) ?? null;
        const stats = statsFor(entry.rows);
        return {
          name: entry.name,
          slug,
          parentCity,
          citySlug: parentCity ? hostCities.get(parentCity) : null,
          parentState,
          stateSlug: parentState ? slugifyMicromarket(parentState) : null,
          /** Whether the site builds a page for this at all. */
          hasPage: stats.listings >= MICROMARKET_MIN_LISTINGS && parentCity !== null
            && !isRetiredListingHub(`/listings/city/${hostCities.get(parentCity)}/${slug}`),
          /**
           * Which warehouses belong to this micromarket, so the website renders
           * its grid from this answer instead of re-matching tags to slugs. That
           * matching is the last place the two could have disagreed: two
           * spellings of one locality collapse to the same slug here, and a
           * consumer comparing names would quietly drop one of them.
           */
          listingIds: entry.rows.map((r) => r.id),
          ...stats,
        };
      })
      .sort((a, b) => b.listings - a.listings || a.name.localeCompare(b.name));

    /**
     * The bars of each page's nearby-market chart: the busiest siblings under the
     * same city, plus the micromarket itself, each at its own median rent.
     *
     * Computed here so the chart on a page and the number on the sibling's own
     * page cannot disagree — they are the same field read twice. Same city only,
     * deliberately: comparing Nelamangala against Chakan tells a reader nothing
     * they can act on, whereas the belts they are also shortlisting do.
     *
     * A sibling with no parseable rent is dropped rather than drawn at zero, and
     * a lone bar is no chart at all, so a micromarket with no priced siblings
     * gets an empty list and the section hides itself downstream.
     */
    const PEER_CHART_MAX = 5;
    const byCity = new Map();
    for (const m of data) {
      if (!m.hasPage || !m.citySlug) continue;
      const list = byCity.get(m.citySlug) ?? [];
      list.push(m);
      byCity.set(m.citySlug, list);
    }
    for (const m of data) {
      if (!m.hasPage || !m.citySlug || m.rent === null) {
        m.peers = [];
        continue;
      }
      const siblings = (byCity.get(m.citySlug) ?? [])
        .filter((s) => s.slug !== m.slug && s.rent !== null)
        .sort((a, b) => b.listings - a.listings || a.name.localeCompare(b.name))
        .slice(0, PEER_CHART_MAX - 1);
      // `path` travels with each bar so that a consumer never has to know which
      // scope it is looking at to build a link. citySlug stays for the
      // consumers that already read it.
      const bar = (x, isSelf) => ({
        name: x.name,
        slug: x.slug,
        citySlug: x.citySlug,
        path: `/listings/city/${x.citySlug}/${x.slug}`,
        medianRent: x.rent.median,
        isSelf,
      });
      m.peers =
        siblings.length === 0
          ? []
          : [...siblings.map((s) => bar(s, false)), bar(m, true)];
    }

    const payload = {
      gates: {
        micromarketMinListings: MICROMARKET_MIN_LISTINGS,
        parentCityMinListings: PARENT_CITY_MIN_LISTINGS,
      },
      data,
    };

    if (!bypassCache) {
      try {
        await redisService.setEx(CACHE_KEY, CACHE_TTL_SECONDS, JSON.stringify(payload));
      } catch (err) {
        console.log('[micromarkets] cache write failed:', err.message);
      }
    }

    return payload;
  }
}

export default new MicromarketService();
