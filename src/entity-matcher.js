/**
 * Canonical Entity Matcher
 * Reconciles crawled Venue and Organizer references against pre-loaded Firestore
 * catalogs using normalized name/slug similarity and coordinate proximity.
 */

import { findCouncilByName } from './councils.js';
import { slugify } from './slug.js';
import { calculateDistanceKm } from '../public/shared/discovery-engine.js';
import { PERTH_SUBURBS } from '../public/shared/perth-suburbs.js';

const LEGAL_SUFFIX_TOKENS = new Set(['inc', 'incorporated', 'ltd', 'pty', 'llc', 'co', 'wa', 'au']);
const ORGANIZER_STOP_TOKENS = new Set(['of', 'the', 'and', 'for']);
const VENUE_CONFIDENT_EXACT_KM = 1.0;
const VENUE_CONFIDENT_CONTAINED_KM = 0.5;
const VENUE_UNCERTAIN_EXACT_KM = 5.0;
const VENUE_UNCERTAIN_PARTIAL_KM = 2.5;
const VENUE_UNCERTAIN_CLOSE_KM = 0.15;

const GENERIC_VENUE_TYPE_TOKENS = new Set([
  'community', 'centre', 'center', 'recreation', 'leisure', 'aquatic',
  'sports', 'sporting', 'civic', 'cultural', 'youth', 'senior', 'seniors',
  'citizens', 'neighbourhood', 'neighborhood', 'town', 'city', 'shire',
  'council', 'public', 'local', 'main', 'memorial', 'function', 'event',
  'events', 'venue', 'hall', 'club', 'clubhouse', 'pavilion', 'park',
  'reserve', 'oval', 'ground', 'grounds', 'field', 'fields', 'library',
  'studio', 'gym', 'dojo', 'arena', 'stadium', 'complex', 'pool', 'court',
  'courts', 'church', 'school', 'college', 'hub', 'precinct', 'theatre',
  'theater', 'house', 'room', 'facility', 'building', 'site', 'perth',
  'wa', 'the', 'of', 'and'
]);

const STREET_TYPE_ABBREVIATIONS = Object.freeze({
  st: 'street',
  rd: 'road',
  ave: 'avenue',
  av: 'avenue',
  dr: 'drive',
  pde: 'parade',
  pl: 'place',
  cres: 'crescent',
  cr: 'crescent',
  tce: 'terrace',
  hwy: 'highway',
  ct: 'court',
  ln: 'lane',
  bvd: 'boulevard',
  blvd: 'boulevard',
  cct: 'circuit',
  cl: 'close',
  gdns: 'gardens',
  gr: 'grove',
  wy: 'way'
});

const STREET_TYPE_CANONICAL_SET = new Set([
  ...Object.values(STREET_TYPE_ABBREVIATIONS),
  'esplanade',
  'promenade',
  'square',
  'mall',
  'mews',
  'loop',
  'rise',
  'view',
  'walk',
  'green',
  'row',
  'pass',
  'track',
  'trail'
]);

const ADDRESS_STATE_OR_COUNTRY_TOKENS = new Set([
  'wa',
  'western',
  'australia',
  'au'
]);

const SPECIFIC_PERTH_SUBURBS = PERTH_SUBURBS
  .map(s => String(s?.name || '').trim().toLowerCase())
  .filter(name => name && name !== 'perth')
  .sort((a, b) => b.length - a.length)
  .map(name => ({
    name,
    regex: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
  }));

function extractSuburbsFromAddress(address = '') {
  const lower = String(address || '').toLowerCase();
  if (!lower) return [];
  const found = [];
  for (const entry of SPECIFIC_PERTH_SUBURBS) {
    if (entry.regex.test(lower)) {
      found.push(entry.name);
    }
  }
  return found;
}

const TRAILING_PAREN_SUB_SPACE_RE = /\s*\(\s*(?:(?:main|upper|lower|ground|first|second|third|upstairs|downstairs|mezzanine)\s+)?(?:floor|level|room|studio|court|mat|ring|lane|hall|foyer|deck|turf|poolside|area|zone)(?:\s+#?[a-z0-9]{1,4})?\s*\)\s*$/i;
const TRAILING_DELIMITED_SUB_SPACE_RE = /\s*(?:[-–—/|,]|\bat\b)\s*(?:(?:(?:main|upper|lower|ground|first|second|third)\s+)?(?:floor|level|room|studio|court|mat|ring|lane|hall|foyer|deck|turf|poolside|area|zone)(?:\s+#?[a-z0-9]{1,4})?|upstairs|downstairs|mezzanine|ground\s+floor|first\s+floor|second\s+floor)\s*$/i;
const TRAILING_NUMBERED_SUB_SPACE_RE = /\s+(?:floor|level|room|studio|court|mat|ring|lane|hall)\s+(?:#?\d+[a-z]?|[a-z]\d+|[a-d])\s*$/i;
const LEADING_SUB_SPACE_RE = /^(?:(?:room|studio|floor|level|court|mat|ring|lane|hall)\s+#?[a-z0-9]{1,4}(?:\s+(?:and|&)\s+[^,-]+?)?)(?:\s*[-–—,/|]\s*|\s+at\s+)/i;

/**
 * Strips leading or trailing sub-space qualifiers (e.g. "- Floor 1", "Floor 1",
 * "Room B1, ...", "(Studio 2)") from a Venue name while preserving genuine
 * facility names like "Kalamunda Community Hall".
 *
 * @param {string} [name='']
 * @returns {string}
 */
export function stripVenueSubSpace(name = '') {
  const original = String(name || '').trim();
  if (!original) return '';

  let cleaned = original;
  for (let i = 0; i < 3; i++) {
    const prev = cleaned;
    cleaned = cleaned
      .replace(TRAILING_PAREN_SUB_SPACE_RE, '')
      .replace(TRAILING_DELIMITED_SUB_SPACE_RE, '')
      .replace(TRAILING_NUMBERED_SUB_SPACE_RE, '')
      .replace(LEADING_SUB_SPACE_RE, '')
      .replace(/[\s\-–—,/|]+$/g, '')
      .trim();
    if (cleaned === prev) break;
  }

  return slugify(cleaned) ? cleaned : original;
}

export function tokenizeNormalized(name = '') {
  const slug = slugify(name);
  if (!slug) return [];
  return slug.split('_').filter(Boolean);
}

/**
 * Returns true when a Venue name consists solely of generic facility/location words
 * (e.g. "Community Centre", "Town Hall", "Perth Venue") with no distinguishing proper noun.
 *
 * @param {string} [name='']
 * @returns {boolean}
 */
export function isGenericVenueName(name = '') {
  const cleaned = stripVenueSubSpace(name);
  const tokens = tokenizeNormalized(cleaned);
  if (tokens.length === 0) return true;
  return tokens.every(token => GENERIC_VENUE_TYPE_TOKENS.has(token));
}

function normalizeStreetToken(token) {
  return STREET_TYPE_ABBREVIATIONS[token] || token;
}

/**
 * Extracts a normalized street address signature (`streetNumber`, `streetTokens`, `postcode`)
 * from a street address string, or `null` when no street number + street name is present.
 *
 * @param {string} [address='']
 * @returns {{ streetNumber: string, streetTokens: Array<string>, postcode: string | null } | null}
 */
export function extractStreetAddressSignature(address = '') {
  const raw = String(address || '').trim();
  if (!raw) return null;

  const postcodeMatch = raw.match(/\b(6\d{3})\b/);
  const postcode = postcodeMatch ? postcodeMatch[1] : null;

  // Strip leading unit/suite/shop/lot/level prefixes before the street number (e.g. "Unit 2/99 Loftus St" -> "99 Loftus St")
  const withoutUnitPrefix = raw
    .replace(/^(?:unit|u|suite|ste|shop|lot|level|lvl|floor|fl|room|rm|apt|flat)\s+[a-z0-9-]+\s*[,/]\s*/i, '')
    .replace(/^\d+[a-z]?\s*\/\s*(?=\d)/i, '');

  const firstSegment = withoutUnitPrefix.split(',')[0].trim();
  const streetMatch = firstSegment.match(/(?:^|\s)(\d+(?:\s*-\s*\d+)?[a-z]?)\s+(.+)$/i)
    || withoutUnitPrefix.match(/(?:^|\s)(\d+(?:\s*-\s*\d+)?[a-z]?)\s+([^,]+)$/i);

  if (!streetMatch) return null;

  const streetNumber = streetMatch[1].replace(/\s+/g, '').toLowerCase();
  const streetRestRaw = streetMatch[2];
  const streetRestTokens = tokenizeNormalized(streetRestRaw)
    .map(normalizeStreetToken)
    .filter(token => !/^\d+$/.test(token) && !ADDRESS_STATE_OR_COUNTRY_TOKENS.has(token));

  const nonTypeTokens = streetRestTokens.filter(t => !STREET_TYPE_CANONICAL_SET.has(t));
  if (!streetNumber || nonTypeTokens.length === 0) {
    return null;
  }

  return {
    streetNumber,
    streetTokens: streetRestTokens,
    postcode
  };
}

function areStreetTokenListsCompatible(tokensA = [], tokensB = []) {
  const nonTypeA = tokensA.filter(t => !STREET_TYPE_CANONICAL_SET.has(t));
  const nonTypeB = tokensB.filter(t => !STREET_TYPE_CANONICAL_SET.has(t));
  if (nonTypeA.length === 0 || nonTypeB.length === 0) return false;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  const smallerNonType = nonTypeA.length <= nonTypeB.length ? nonTypeA : nonTypeB;
  const largerSet = nonTypeA.length <= nonTypeB.length ? setB : setA;

  if (!smallerNonType.every(t => largerSet.has(t))) {
    return false;
  }

  // If both specify a street type (e.g. street vs road), require them to match
  const typesA = tokensA.filter(t => STREET_TYPE_CANONICAL_SET.has(t));
  const typesB = tokensB.filter(t => STREET_TYPE_CANONICAL_SET.has(t));
  if (typesA.length > 0 && typesB.length > 0 && !typesA.some(t => typesB.includes(t))) {
    return false;
  }

  return true;
}

/**
 * Returns true when two parsed street address signatures refer to the same
 * street number, compatible street name tokens, and compatible postcodes.
 *
 * @param {object | null} sigA
 * @param {object | null} sigB
 * @returns {boolean}
 */
export function areStreetAddressSignaturesCompatible(sigA, sigB) {
  if (!sigA || !sigB) return false;
  if (sigA.streetNumber !== sigB.streetNumber) return false;
  if (sigA.postcode && sigB.postcode && sigA.postcode !== sigB.postcode) return false;
  return areStreetTokenListsCompatible(sigA.streetTokens, sigB.streetTokens);
}

/**
 * Matches a street address string against `/venues` candidates that have a matching
 * street number, street name, and compatible postcode. Returns `'matched'` only when
 * there is a unique matching candidate.
 *
 * @param {string} [address='']
 * @param {Array<object>} [venuesCatalog=[]]
 * @returns {{ status: 'matched' | 'unmatched', candidate: object | null }}
 */
export function matchVenueByAddress(address = '', venuesCatalog = []) {
  const targetSig = extractStreetAddressSignature(address);
  if (!targetSig || !Array.isArray(venuesCatalog) || venuesCatalog.length === 0) {
    return { status: 'unmatched', candidate: null };
  }
  const targetSuburbs = extractSuburbsFromAddress(address);

  const matches = [];
  for (const candidate of venuesCatalog) {
    if (!candidate || !candidate.id || !candidate.address) continue;
    const candSig = extractStreetAddressSignature(candidate.address);
    if (!areStreetAddressSignaturesCompatible(targetSig, candSig)) continue;

    if (targetSuburbs.length > 0) {
      const candSuburbs = extractSuburbsFromAddress(candidate.address);
      if (candSuburbs.length > 0 && !targetSuburbs.some(s => candSuburbs.includes(s))) {
        continue;
      }
    }

    matches.push(candidate);
  }

  if (matches.length === 1) {
    return { status: 'matched', candidate: matches[0] };
  }

  return { status: 'unmatched', candidate: null };
}

function stripOrganizerNoise(tokens = []) {
  const filtered = tokens.filter(token => !LEGAL_SUFFIX_TOKENS.has(token) && !ORGANIZER_STOP_TOKENS.has(token));
  return filtered.length > 0 ? filtered : tokens;
}

export function computeTokenSimilarity(tokensA = [], tokensB = []) {
  if (tokensA.length === 0 || tokensB.length === 0) {
    return { jaccard: 0, sharedCount: 0, allSmallerContained: false };
  }
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let sharedCount = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      sharedCount += 1;
    }
  }
  const unionSize = new Set([...tokensA, ...tokensB]).size;
  const jaccard = unionSize > 0 ? sharedCount / unionSize : 0;
  const smallerSize = Math.min(setA.size, setB.size);
  const allSmallerContained = smallerSize >= 2 && sharedCount === smallerSize;
  return { jaccard, sharedCount, allSmallerContained };
}

function hasValidCoords(coords) {
  return Boolean(
    coords &&
    typeof coords.lat === 'number' &&
    !Number.isNaN(coords.lat) &&
    typeof coords.lng === 'number' &&
    !Number.isNaN(coords.lng)
  );
}

/**
 * Matches a scraped Venue reference against the pre-loaded `/venues` catalog.
 *
 * @param {{ name?: string, coordinates?: { lat: number, lng: number } }} rawVenue
 * @param {Array<object>} [venuesCatalog=[]]
 * @returns {{ status: 'matched' | 'uncertain' | 'unmatched', candidate: object | null }}
 */
export function matchVenueCandidate(rawVenue = {}, venuesCatalog = []) {
  const rawName = stripVenueSubSpace(rawVenue?.name || '');
  const rawSlug = slugify(rawName);
  const rawTokens = tokenizeNormalized(rawName);
  const rawCoords = rawVenue?.coordinates;

  if (!rawSlug || !Array.isArray(venuesCatalog) || venuesCatalog.length === 0) {
    return { status: 'unmatched', candidate: null };
  }

  let best = null;

  for (const candidate of venuesCatalog) {
    if (!candidate || !candidate.id || !candidate.name) continue;
    const candSlug = slugify(candidate.name);
    if (!candSlug) continue;

    const candTokens = tokenizeNormalized(candidate.name);
    const distanceKm = hasValidCoords(rawCoords) && hasValidCoords(candidate.coordinates)
      ? calculateDistanceKm(rawCoords, candidate.coordinates)
      : Infinity;

    const exactSlug = rawSlug === candSlug;
    const { jaccard, sharedCount, allSmallerContained } = computeTokenSimilarity(rawTokens, candTokens);
    const substringMatch = candSlug.includes(rawSlug) || rawSlug.includes(candSlug);

    let status = 'unmatched';
    let score = 0;

    if (exactSlug && distanceKm <= VENUE_CONFIDENT_EXACT_KM) {
      status = 'matched';
      score = 100 - distanceKm;
    } else if (((allSmallerContained && rawTokens.length >= 3 && candTokens.length >= 3) || jaccard >= 0.75) && distanceKm <= VENUE_CONFIDENT_CONTAINED_KM) {
      status = 'matched';
      score = 90 + jaccard * 5 - distanceKm;
    } else if (exactSlug && distanceKm <= VENUE_UNCERTAIN_EXACT_KM) {
      status = 'uncertain';
      score = 70 - distanceKm;
    } else if ((substringMatch || allSmallerContained || jaccard >= 0.4) && distanceKm <= VENUE_UNCERTAIN_PARTIAL_KM) {
      status = 'uncertain';
      score = 50 + jaccard * 10 - distanceKm;
    } else if (distanceKm <= VENUE_UNCERTAIN_CLOSE_KM && sharedCount >= 1) {
      status = 'uncertain';
      score = 40 + jaccard * 10 - distanceKm;
    }

    if (status !== 'unmatched' && (!best || score > best.score)) {
      best = { status, candidate, score };
    }
  }

  return best
    ? { status: best.status, candidate: best.candidate }
    : { status: 'unmatched', candidate: null };
}

/**
 * Matches a Venue name without coordinates against the pre-loaded `/venues` catalog.
 * Resolves a unique exact normalized slug match to `'matched'`, and multiple exact
 * or confident partial token matches (`allSmallerContained` with `>= 2` tokens or
 * `jaccard >= 0.6`) to `'uncertain'`.
 *
 * @param {string} venueName
 * @param {Array<object>} [venuesCatalog=[]]
 * @param {{ filterCandidate?: Function }} [options={}]
 * @returns {{ status: 'matched' | 'uncertain' | 'unmatched', candidate: object | null }}
 */
export function matchVenueByNameOnly(venueName, venuesCatalog = [], options = {}) {
  const normalizedName = stripVenueSubSpace(venueName);
  const targetSlug = slugify(normalizedName);
  const targetTokens = tokenizeNormalized(normalizedName);
  const filterCandidate = typeof options?.filterCandidate === 'function' ? options.filterCandidate : null;
  const filteredCatalog = Array.isArray(venuesCatalog)
    ? (filterCandidate ? venuesCatalog.filter(v => v && filterCandidate(v)) : venuesCatalog)
    : [];

  if (!targetSlug || targetTokens.length === 0 || filteredCatalog.length === 0) {
    return { status: 'unmatched', candidate: null };
  }

  const exactMatches = filteredCatalog.filter(v => v && v.name && slugify(v.name) === targetSlug);
  if (exactMatches.length === 1) {
    return { status: 'matched', candidate: exactMatches[0] };
  }
  if (exactMatches.length > 1) {
    return { status: 'uncertain', candidate: exactMatches[0] };
  }

  if (isGenericVenueName(normalizedName)) {
    return { status: 'unmatched', candidate: null };
  }

  // Disambiguate multi-branch venues sharing a brand name (e.g. "ATI Martial Arts"
  // in Joondalup vs Claremont) when targetTokens are fully covered by name + address.
  const addressQualifiedMatches = [];
  for (const candidate of filteredCatalog) {
    if (!candidate || !candidate.name || !candidate.address) continue;
    const candNameTokens = tokenizeNormalized(candidate.name);
    const nameSim = computeTokenSimilarity(targetTokens, candNameTokens);
    if (nameSim.sharedCount < 1) continue;
    const combinedTokens = tokenizeNormalized(`${candidate.name} ${candidate.address}`);
    const combinedSet = new Set(combinedTokens);
    const allTargetInCombined = targetTokens.length >= 2 && targetTokens.every(t => combinedSet.has(t));
    if (allTargetInCombined && (nameSim.allSmallerContained || nameSim.sharedCount >= 2)) {
      addressQualifiedMatches.push({ candidate, score: nameSim.sharedCount * 10 + nameSim.jaccard * 5 });
    }
  }
  if (addressQualifiedMatches.length === 1) {
    return { status: 'matched', candidate: addressQualifiedMatches[0].candidate };
  }

  let best = null;
  let tiedCount = 0;
  for (const candidate of filteredCatalog) {
    if (!candidate || !candidate.name) continue;
    const candTokens = tokenizeNormalized(candidate.name);
    const { jaccard, sharedCount, allSmallerContained } = computeTokenSimilarity(targetTokens, candTokens);
    if (allSmallerContained || jaccard >= 0.6) {
      const score = jaccard * 10 + sharedCount;
      if (!best || score > best.score + 1e-9) {
        best = { candidate, score };
        tiedCount = 1;
      } else if (Math.abs(score - best.score) <= 1e-9) {
        tiedCount += 1;
      }
    }
  }

  if (!best || tiedCount > 1) {
    return { status: 'unmatched', candidate: null };
  }

  return { status: 'uncertain', candidate: best.candidate };
}

/**
 * Compares two Organizer names, ignoring case, punctuation, legal suffixes, and common words.
 * `isSimilar` only means the names share most of their words, which unrelated Organizers from
 * the same place often do ("City of Swan" and "Swan City Titans").
 *
 * @param {string} nameA
 * @param {string} nameB
 * @returns {{ isSame: boolean, isSimilar: boolean, jaccard: number }}
 */
export function compareOrganizerNames(nameA, nameB) {
  const tokensA = stripOrganizerNoise(tokenizeNormalized(nameA));
  const tokensB = stripOrganizerNoise(tokenizeNormalized(nameB));
  const { jaccard, allSmallerContained } = computeTokenSimilarity(tokensA, tokensB);
  return {
    isSame: tokensA.length > 0 && tokensA.join('_') === tokensB.join('_'),
    isSimilar: allSmallerContained || jaccard >= 0.5,
    jaccard
  };
}

/**
 * Matches a scraped Organizer reference against the pre-loaded `/organizers` catalog.
 * A council is only matched to a record with its own name, because sharing its place name
 * is no evidence that a club, or one of its own facilities, is the council.
 *
 * @param {{ id?: string, name?: string, coordinates?: { lat: number, lng: number } }} rawOrganizer
 * @param {Array<object>} [organizersCatalog=[]]
 * @returns {{ status: 'matched' | 'uncertain' | 'unmatched', candidate: object | null }}
 */
export function matchOrganizerCandidate(rawOrganizer = {}, organizersCatalog = []) {
  const rawName = String(rawOrganizer?.name || '').trim();
  const rawSlug = slugify(rawName);
  const isCouncil = Boolean(findCouncilByName(rawName));

  if ((!rawSlug && !rawOrganizer?.id) || !Array.isArray(organizersCatalog) || organizersCatalog.length === 0) {
    return { status: 'unmatched', candidate: null };
  }

  let best = null;

  for (const candidate of organizersCatalog) {
    if (!candidate || !candidate.id || !candidate.name) continue;
    const { isSame, isSimilar, jaccard } = compareOrganizerNames(rawName, candidate.name);
    const isSameId = Boolean(rawOrganizer.id) && rawOrganizer.id === candidate.id;

    let status = 'unmatched';
    let score = 0;

    if (isSameId || isSame) {
      status = 'matched';
      score = 100;
    } else if (isSimilar && !isCouncil) {
      status = 'uncertain';
      score = 50 + jaccard * 20;
    }

    if (status !== 'unmatched' && (!best || score > best.score)) {
      best = { status, candidate, score };
    }
  }

  return best
    ? { status: best.status, candidate: best.candidate }
    : { status: 'unmatched', candidate: null };
}

/**
 * Reconciles a sanitized Activity or Organizer listing against pre-loaded Firestore catalogs
 * and attaches `needs_review` and `review_reason` metadata. An uncertain Organizer match keeps the
 * name the source gave, unlinked, for an Admin to resolve.
 *
 * @param {object} listing
 * @param {{ venuesCatalog?: Array<object>, organizersCatalog?: Array<object> }} [catalog={}]
 * @param {'activity' | 'organizer'} [listingType='activity']
 * @param {{ isVenueConfirmed?: boolean }} [options={}] - `isVenueConfirmed` when the caller has
 *   already resolved the Venue, so that only the Organizer can need review
 * @returns {object}
 */
export function reconcileListingWithCatalog(
  listing,
  catalog = {},
  listingType = 'activity',
  { isVenueConfirmed = false } = {}
) {
  const venuesCatalog = catalog.venuesCatalog || [];
  const organizersCatalog = catalog.organizersCatalog || [];

  if (listingType === 'organizer') {
    const orgMatch = matchOrganizerCandidate(listing, organizersCatalog);
    if (orgMatch.status === 'matched' && orgMatch.candidate) {
      return {
        ...listing,
        id: orgMatch.candidate.id
      };
    }
    return {
      ...listing,
      needs_review: true,
      review_reason: 'crawler_created'
    };
  }

  const venueMatch = matchVenueCandidate(listing.venue, venuesCatalog);
  const organizerMatch = matchOrganizerCandidate(listing.organizer, organizersCatalog);

  let nextVenue;
  if ((venueMatch.status === 'matched' || venueMatch.status === 'uncertain') && venueMatch.candidate) {
    nextVenue = {
      id: venueMatch.candidate.id,
      name: venueMatch.candidate.name,
      coordinates: venueMatch.candidate.coordinates,
      geohash: venueMatch.candidate.geohash,
      google_place_id: venueMatch.candidate.google_place_id || null
    };
  } else {
    nextVenue = {
      ...listing.venue,
      id: null
    };
  }

  let nextOrganizer;
  if (organizerMatch.status === 'matched') {
    nextOrganizer = {
      id: organizerMatch.candidate.id,
      name: organizerMatch.candidate.name
    };
  } else if (organizerMatch.status === 'uncertain') {
    nextOrganizer = { ...listing.organizer, id: null };
  } else {
    nextOrganizer = listing.organizer ? { ...listing.organizer } : null;
  }

  let needsReview = false;
  let reviewReason = null;

  if (!isVenueConfirmed && venueMatch.status === 'unmatched') {
    needsReview = true;
    reviewReason = 'unmatched_venue';
  } else if (!isVenueConfirmed && venueMatch.status === 'uncertain') {
    needsReview = true;
    reviewReason = 'uncertain_venue_match';
  } else if (organizerMatch.status === 'unmatched') {
    needsReview = true;
    reviewReason = 'unmatched_organizer';
  } else if (organizerMatch.status === 'uncertain') {
    needsReview = true;
    reviewReason = 'uncertain_organizer_match';
  }

  return {
    ...listing,
    venue: nextVenue,
    organizer: nextOrganizer,
    needs_review: needsReview,
    review_reason: reviewReason
  };
}
