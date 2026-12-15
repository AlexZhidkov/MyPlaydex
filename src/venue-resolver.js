/**
 * Shared Venue & Coordinate Fallback Resolver
 * Implements the 4-step Greater Perth Venue and coordinate resolution chain
 * shared between Facebook local sync and the crawler harness.
 */

import { calculateDistanceKm } from '../public/shared/discovery-engine.js';
import {
  matchOrganizerCandidate,
  matchVenueByNameOnly,
  reconcileListingWithCatalog,
  stripVenueSubSpace
} from './entity-matcher.js';
import { encodeGeohash } from './geohash.js';
import { PERTH_SUBURBS, getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';
import { sanitizeActivity } from './sanitizer.js';

export const PERTH_CENTROID = { lat: -31.9505, lng: 115.8605 };
export const MAX_PERTH_RADIUS_KM = 85;
export const NAME_ONLY_SUBURB_MAX_DISTANCE_KM = 8;
export const NAME_ONLY_FALLBACK_CENTROID_MAX_DISTANCE_KM = 20;

const SPECIFIC_PERTH_SUBURB_MATCHERS = (() => {
  const seen = new Set();
  const entries = [];
  for (const suburb of PERTH_SUBURBS) {
    const lowerName = String(suburb?.name || '').trim().toLowerCase();
    // Exclude generic "Perth" so metro-wide mentions don't reject outer-suburb venues.
    if (!lowerName || lowerName === 'perth' || seen.has(lowerName)) continue;
    seen.add(lowerName);
    const escaped = lowerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    entries.push({
      suburb,
      key: lowerName,
      regex: new RegExp(`\\b${escaped}\\b`, 'gi')
    });
  }
  return entries.sort((a, b) => b.key.length - a.key.length);
})();

function extractSpecificPerthSuburbs(text = '') {
  const normalizedText = String(text || '');
  if (!normalizedText.trim()) return [];

  let working = normalizedText.toLowerCase();
  const found = [];
  const foundKeys = new Set();

  for (const matcher of SPECIFIC_PERTH_SUBURB_MATCHERS) {
    matcher.regex.lastIndex = 0;
    if (!matcher.regex.test(working)) continue;
    if (!foundKeys.has(matcher.key)) {
      foundKeys.add(matcher.key);
      found.push(matcher.suburb);
    }
    matcher.regex.lastIndex = 0;
    working = working.replace(matcher.regex, match => ' '.repeat(match.length));
  }

  const postcodeMatches = normalizedText.match(/\b6\d{3}\b/g) || [];
  for (const code of postcodeMatches) {
    const suburb = getSuburbByPostcodeOrName(code);
    if (!suburb) continue;
    const key = String(suburb.name || '').trim().toLowerCase();
    if (!key || key === 'perth' || foundKeys.has(key)) continue;
    foundKeys.add(key);
    found.push(suburb);
  }

  return found;
}

function extractListingSuburbsForVenueGuard(raw = {}) {
  const structuredText = [
    raw.location_text,
    raw.address,
    raw.suburb,
    raw.venue?.address,
    raw.venue_name,
    raw.venue?.name
  ].filter(Boolean).join(' ');
  const fromStructured = extractSpecificPerthSuburbs(structuredText);
  if (fromStructured.length > 0) {
    return fromStructured;
  }

  const fallbackText = [raw.title, raw.description].filter(Boolean).join(' ');
  return extractSpecificPerthSuburbs(fallbackText);
}

function isNameOnlyVenueMatchGeographicallyConsistent(candidateCoords, raw, suppliedFallback) {
  const mentionedSuburbs = extractListingSuburbsForVenueGuard(raw);
  if (mentionedSuburbs.length > 0) {
    return mentionedSuburbs.some(
      suburb => calculateDistanceKm(candidateCoords, suburb) <= NAME_ONLY_SUBURB_MAX_DISTANCE_KM
    );
  }

  if (suppliedFallback && isWithinPerthRadius(suppliedFallback)) {
    return calculateDistanceKm(candidateCoords, suppliedFallback) <= NAME_ONLY_FALLBACK_CENTROID_MAX_DISTANCE_KM;
  }

  return true;
}

const NON_WA_LOCATION_REGEX = /\b(NSW|VIC|QLD|SA|TAS|ACT|NT|New South Wales|Victoria(?!\s+(?:Park|Quay|Square|St(?:reet)?|Rd|Road|Ave(?:nue)?|Pde|Parade|Pl(?:ace)?|Dr(?:ive)?|Ct|Court|Way|Ln|Lane|Tce|Terrace|Cres(?:cent)?|Gardens|Bridge|Library|Leisurelife)\b)|Queensland|South Australia|Tasmania|Northern Territory|Sydney|Melbourne|Brisbane|Adelaide|Hobart|Canberra|Darwin)\b/i;
const WA_LOCATION_REGEX = /\b(WA|Western Australia|Perth)\b/i;

const REGIONAL_WA_POSTCODE_MIN = 6216;
const REGIONAL_WA_POSTCODE_MAX = 6799;

const REGIONAL_WA_TOWN_REGEX = /\b(Busselton|Bunbury|Albany|Geraldton|Kalgoorlie(?:-Boulder)?|Boulder|Broome|Margaret\s+River|Dunsborough|Esperance|Karratha|Port\s+Hedland|South\s+Hedland|Collie|Northam|Narrogin|Manjimup|Harvey|Donnybrook|Bridgetown|Augusta|Denmark|Newman|Tom\s+Price|Carnarvon|Exmouth|Derby|Kununurra|Merredin|York|Toodyay|Moora|Jurien\s+Bay|Kalbarri|Pemberton|Walpole|Capel|Australind|Eaton|Dalyellup|Vasse|Cowaramup|Yallingup|Onslow|Paraburdoo|Wickham|Roebourne|Fitzroy\s+Crossing|Halls\s+Creek|Katanning|Wagin|Pingelly|Kambalda|Coolgardie|Norseman|Leonora|Laverton|Meekatharra|Dongara|Port\s+Denison|Northampton|Gingin|Lancelin|Cervantes|Beverley|Brookton|Kellerberrin|Quairading|Wyalkatchem|Wongan\s+Hills|Dalwallinu|Coorow|Three\s+Springs|Carnamah|Morawa|Mullewa|Cue|Mount\s+Magnet|Wiluna|Ravensthorpe|Hopetoun|Mount\s+Barker|Kojonup|Boyup\s+Brook|Nannup)\b/i;

/**
 * Checks whether structured location/address fields (`location_text`, `address`,
 * `venue.address`, `suburb`) explicitly refer to a regional WA postcode (6216–6799),
 * a major regional WA town, or an interstate (non-WA) location.
 * Intentionally excludes `title` and `description` to avoid false positives.
 *
 * @param {object} [fields={}]
 * @returns {{ outOfRegion: boolean, reason: 'regional_wa' | 'non_wa' | null, matchedLocation: string | null }}
 */
export function detectOutOfRegionLocation(fields = {}) {
  if (!fields || typeof fields !== 'object') {
    return { outOfRegion: false, reason: null, matchedLocation: null };
  }

  const structuredText = [
    fields.location_text,
    fields.address,
    fields.venue_address,
    fields.venue?.address,
    fields.suburb
  ]
    .filter(v => typeof v === 'string' && v.trim())
    .join(' ');

  if (!structuredText) {
    return { outOfRegion: false, reason: null, matchedLocation: null };
  }

  if (isNonWaText(structuredText)) {
    const nonWaMatch = structuredText.match(NON_WA_LOCATION_REGEX);
    return {
      outOfRegion: true,
      reason: 'non_wa',
      matchedLocation: nonWaMatch ? nonWaMatch[0] : structuredText
    };
  }

  const postcodeMatches = structuredText.match(/\b6\d{3}\b/g) || [];
  for (const codeStr of postcodeMatches) {
    const code = Number.parseInt(codeStr, 10);
    if (code >= REGIONAL_WA_POSTCODE_MIN && code <= REGIONAL_WA_POSTCODE_MAX) {
      return {
        outOfRegion: true,
        reason: 'regional_wa',
        matchedLocation: codeStr
      };
    }
  }

  const townMatch = structuredText.match(REGIONAL_WA_TOWN_REGEX);
  if (townMatch) {
    return {
      outOfRegion: true,
      reason: 'regional_wa',
      matchedLocation: townMatch[0]
    };
  }

  return { outOfRegion: false, reason: null, matchedLocation: null };
}

/**
 * Checks whether location text explicitly refers to an interstate (non-WA) location.
 *
 * @param {string} [locationText='']
 * @returns {boolean}
 */
export function isNonWaText(locationText = '') {
  if (!locationText) return false;
  return NON_WA_LOCATION_REGEX.test(locationText) && !WA_LOCATION_REGEX.test(locationText);
}

/**
 * Checks whether a coordinate pair has finite numeric `lat` and `lng`.
 *
 * @param {{ lat?: unknown, lng?: unknown } | null | undefined} coords
 * @returns {boolean}
 */
function isValidCoords(coords) {
  return Boolean(
    coords &&
    typeof coords.lat === 'number' &&
    !Number.isNaN(coords.lat) &&
    typeof coords.lng === 'number' &&
    !Number.isNaN(coords.lng)
  );
}

/**
 * Checks whether a coordinate pair is valid and within Greater Perth bounds.
 *
 * @param {{ lat?: number, lng?: number } | null | undefined} coords
 * @returns {boolean}
 */
export function isWithinPerthRadius(coords) {
  if (!isValidCoords(coords)) {
    return false;
  }
  return calculateDistanceKm(coords, PERTH_CENTROID) <= MAX_PERTH_RADIUS_KM;
}

function extractRawCoordinates(raw) {
  if (!raw || typeof raw !== 'object') return { hasExplicit: false, coords: null };
  const candidate = raw.coordinates ||
    raw.venue?.coordinates ||
    (raw.lat !== undefined && raw.lng !== undefined ? { lat: raw.lat, lng: raw.lng } : null) ||
    (raw.venue?.lat !== undefined && raw.venue?.lng !== undefined ? { lat: raw.venue.lat, lng: raw.venue.lng } : null);
  if (!candidate) {
    return { hasExplicit: false, coords: null };
  }
  return {
    hasExplicit: true,
    coords: isValidCoords(candidate) ? { lat: candidate.lat, lng: candidate.lng } : null
  };
}

function resolvedVenueResult(coordinates, { geohash, venueOverride = null, fallbackReviewReason = null } = {}) {
  return {
    outOfArea: false,
    coordinates,
    geohash: geohash || encodeGeohash(coordinates.lat, coordinates.lng, 9),
    venueOverride,
    fallbackReviewReason
  };
}

function matchPerthCentroidFromText(text = '') {
  const normalizedText = String(text || '');
  if (!normalizedText.trim()) return null;

  const lower = normalizedText.toLowerCase();
  const sorted = [...PERTH_SUBURBS].sort((a, b) => b.name.length - a.name.length);
  for (const suburb of sorted) {
    const escaped = suburb.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
      return suburb;
    }
  }

  const postcodeMatches = normalizedText.match(/\b6\d{3}\b/g) || [];
  for (const code of postcodeMatches) {
    const found = getSuburbByPostcodeOrName(code);
    if (found) return found;
  }

  return null;
}

function buildHomeVenueRecord({ id = null, name, coordinates, geohash = null, google_place_id = null }) {
  return {
    id,
    name,
    coordinates,
    ...(geohash ? { geohash } : {}),
    ...(google_place_id ? { google_place_id } : {})
  };
}

/**
 * Resolves a parent Organizer's home Venue from explicit `organizer.venue` fields,
 * `organizer.google_place_id`, exact `organizer.name` catalog match, or
 * `google_place_id`-only fallback coordinates.
 *
 * @param {object | null | undefined} organizer
 * @param {Array<object>} [venuesCatalog=[]]
 * @returns {object | null}
 */
function resolveOrganizerHomeVenue(organizer, venuesCatalog = []) {
  if (!organizer || typeof organizer !== 'object') return null;

  const venue = organizer.venue && typeof organizer.venue === 'object' ? organizer.venue : null;
  const id = (typeof venue?.id === 'string' && venue.id.trim())
    || (typeof organizer.venue_id === 'string' && organizer.venue_id.trim())
    || null;
  const name = (typeof venue?.name === 'string' && venue.name.trim())
    || (typeof organizer.venue_name === 'string' && organizer.venue_name.trim())
    || '';
  const coords = venue?.coordinates || organizer.coordinates || null;
  const orgPlaceId = typeof organizer.google_place_id === 'string' ? organizer.google_place_id.trim() : '';

  if (id && name && isValidCoords(coords)) {
    return buildHomeVenueRecord({
      id,
      name,
      coordinates: coords,
      geohash: venue?.geohash,
      google_place_id: venue?.google_place_id || orgPlaceId || null
    });
  }

  if (orgPlaceId && Array.isArray(venuesCatalog) && venuesCatalog.length > 0) {
    const placeMatch = venuesCatalog.find(
      (v) => v?.google_place_id === orgPlaceId && isValidCoords(v.coordinates)
    );
    if (placeMatch) {
      return buildHomeVenueRecord(placeMatch);
    }
  }

  const orgName = typeof organizer.name === 'string' ? organizer.name.trim() : '';
  if (orgName && Array.isArray(venuesCatalog) && venuesCatalog.length > 0) {
    const nameMatch = matchVenueByNameOnly(orgName, venuesCatalog);
    if (nameMatch.status === 'matched' && isValidCoords(nameMatch.candidate?.coordinates)) {
      return buildHomeVenueRecord(nameMatch.candidate);
    }
  }

  if (orgPlaceId && orgName && isValidCoords(coords)) {
    return buildHomeVenueRecord({
      id: null,
      name: orgName,
      coordinates: coords,
      geohash: organizer.geohash,
      google_place_id: orgPlaceId
    });
  }

  return null;
}

function resolveExplicitCoordinatesOrOutOfRegion(raw = {}) {
  const { hasExplicit, coords: explicitCoords } = extractRawCoordinates(raw);
  if (hasExplicit) {
    return explicitCoords && isWithinPerthRadius(explicitCoords)
      ? resolvedVenueResult(explicitCoords)
      : { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
  }

  if (detectOutOfRegionLocation(raw).outOfRegion) {
    return { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
  }

  return null;
}

function resolvedVenueOverrideResult(candidate, fallbackReviewReason = null) {
  const { geohash, venueOverride } = buildVenueOverride(candidate);
  return resolvedVenueResult(candidate.coordinates, {
    geohash,
    venueOverride,
    fallbackReviewReason
  });
}

function buildCombinedLocationText(raw = {}) {
  return [
    raw.location_text,
    raw.address,
    raw.suburb,
    raw.venue?.address,
    raw.venue_name,
    raw.venue?.name,
    raw.description,
    raw.title
  ].filter(Boolean).join(' ');
}

function buildVenueOverride(candidate, fallbackGeohash = null) {
  const geohash = candidate.geohash || fallbackGeohash || encodeGeohash(candidate.coordinates.lat, candidate.coordinates.lng, 9);
  return {
    geohash,
    venueOverride: {
      id: candidate.id ?? null,
      name: candidate.name,
      coordinates: candidate.coordinates,
      geohash,
      google_place_id: candidate.google_place_id || null
    }
  };
}

function resolveCatalogVenueMatch(raw, venuesCatalog, suppliedFallback) {
  const venueName = String(raw.venue_name || raw.venue?.name || '').trim();
  if (!venueName) return null;

  const nameMatch = matchVenueByNameOnly(venueName, venuesCatalog);
  if (!nameMatch.candidate || !nameMatch.candidate.coordinates) {
    return null;
  }

  if (!isWithinPerthRadius(nameMatch.candidate.coordinates)) {
    return { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
  }

  if (!isNameOnlyVenueMatchGeographicallyConsistent(nameMatch.candidate.coordinates, raw, suppliedFallback)) {
    return null;
  }

  const { geohash, venueOverride } = buildVenueOverride(nameMatch.candidate);
  return resolvedVenueResult(nameMatch.candidate.coordinates, {
    geohash,
    venueOverride,
    fallbackReviewReason: nameMatch.status === 'uncertain' ? 'uncertain_venue_match' : null
  });
}

function resolveCentroidFallback(raw, { suppliedFallback = null, parentOrganizer = null, organizersCatalog = [] } = {}) {
  const centroid = matchPerthCentroidFromText(buildCombinedLocationText(raw));
  if (centroid) {
    return resolvedVenueResult(
      { lat: centroid.lat, lng: centroid.lng },
      { fallbackReviewReason: 'unmatched_venue' }
    );
  }

  if (suppliedFallback && isWithinPerthRadius(suppliedFallback)) {
    return resolvedVenueResult(
      { lat: suppliedFallback.lat, lng: suppliedFallback.lng },
      { fallbackReviewReason: 'unmatched_venue' }
    );
  }

  const organizerName = raw.organizer?.name || raw.organizer_name || '';
  const matchedOrg = parentOrganizer || (organizerName
    ? matchOrganizerCandidate({ name: organizerName }, organizersCatalog).candidate
    : null);
  const orgCoords = matchedOrg?.coordinates || matchedOrg?.venue?.coordinates || null;
  if (orgCoords && isWithinPerthRadius(orgCoords)) {
    return resolvedVenueResult(orgCoords, { fallbackReviewReason: 'unmatched_venue' });
  }

  return null;
}

/**
 * Resolves an Activity's Venue metadata and Greater Perth coordinates via the 4-step chain:
 * 1. Explicit coordinates within Greater Perth
 * 2. Normalized Venue name/slug lookup against `/venues` catalog
 * 3. Greater Perth suburb/postcode centroid lookup
 * 4. Supplied fallback centroid (e.g. LGA centroid) or Organizer centroid
 *
 * @param {object} raw
 * @param {object} [options]
 * @returns {object}
 */
export function resolveActivityVenueAndCoordinates(raw = {}, options = {}) {
  const {
    venuesCatalog = [],
    organizersCatalog = [],
    parentOrganizer = null,
    fallbackCentroid = null
  } = options;

  // Step 1: Explicit coordinates within Greater Perth & out-of-Region structured fields
  const explicitOrOutOfRegion = resolveExplicitCoordinatesOrOutOfRegion(raw);
  if (explicitOrOutOfRegion) {
    return explicitOrOutOfRegion;
  }

  const suppliedFallback = raw.fallbackCentroid || raw.fallback_centroid || fallbackCentroid;

  // Step 2: Normalized Venue name/slug lookup against /venues catalog
  const catalogMatch = resolveCatalogVenueMatch(raw, venuesCatalog, suppliedFallback);
  if (catalogMatch) {
    return catalogMatch;
  }

  // Step 3 & 4: Greater Perth suburb/postcode centroid or supplied/Organizer centroid fallback
  const fallbackMatch = resolveCentroidFallback(raw, { suppliedFallback, parentOrganizer, organizersCatalog });
  if (fallbackMatch) {
    return fallbackMatch;
  }

  return { outOfArea: true, outOfRegionReason: 'unresolved' };
}

/**
 * Applies resolved Venue overrides and fallback review flags to a reconciled Activity listing.
 *
 * @param {object} reconciled - Activity after reconcileListingWithCatalog
 * @param {object} resolved - Result from resolveActivityVenueAndCoordinates
 * @param {object} [sanitizedVenue] - Original sanitized venue before catalog reconciliation
 * @returns {object}
 */
export function applyVenueResolution(reconciled, resolved, sanitizedVenue = null) {
  if (!reconciled || !resolved || resolved.outOfArea) {
    return reconciled;
  }
  if (resolved.venueOverride) {
    reconciled.venue = {
      ...reconciled.venue,
      ...resolved.venueOverride
    };
  }
  if (resolved.fallbackReviewReason) {
    reconciled.needs_review = true;
    reconciled.review_reason = resolved.fallbackReviewReason;
    if (resolved.fallbackReviewReason === 'unmatched_venue') {
      reconciled.venue = {
        ...(sanitizedVenue || reconciled.venue),
        id: null
      };
    }
  }
  return reconciled;
}

/**
 * Creates a stateful Venue resolver scoped to a single ingestion run.
 *
 * @param {object} [params={}]
 * @param {Array<object>} [params.venuesCatalog=[]]
 * @param {Array<object>} [params.organizersCatalog=[]]
 * @param {{ lookupVenue: Function } | null} [params.placesVenueLookup=null]
 * @returns {{ resolveActivity: Function, getCreatedVenues: Function }}
 */
export function createVenueResolver({
  venuesCatalog = [],
  organizersCatalog = [],
  placesVenueLookup = null
} = {}) {
  const internalVenuesCatalog = Array.isArray(venuesCatalog) ? [...venuesCatalog] : [];
  const internalOrganizersCatalog = Array.isArray(organizersCatalog) ? [...organizersCatalog] : [];
  const createdVenuesById = new Map();

  async function resolveActivity(rawActivity = {}, options = {}) {
    const {
      parentOrganizer = null,
      fallbackCentroid = null,
      sanitizeOptions = {}
    } = options;

    // Step 1: Explicit coordinates within Greater Perth & out-of-Region structured fields
    let resolved = resolveExplicitCoordinatesOrOutOfRegion(rawActivity);
    if (resolved?.outOfArea) {
      return { status: 'out_of_region', reason: 'explicit_out_of_region', activity: null };
    }

    const suppliedFallback = rawActivity.fallbackCentroid || rawActivity.fallback_centroid || fallbackCentroid;
    const rawVenueName = String(rawActivity.venue_name || rawActivity.venue?.name || '').trim();
    let matchedHomeVenue = null;

    // Step 2: Normalized Venue name/slug lookup against /venues catalog
    if (!resolved) {
      const catalogMatch = resolveCatalogVenueMatch(rawActivity, internalVenuesCatalog, suppliedFallback);
      if (catalogMatch?.outOfArea) {
        return { status: 'out_of_region', reason: 'explicit_out_of_region', activity: null };
      }
      if (catalogMatch) {
        resolved = catalogMatch;
      }
    }

    // Step 2b: Organizer home-Venue matching when parentOrganizer is supplied
    if (!resolved && parentOrganizer) {
      const homeVenue = resolveOrganizerHomeVenue(parentOrganizer, internalVenuesCatalog);
      const matchesHomeVenueName = Boolean(
        homeVenue &&
        (!rawVenueName || stripVenueSubSpace(rawVenueName).toLowerCase() === stripVenueSubSpace(homeVenue.name).toLowerCase())
      );
      if (
        matchesHomeVenueName &&
        isWithinPerthRadius(homeVenue.coordinates) &&
        isNameOnlyVenueMatchGeographicallyConsistent(homeVenue.coordinates, rawActivity, suppliedFallback)
      ) {
        resolved = resolvedVenueOverrideResult(homeVenue);
        matchedHomeVenue = homeVenue;
      }
    }

    // Step 3 & 4: Greater Perth suburb/postcode centroid or supplied/Organizer centroid fallback
    if (!resolved) {
      resolved = resolveCentroidFallback(rawActivity, {
        suppliedFallback,
        parentOrganizer,
        organizersCatalog: internalOrganizersCatalog
      });
    }

    // Step 5: Optional ADR 0020 Google Places lookup for unmatched Venues
    if (
      rawVenueName &&
      placesVenueLookup?.lookupVenue &&
      (!resolved || resolved.fallbackReviewReason === 'unmatched_venue')
    ) {
      const lookupResult = await placesVenueLookup.lookupVenue({
        venueName: rawVenueName,
        address: rawActivity.venue_address || rawActivity.address || rawActivity.venue?.address || '',
        suburb: rawActivity.suburb || '',
        title: rawActivity.title || '',
        venuesCatalog: internalVenuesCatalog
      });
      if (lookupResult?.status === 'out_of_region') {
        return { status: 'out_of_region', reason: 'explicit_out_of_region', activity: null };
      }
      if (lookupResult?.venue && isWithinPerthRadius(lookupResult.venue.coordinates)) {
        const foundVenue = lookupResult.venue;
        if (!internalVenuesCatalog.some(v => v && v.id === foundVenue.id)) {
          internalVenuesCatalog.push(foundVenue);
        }
        if (lookupResult.isNew && foundVenue.id) {
          createdVenuesById.set(foundVenue.id, foundVenue);
        }
        resolved = resolvedVenueOverrideResult(foundVenue);
      }
    }

    if (!resolved) {
      return { status: 'unresolved', reason: 'unresolved_coordinates', activity: null };
    }

    const hasExplicitOrganizer = Boolean(rawActivity.organizer || rawActivity.organizer_name);
    const itemForSanitization = {
      ...rawActivity,
      coordinates: resolved.coordinates,
      geohash: resolved.geohash,
      ...(resolved.venueOverride ? { venue_name: resolved.venueOverride.name } : {}),
      ...(!hasExplicitOrganizer && parentOrganizer
        ? { organizer: { id: parentOrganizer.id, name: parentOrganizer.name } }
        : {})
    };

    const sanitized = sanitizeActivity(itemForSanitization, sanitizeOptions);
    const reconcileVenuesCatalog = matchedHomeVenue?.id && !internalVenuesCatalog.some(v => v && v.id === matchedHomeVenue.id)
      ? [...internalVenuesCatalog, matchedHomeVenue]
      : internalVenuesCatalog;
    const reconcileOrganizersCatalog = parentOrganizer?.id && !internalOrganizersCatalog.some(o => o && o.id === parentOrganizer.id)
      ? [...internalOrganizersCatalog, parentOrganizer]
      : internalOrganizersCatalog;
    const reconciled = reconcileListingWithCatalog(
      sanitized,
      { venuesCatalog: reconcileVenuesCatalog, organizersCatalog: reconcileOrganizersCatalog },
      'activity'
    );
    applyVenueResolution(reconciled, resolved, sanitized.venue);
    if (
      resolved.venueOverride &&
      !resolved.fallbackReviewReason &&
      (reconciled.review_reason === 'unmatched_venue' || reconciled.review_reason === 'uncertain_venue_match')
    ) {
      reconciled.needs_review = false;
      reconciled.review_reason = null;
    }

    return { status: 'resolved', activity: reconciled };
  }

  return {
    resolveActivity,
    getCreatedVenues: () => [...createdVenuesById.values()]
  };
}
