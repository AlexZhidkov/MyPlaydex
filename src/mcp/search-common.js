import { isValidHttpUrl } from '../../public/shared/listing-domain.js';
import {
  getSuburbByPostcodeOrName,
  getSuburbBySlugOrName
} from '../../public/shared/perth-suburbs.js';

export const DEFAULT_REGION_ID = 'perth';
export const DEFAULT_RADIUS_KM = 10;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 25;
export const PUBLIC_APP_ORIGIN = 'https://myplaydex.web.app';

export function trimNonEmpty(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

export function normalizeRegionId(value) {
  return (trimNonEmpty(value) || DEFAULT_REGION_ID).toLowerCase();
}

/**
 * Resolves search coordinates from explicit lat/lng, suburb/postcode, or defaults to Perth CBD.
 *
 * @param {object} [params={}]
 * @returns {{ lat: number, lng: number, name?: string, postcode?: string, label?: string }}
 */
export function resolveSearchLocation(params = {}) {
  const { lat, lng, suburb, postcode } = params;

  if (lat !== undefined || lng !== undefined) {
    if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lng !== 'number' || !Number.isFinite(lng)) {
      throw new Error('Both lat and lng must be provided as finite numbers.');
    }
    return { lat, lng, label: 'coordinates' };
  }

  const identifier = trimNonEmpty(suburb) || trimNonEmpty(postcode);
  if (identifier) {
    const match = getSuburbBySlugOrName(identifier);
    if (!match) {
      throw new Error(`Unknown Perth suburb or postcode: ${identifier}`);
    }
    return match;
  }

  return getSuburbByPostcodeOrName('Perth') || { name: 'Perth', postcode: '6000', lat: -31.9526, lng: 115.861 };
}

export function matchesSubcategory(item, subcategory) {
  const target = subcategory.toLowerCase();
  if (trimNonEmpty(item.sport).toLowerCase() === target) {
    return true;
  }
  if (trimNonEmpty(item.subcategory).toLowerCase() === target) {
    return true;
  }
  if (Array.isArray(item.subcategories)) {
    return item.subcategories.some((s) => trimNonEmpty(s).toLowerCase() === target);
  }
  return false;
}

export function matchesKeyword(item, keyword) {
  const needle = keyword.toLowerCase();
  const haystackParts = [
    item.title,
    item.name,
    item.description,
    item.sport,
    item.subcategory,
    ...(Array.isArray(item.subcategories) ? item.subcategories : []),
    item.suburb,
    item.address,
    item.venue?.name,
    item.venue?.suburb,
    item.organizer?.name
  ];

  return haystackParts.some((part) => typeof part === 'string' && part.toLowerCase().includes(needle));
}

export function resolveResultLimit(limit) {
  if (limit === undefined || limit === null) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.trunc(parsed), MAX_LIMIT);
}

/**
 * Strips internal/admin fields and projects a public Listing payload with a MyPlaydex deep link.
 *
 * @param {object} listing
 * @param {{ queryParam: 'activity' | 'organizer' | 'venue', includeDistance?: boolean }} options
 * @returns {object}
 */
export function projectPublicListing(listing, { queryParam, includeDistance = true }) {
  const {
    raw_source_url: _rawSourceUrl,
    curated_fields: _curatedFields,
    not_duplicate_of: _notDuplicateOf,
    distanceKm,
    ...rest
  } = listing;

  const verified = Boolean(rest.verified);
  const safeSourceUrl = verified && isValidHttpUrl(rest.source_url)
    ? rest.source_url.trim()
    : null;

  const projected = {
    ...rest,
    verified,
    source_url: safeSourceUrl,
    myplaydex_url: rest.id ? `${PUBLIC_APP_ORIGIN}/?${queryParam}=${encodeURIComponent(rest.id)}` : null
  };

  if (includeDistance) {
    projected.distance_km = typeof distanceKm === 'number' && Number.isFinite(distanceKm)
      ? Math.round(distanceKm * 100) / 100
      : null;
  }

  return projected;
}

export function formatSearchResponse({ regionId, location, results }) {
  return {
    region_id: regionId,
    location: {
      lat: location.lat,
      lng: location.lng,
      ...(location.name ? { suburb: location.name } : {}),
      ...(location.postcode ? { postcode: location.postcode } : {})
    },
    count: results.length,
    results
  };
}
