/**
 * Shared Venue & Coordinate Fallback Resolver
 * Implements the 4-step Greater Perth Venue and coordinate resolution chain
 * shared between Facebook local sync and the crawler harness.
 */

import { calculateDistanceKm } from '../public/shared/discovery-engine.js';
import { matchOrganizerCandidate, matchVenueByNameOnly } from './entity-matcher.js';
import { encodeGeohash } from './geohash.js';
import { PERTH_SUBURBS, getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';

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

  // Step 1: Explicit coordinates within Greater Perth
  const { hasExplicit, coords: explicitCoords } = extractRawCoordinates(raw);
  if (hasExplicit) {
    return explicitCoords && isWithinPerthRadius(explicitCoords)
      ? resolvedVenueResult(explicitCoords)
      : { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
  }

  if (detectOutOfRegionLocation(raw).outOfRegion) {
    return { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
  }

  const suppliedFallback = raw.fallbackCentroid || raw.fallback_centroid || fallbackCentroid;

  // Step 2: Normalized Venue name/slug lookup against /venues catalog
  const venueName = raw.venue_name || raw.venue?.name || '';
  const nameMatch = matchVenueByNameOnly(venueName, venuesCatalog);
  if (nameMatch.candidate && nameMatch.candidate.coordinates) {
    if (!isWithinPerthRadius(nameMatch.candidate.coordinates)) {
      return { outOfArea: true, outOfRegionReason: 'explicit_out_of_region' };
    }
    if (isNameOnlyVenueMatchGeographicallyConsistent(nameMatch.candidate.coordinates, raw, suppliedFallback)) {
      const resolvedGeohash = nameMatch.candidate.geohash ||
        encodeGeohash(nameMatch.candidate.coordinates.lat, nameMatch.candidate.coordinates.lng, 9);
      return resolvedVenueResult(nameMatch.candidate.coordinates, {
        geohash: resolvedGeohash,
        venueOverride: {
          id: nameMatch.candidate.id,
          name: nameMatch.candidate.name,
          coordinates: nameMatch.candidate.coordinates,
          geohash: resolvedGeohash,
          google_place_id: nameMatch.candidate.google_place_id || null
        },
        fallbackReviewReason: nameMatch.status === 'uncertain' ? 'uncertain_venue_match' : null
      });
    }
  }

  // Step 3: Greater Perth suburb/postcode centroid lookup
  const combinedText = [
    raw.location_text,
    raw.address,
    raw.suburb,
    raw.venue?.address,
    raw.venue_name,
    raw.venue?.name,
    raw.description,
    raw.title
  ].filter(Boolean).join(' ');
  const centroid = matchPerthCentroidFromText(combinedText);
  if (centroid) {
    return resolvedVenueResult(
      { lat: centroid.lat, lng: centroid.lng },
      { fallbackReviewReason: 'unmatched_venue' }
    );
  }

  // Step 4: Supplied fallback centroid (e.g. LGA centroid) or Organizer centroid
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
