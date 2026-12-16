/**
 * On-Demand Google Places Venue Lookup (ADR 0020)
 * Resolves unmatched facility names against Google Places API (New) Text Search
 * using Pro-tier fields, Greater Perth bounds, local 30-day caching, per-run
 * API caps, and name-similarity sanity checks so crawlers only create verified
 * `/venues` documents (flagged `needs_review: true, review_reason: 'crawler_created'`).
 */

import path from 'node:path';
import { createFileCacheStore } from './file-cache.js';
import {
  areStreetAddressSignaturesCompatible,
  computeTokenSimilarity,
  extractStreetAddressSignature,
  isGenericVenueName,
  stripVenueSubSpace,
  tokenizeNormalized
} from './entity-matcher.js';
import { PRO_TIER_FIELD_MASK, resolveVenueCategory } from './places-sync.js';
import { normalizeSubcategories, sanitizeVenue, slugify } from './sanitizer.js';
import { PERTH_CENTROID, isNonWaText, isWithinPerthRadius } from './venue-resolver.js';

export const PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
export const DEFAULT_PLACES_VENUE_LOOKUP_CACHE_PATH = path.resolve(process.cwd(), '.cache/places-venue-lookup-cache.json');
export const DEFAULT_LOOKUP_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_LOOKUPS_PER_RUN = 50;
export const FATAL_PLACES_AUTH_STATUSES = new Set([401, 403]);
const PLACES_BIAS_RADIUS_METERS = 50000;

const NON_VENUE_EXACT_REGEX = /^(?:online|virtual|zoom|tba|tbd|various|multiple\s+locations?|perth|western\s+australia|wa|home|remote)$/i;
const CLASS_ONLY_HINT_REGEX = /\b(?:beginners?|intermediate|advanced|kids|juniors?|adults?|seniors?|mixed|years?|yrs|class(?:es)?|session|lesson|grading|tumble|tigers?|dragons?)\b/i;
const FACILITY_OR_ADDRESS_CUE_REGEX = /\b(?:club|centre|center|school|college|academy|dojo|gym|studio|hall|park|reserve|oval|arena|court|courts|pool|library|pavilion|stadium|complex|theatre|theater|church|house|grounds?|field|fields|hub|precinct|martial\s+arts|taekwondo|karate|judo|yoga|pilates|swim|tennis|golf|bowling|vault|street|st|road|rd|avenue|ave|drive|dr|parade|pde|way|place|pl|crescent|cres|terrace|tce|highway|hwy|ati)\b/i;

const NON_FACILITY_PRIMARY_TYPES = new Set([
  'locality',
  'sublocality',
  'sublocality_level_1',
  'postal_code',
  'administrative_area_level_1',
  'administrative_area_level_2',
  'country',
  'political',
  'route',
  'intersection',
  'neighborhood'
]);

/**
 * Checks whether a scraped venue string is a plausible physical facility worth
 * querying against Google Places Text Search.
 *
 * @param {string} venueName
 * @param {{ title?: string, suburb?: string }} [context={}]
 * @returns {boolean}
 */
export function isEligibleVenueLookupCandidate(venueName = '', context = {}) {
  const cleaned = stripVenueSubSpace(venueName);
  if (!cleaned || cleaned.length < 3) return false;
  if (/^\d+$/.test(cleaned)) return false;
  if (NON_VENUE_EXACT_REGEX.test(cleaned)) return false;
  if (isNonWaText(cleaned)) return false;

  const cleanedSlug = slugify(cleaned);
  if (!cleanedSlug) return false;

  if (isGenericVenueName(cleaned)) {
    return Boolean(extractStreetAddressSignature(context.address || ''));
  }

  const titleSlug = context.title ? slugify(context.title) : '';
  const hasFacilityCue = FACILITY_OR_ADDRESS_CUE_REGEX.test(cleaned);
  if (titleSlug && cleanedSlug === titleSlug && !hasFacilityCue) {
    return false;
  }

  if (CLASS_ONLY_HINT_REGEX.test(cleaned) && !hasFacilityCue) {
    return false;
  }

  return true;
}

/**
 * Validates that a returned Google Place is an operational Greater Perth Venue
 * that plausibly matches the queried venue name, and flags strong out-of-Region
 * Venue matches so callers can drop confirmed non-Perth Venues.
 *
 * @param {string} queryName
 * @param {object} place
 * @param {{ suburb?: string }} [context={}]
 * @returns {{ plausible: boolean, score: number, outOfRegion: boolean }}
 */
export function evaluatePlaceMatch(queryName, place, context = {}) {
  if (!place || typeof place !== 'object') {
    return { plausible: false, score: 0, outOfRegion: false };
  }
  if (place.businessStatus === 'CLOSED_PERMANENTLY') {
    return { plausible: false, score: 0, outOfRegion: false };
  }
  const placeName = String(place.displayName?.text || '').trim();
  const lat = place.location?.latitude;
  const lng = place.location?.longitude;
  if (!placeName || typeof lat !== 'number' || typeof lng !== 'number') {
    return { plausible: false, score: 0, outOfRegion: false };
  }
  if (place.primaryType && NON_FACILITY_PRIMARY_TYPES.has(place.primaryType)) {
    return { plausible: false, score: 0, outOfRegion: false };
  }

  const cleanedQuery = stripVenueSubSpace(queryName);
  const querySlug = slugify(cleanedQuery);
  const placeSlug = slugify(placeName);
  if (!querySlug || !placeSlug) {
    return { plausible: false, score: 0, outOfRegion: false };
  }

  const queryTokens = tokenizeNormalized(cleanedQuery);
  const placeTokens = tokenizeNormalized(placeName);
  const { jaccard, sharedCount, allSmallerContained } = computeTokenSimilarity(queryTokens, placeTokens);
  const exactSlug = querySlug === placeSlug;

  if (!isWithinPerthRadius({ lat, lng })) {
    const outOfRegion = exactSlug || allSmallerContained || jaccard >= 0.6;
    return { plausible: false, score: 0, outOfRegion };
  }

  const addressLower = String(place.formattedAddress || '').toLowerCase();
  const suburbLower = String(context.suburb || '').trim().toLowerCase();
  const suburbMatchesAddress = Boolean(suburbLower && addressLower.includes(suburbLower));

  if (isGenericVenueName(cleanedQuery)) {
    const queryAddressSig = extractStreetAddressSignature(context.address || '');
    const placeAddressSig = extractStreetAddressSignature(place.formattedAddress || '');
    if (areStreetAddressSignaturesCompatible(queryAddressSig, placeAddressSig)) {
      return { plausible: true, score: 90 + (suburbMatchesAddress ? 5 : 0), outOfRegion: false };
    }
    return { plausible: false, score: 0, outOfRegion: false };
  }

  const combinedPlaceTokens = tokenizeNormalized(`${placeName} ${place.formattedAddress || ''}`);
  const combinedSim = computeTokenSimilarity(queryTokens, combinedPlaceTokens);

  if (exactSlug) {
    return { plausible: true, score: 100 + (suburbMatchesAddress ? 5 : 0), outOfRegion: false };
  }
  if (allSmallerContained) {
    return { plausible: true, score: 85 + jaccard * 10 + (suburbMatchesAddress ? 5 : 0), outOfRegion: false };
  }
  if (sharedCount >= 1 && combinedSim.allSmallerContained) {
    return { plausible: true, score: 75 + combinedSim.jaccard * 10 + (suburbMatchesAddress ? 5 : 0), outOfRegion: false };
  }
  if (jaccard >= 0.4 || sharedCount >= 2) {
    return { plausible: true, score: 60 + jaccard * 20 + sharedCount * 2 + (suburbMatchesAddress ? 5 : 0), outOfRegion: false };
  }

  return { plausible: false, score: 0, outOfRegion: false };
}

/**
 * Converts a verified Google Place payload into a canonical `/venues` document
 * flagged as `needs_review: true, review_reason: 'crawler_created'`.
 *
 * @param {object} place
 * @returns {object}
 */
export function buildCrawlerVenueFromPlace(place) {
  const name = String(place?.displayName?.text || '').trim();
  const lat = place?.location?.latitude;
  const lng = place?.location?.longitude;
  const primaryType = place?.primaryType || null;
  const googleTypes = Array.isArray(place?.types) ? place.types : [];
  const category = resolveVenueCategory(place, 'sports');
  const subcategories = normalizeSubcategories([name, primaryType || '']);

  return sanitizeVenue({
    source: 'google_places',
    source_id: place.id,
    google_place_id: place.id,
    primary_type: primaryType,
    google_types: googleTypes,
    name,
    address: place.formattedAddress || '',
    coordinates: { lat, lng },
    region_id: 'perth',
    category,
    subcategories,
    verified: false,
    source_url: null,
    raw_source_url: null,
    needs_review: true,
    review_reason: 'crawler_created'
  });
}

function buildLookupCacheKey(cleanedName, suburb = '', address = '') {
  const nameSlug = slugify(cleanedName);
  if (isGenericVenueName(cleanedName) && address) {
    const addressSlug = slugify(address);
    if (addressSlug) {
      return `places_text:${nameSlug}:${addressSlug}`;
    }
  }
  const suburbSlug = slugify(suburb || '');
  return suburbSlug && !nameSlug.includes(suburbSlug)
    ? `places_text:${nameSlug}:${suburbSlug}`
    : `places_text:${nameSlug}`;
}

function buildTextQuery(cleanedName, address = '', suburb = '') {
  const parts = [cleanedName];
  const lower = cleanedName.toLowerCase();
  if (address && !lower.includes(address.toLowerCase())) {
    parts.push(address);
  } else if (suburb && !lower.includes(suburb.toLowerCase())) {
    parts.push(suburb);
  }
  if (!/\b(wa|western australia|perth)\b/i.test(parts.join(' '))) {
    parts.push('Perth WA');
  }
  return parts.join(', ');
}

function findExistingVenue(candidateVenue, venuesCatalog = []) {
  if (!candidateVenue || !Array.isArray(venuesCatalog)) return null;
  return venuesCatalog.find(v =>
    v && (
      (candidateVenue.google_place_id && v.google_place_id === candidateVenue.google_place_id)
      || (candidateVenue.id && v.id === candidateVenue.id)
    )
  ) || null;
}

/**
 * Extracts structured Google Places error details (RPC status, ErrorInfo reason,
 * and message) from a non-OK fetch response without throwing on minimal mocks.
 *
 * @param {object} response
 * @returns {Promise<{ status: number | null, rpcStatus: string | null, reason: string | null, summary: string, fullMessage: string }>}
 */
async function parsePlacesErrorDetail(response) {
  let rawText = '';
  let parsed = null;

  if (typeof response?.text === 'function') {
    rawText = await response.text().catch(() => '');
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }
  } else if (typeof response?.json === 'function') {
    parsed = await response.json().catch(() => null);
  }

  const errorObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
  const rpcStatus = typeof errorObj?.status === 'string' ? errorObj.status.trim() : '';
  const details = Array.isArray(errorObj?.details) ? errorObj.details : [];
  const reasonDetail = details.find(d => typeof d?.reason === 'string' && d.reason.trim());
  const reason = reasonDetail ? reasonDetail.reason.trim() : '';
  const message = typeof errorObj?.message === 'string' ? errorObj.message.trim() : '';

  const codePrefix = [rpcStatus, reason].filter(Boolean).join('/');
  let summary = '';
  if (codePrefix && message) {
    summary = `${codePrefix} — ${message.slice(0, 240)}`;
  } else if (codePrefix) {
    summary = codePrefix;
  } else if (message) {
    summary = message.slice(0, 240);
  } else if (rawText.trim()) {
    summary = rawText.trim().replace(/\s+/g, ' ').slice(0, 240);
  }

  const status = response?.status ?? null;
  const fullMessage = `Google Places Text Search error (${status})${summary ? `: ${summary}` : ''}`;

  return {
    status,
    rpcStatus: rpcStatus || null,
    reason: reason || null,
    summary,
    fullMessage
  };
}

/**
 * Creates a cached, budget-capped Google Places Text Search venue lookup helper.
 *
 * @param {object} options
 * @returns {{ lookupVenue: Function, getStats: Function }}
 */
export function createPlacesVenueLookup({
  apiKey,
  fetchFn = globalThis.fetch,
  cacheStore = null,
  maxLookupsPerRun = DEFAULT_MAX_LOOKUPS_PER_RUN,
  cacheTtlMs = DEFAULT_LOOKUP_CACHE_TTL_MS,
  logger = console,
  now = () => Date.now()
} = {}) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const effectiveMax = Number.isFinite(maxLookupsPerRun) && maxLookupsPerRun >= 0
    ? Math.floor(maxLookupsPerRun)
    : DEFAULT_MAX_LOOKUPS_PER_RUN;
  const effectiveTtl = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0
    ? cacheTtlMs
    : DEFAULT_LOOKUP_CACHE_TTL_MS;

  const stats = {
    apiCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    resolvedExisting: 0,
    createdVenues: 0,
    skippedIneligible: 0,
    budgetExhausted: 0,
    errors: 0,
    circuitBreakerTripped: false,
    circuitBreakerSkipped: 0
  };
  let circuitBreakerReason = null;

  function getNowMs() {
    const val = typeof now === 'function' ? now() : now;
    return val instanceof Date ? val.getTime() : Number(val);
  }

  async function lookupVenue({
    venueName = '',
    address = '',
    suburb = '',
    title = '',
    venuesCatalog = []
  } = {}) {
    const cleanedName = stripVenueSubSpace(venueName);
    if (!isEligibleVenueLookupCandidate(cleanedName, { title, suburb, address })) {
      stats.skippedIneligible += 1;
      return { status: 'skipped', reason: 'ineligible', venue: null, isNew: false };
    }

    const cacheKey = buildLookupCacheKey(cleanedName, suburb, address);
    const nowMs = getNowMs();

    if (cacheStore) {
      const cached = await cacheStore.read(cacheKey);
      if (cached && typeof cached.checkedAt === 'number' && (nowMs - cached.checkedAt) < effectiveTtl) {
        stats.cacheHits += 1;
        if (cached.outOfRegion) {
          return { status: 'out_of_region', cached: true, venue: null, isNew: false };
        }
        if (!cached.place) {
          return { status: 'miss', cached: true, venue: null, isNew: false };
        }
        const candidateVenue = buildCrawlerVenueFromPlace(cached.place);
        const existing = findExistingVenue(candidateVenue, venuesCatalog);
        if (existing) {
          stats.resolvedExisting += 1;
          return { status: 'matched_existing', cached: true, venue: existing, isNew: false };
        }
        stats.createdVenues += 1;
        return { status: 'created', cached: true, venue: candidateVenue, isNew: true };
      }
    }

    if (!cleanKey) {
      return { status: 'skipped', reason: 'unconfigured', venue: null, isNew: false };
    }

    if (circuitBreakerReason) {
      stats.circuitBreakerSkipped += 1;
      return { status: 'circuit_open', reason: circuitBreakerReason, venue: null, isNew: false };
    }

    if (stats.apiCalls >= effectiveMax) {
      stats.budgetExhausted += 1;
      return { status: 'budget_exhausted', venue: null, isNew: false };
    }

    stats.cacheMisses += 1;
    stats.apiCalls += 1;

    const textQuery = buildTextQuery(cleanedName, address, suburb);
    let places = [];
    try {
      const response = await fetchFn(PLACES_TEXT_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': cleanKey,
          'X-Goog-FieldMask': PRO_TIER_FIELD_MASK
        },
        body: JSON.stringify({
          textQuery,
          maxResultCount: 5,
          locationBias: {
            circle: {
              center: {
                latitude: PERTH_CENTROID.lat,
                longitude: PERTH_CENTROID.lng
              },
              radius: PLACES_BIAS_RADIUS_METERS
            }
          }
        })
      });

      if (!response.ok) {
        const detail = await parsePlacesErrorDetail(response);
        const err = new Error(detail.fullMessage);
        err.status = response.status;
        err.rpcStatus = detail.rpcStatus;
        err.reason = detail.reason;
        throw err;
      }

      const data = await response.json();
      places = Array.isArray(data?.places) ? data.places : [];
    } catch (err) {
      stats.errors += 1;
      logger?.warn?.(`[Places Venue Lookup] Lookup failed for "${textQuery}": ${err?.message || err}`);
      if (FATAL_PLACES_AUTH_STATUSES.has(err?.status) && !circuitBreakerReason) {
        circuitBreakerReason = err.message;
        stats.circuitBreakerTripped = true;
        logger?.warn?.(
          `[Places Venue Lookup] Circuit breaker tripped after HTTP ${err.status}; skipping remaining uncached Google Places lookups for this run.`
        );
      }
      return { status: 'error', error: err?.message || String(err), venue: null, isNew: false };
    }

    let best = null;
    let outOfRegionMatch = null;
    for (const place of places) {
      const evaluation = evaluatePlaceMatch(cleanedName, place, { suburb, address });
      if (evaluation.plausible && (!best || evaluation.score > best.score)) {
        best = { place, score: evaluation.score };
      } else if (!best && evaluation.outOfRegion && !outOfRegionMatch) {
        outOfRegionMatch = place;
      }
    }

    const matchedPlace = best?.place || null;
    const isOutOfRegion = !matchedPlace && Boolean(outOfRegionMatch);
    if (cacheStore) {
      await cacheStore.write(cacheKey, {
        checkedAt: nowMs,
        query: textQuery,
        ...(isOutOfRegion ? { outOfRegion: true } : {}),
        place: matchedPlace
          ? {
              id: matchedPlace.id,
              displayName: matchedPlace.displayName,
              formattedAddress: matchedPlace.formattedAddress || '',
              location: matchedPlace.location,
              primaryType: matchedPlace.primaryType || null,
              types: Array.isArray(matchedPlace.types) ? matchedPlace.types : [],
              businessStatus: matchedPlace.businessStatus || null
            }
          : null
      });
    }

    if (!matchedPlace) {
      if (isOutOfRegion) {
        return { status: 'out_of_region', cached: false, venue: null, isNew: false };
      }
      return { status: 'miss', cached: false, venue: null, isNew: false };
    }

    const candidateVenue = buildCrawlerVenueFromPlace(matchedPlace);
    const existing = findExistingVenue(candidateVenue, venuesCatalog);
    if (existing) {
      stats.resolvedExisting += 1;
      return { status: 'matched_existing', cached: false, venue: existing, isNew: false };
    }

    stats.createdVenues += 1;
    return { status: 'created', cached: false, venue: candidateVenue, isNew: true };
  }

  return {
    lookupVenue,
    getStats: () => ({ ...stats }),
    async flushCache() {
      if (cacheStore) {
        await cacheStore.flush();
      }
    }
  };
}

/**
 * Creates a Google Places venue lookup helper from environment variables.
 * Returns `null` when `GOOGLE_PLACES_API_KEY` is unset so crawlers skip cleanly.
 *
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {{ lookupVenue: Function, getStats: Function } | null}
 */
export function createPlacesVenueLookupFromEnv(env = process.env, options = {}) {
  const apiKey = typeof env?.GOOGLE_PLACES_API_KEY === 'string' ? env.GOOGLE_PLACES_API_KEY.trim() : '';
  if (!apiKey) return null;
  const cacheStore = options.cacheStore !== undefined
    ? options.cacheStore
    : createFileCacheStore(options.cachePath || DEFAULT_PLACES_VENUE_LOOKUP_CACHE_PATH, { flushEvery: 5 });
  return createPlacesVenueLookup({
    apiKey,
    cacheStore,
    ...options
  });
}
