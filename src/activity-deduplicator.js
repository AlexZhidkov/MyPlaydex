/**
 * Ingestion-Time Activity Deduplication & Multi-Source Merging
 * Deduplicates incoming Activity Listings against existing /activities records,
 * retains the first-seen canonical document ID, tracks Source References, and
 * merges metadata using deterministic source precedence.
 */

import { calculateDistanceKm } from '../public/shared/discovery-engine.js';
import {
  clearPossibleDuplicateFlag,
  computeActivityExpireAt,
  isFallbackVenueOrCentroid
} from '../public/shared/listing-domain.js';
import { computeTokenSimilarity, tokenizeNormalized } from './entity-matcher.js';
import { PERTH_SUBURBS } from '../public/shared/perth-suburbs.js';
import {
  DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  reviewCatalogBorderlineDuplicates,
  reviewIngestionBorderlineDuplicates
} from './duplicate-activity-reviewer.js';
import { getStatedOrganizer, mergeActivityDocuments, restoreCuratedFields, slugify } from './sanitizer.js';
import { resolveOneOffSchedule, toOneOff } from './schedule-recurrence.js';

const SOURCE_PRIORITY = {
  eventbrite: 6,
  humanitix: 6,
  meetup: 5,
  venue_website: 4,
  council: 3,
  organizer_website: 2,
  facebook: 1
};

/** Sources whose Activities were extracted from a crawled Organizer or Venue website. */
export const WEBSITE_SOURCES = new Set(['organizer_website', 'venue_website']);

const INVALID_ORGANIZER_REVIEW_REASONS = new Set(['unmatched_organizer', 'uncertain_organizer_match']);

export { clearPossibleDuplicateFlag, isFallbackVenueOrCentroid };

/**
 * Returns deterministic source precedence rank (`eventbrite = humanitix > meetup > venue_website > council > organizer_website > facebook`).
 *
 * @param {string} [source]
 * @returns {number}
 */
export function getSourcePriority(source) {
  if (typeof source !== 'string' || !source.trim()) {
    return 0;
  }
  const normalized = source.trim().toLowerCase();
  if (normalized in SOURCE_PRIORITY) {
    return SOURCE_PRIORITY[normalized];
  }
  return SOURCE_PRIORITY.council;
}

/**
 * Builds a normalized `${source}_${source_id}` source key for an Activity or Source Reference.
 *
 * @param {object} [activity={}]
 * @returns {string}
 */
export function buildSourceKey(activity = {}) {
  if (typeof activity.source_key === 'string' && activity.source_key.trim()) {
    return activity.source_key.trim();
  }
  const cleanSource = typeof activity.source === 'string'
    ? activity.source.toLowerCase().replace(/[^a-z0-9_-]/g, '')
    : '';
  const cleanSourceId = activity.source_id !== undefined && activity.source_id !== null
    ? String(activity.source_id).replace(/[^a-zA-Z0-9_-]/g, '_')
    : '';
  if (cleanSource && cleanSourceId) {
    return `${cleanSource}_${cleanSourceId}`;
  }
  return typeof activity.id === 'string' ? activity.id : '';
}

function normalizeSourceReference(ref = {}) {
  const source = typeof ref.source === 'string' ? ref.source.toLowerCase().trim() : '';
  const sourceId = ref.source_id !== undefined && ref.source_id !== null ? String(ref.source_id) : '';
  const sourceKey = buildSourceKey({ ...ref, source, source_id: sourceId });
  const rawSourceUrl = ref.raw_source_url || ref.source_url || null;
  const verified = Boolean(ref.verified && ref.source_url);
  const sourceUrl = verified ? ref.source_url : null;

  return {
    source,
    source_id: sourceId,
    source_key: sourceKey,
    source_url: sourceUrl,
    raw_source_url: rawSourceUrl,
    verified
  };
}

/**
 * Extracts and deduplicates all Source Reference entries on an Activity document.
 *
 * @param {object} [activity={}]
 * @returns {Array<object>}
 */
export function extractSourceReferences(activity = {}) {
  const byKey = new Map();
  const existingSources = Array.isArray(activity.sources) ? activity.sources : [];

  for (const entry of existingSources) {
    const normalized = normalizeSourceReference(entry);
    if (normalized.source_key) {
      byKey.set(normalized.source_key, normalized);
    }
  }

  if (activity.source && activity.source_id) {
    const own = normalizeSourceReference(activity);
    if (own.source_key) {
      byKey.set(own.source_key, own);
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.source_key.localeCompare(b.source_key));
}

/**
 * Selects the primary Source Reference (`verified: true` first, then source priority).
 *
 * @param {Array<object>} [sources=[]]
 * @returns {object | null}
 */
export function selectPrimarySourceReference(sources = []) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return null;
  }

  const ranked = [...sources].sort((a, b) => {
    const verifiedDiff = Number(Boolean(b.verified)) - Number(Boolean(a.verified));
    if (verifiedDiff !== 0) return verifiedDiff;

    const priorityDiff = getSourcePriority(b.source) - getSourcePriority(a.source);
    if (priorityDiff !== 0) return priorityDiff;

    return String(a.source_key || '').localeCompare(String(b.source_key || ''));
  });

  return ranked[0];
}

function normalizeSourceComparisonUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'acontext',
  'ref',
  'ref_notif_type',
  'mibextid',
  'action_history',
  '__tn__'
]);

const VIRTUAL_VENUE_NAME_REGEX = /^(?:online|online[\s-]+event|virtual|virtual[\s-]+event|zoom|webinar|livestream)$/i;

function normalizeUrlForDuplicateComparison(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const host = parsed.host.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lowerKey = key.toLowerCase();
      if (
        TRACKING_QUERY_PARAMS.has(lowerKey) ||
        lowerKey.startsWith('utm_') ||
        lowerKey.startsWith('__cft__')
      ) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    return `${parsed.protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

function collectNormalizedSourceUrls(activity = {}) {
  const urls = new Set();
  const candidates = [activity.source_url, activity.raw_source_url];
  for (const ref of extractSourceReferences(activity)) {
    candidates.push(ref.source_url, ref.raw_source_url);
  }
  for (const raw of candidates) {
    const normalized = normalizeUrlForDuplicateComparison(raw);
    if (normalized) {
      urls.add(normalized);
    }
  }
  return urls;
}

function hasSharedNormalizedSourceUrls(urlsA, urlsB) {
  if (!urlsA || urlsA.size === 0 || !urlsB || urlsB.size === 0) return false;
  for (const url of urlsA) {
    if (urlsB.has(url)) {
      return true;
    }
  }
  return false;
}

/** Whether one Listing names the other's page as the place to book. */
function isLinkedByBooking(featA, featB) {
  const isBookedAt = (from, to) => {
    const bookingUrl = from.getNormalizedBookingUrl();
    return bookingUrl !== '' && to.getNormalizedSourceUrls().has(bookingUrl);
  };
  return isBookedAt(featA, featB) || isBookedAt(featB, featA);
}

function hasSharedNormalizedSourceUrl(a, b) {
  const urlsA = collectNormalizedSourceUrls(a);
  if (urlsA.size === 0) return false;
  const urlsB = collectNormalizedSourceUrls(b);
  return hasSharedNormalizedSourceUrls(urlsA, urlsB);
}

function buildActivityMatchFeatures(activity = {}) {
  const id = typeof activity?.id === 'string' ? activity.id : '';
  const sourceKey = buildSourceKey(activity);
  const allKeys = new Set();
  if (id) allKeys.add(id);
  if (sourceKey) allKeys.add(sourceKey);
  if (Array.isArray(activity?.source_keys)) {
    for (const key of activity.source_keys) {
      if (typeof key === 'string' && key) allKeys.add(key);
    }
  }
  if (Array.isArray(activity?.sources)) {
    for (const src of activity.sources) {
      if (typeof src?.source_key === 'string' && src.source_key) {
        allKeys.add(src.source_key);
      }
    }
  }

  const sched = activity?.schedule || {};
  const isWeekly = sched.recurrence === 'weekly';
  const startDate = typeof sched.start_date === 'string' && sched.start_date ? sched.start_date : null;
  const dayOfWeek = resolveDayOfWeek(sched);
  const startMinutes = parseMinutesSinceMidnight(sched.start_time);

  const notDupList = Array.isArray(activity?.not_duplicate_of) ? activity.not_duplicate_of : null;
  const notDuplicateSet = notDupList && notDupList.length > 0 ? new Set(notDupList) : null;

  const orgId = activity?.organizer?.id;
  const canonicalOrgId =
    orgId && !INVALID_ORGANIZER_REVIEW_REASONS.has(activity?.review_reason) ? orgId : null;

  let fallback;
  let explicitVenueSuburbs;
  let titleTokens;
  let titleSlug;
  let venueNameSlug;
  let isVirtualVenue;
  let normalizedSourceUrls;
  let normalizedBookingUrl;

  return {
    activity,
    id,
    sourceKey,
    allKeys,
    isWeekly,
    startDate,
    dayOfWeek,
    startMinutes,
    notDuplicateSet,
    canonicalOrgId,
    getFallback() {
      if (fallback === undefined) {
        fallback = isFallbackVenueOrCentroid(activity);
      }
      return fallback;
    },
    getExplicitVenueSuburbs() {
      if (explicitVenueSuburbs === undefined) {
        explicitVenueSuburbs = extractExplicitVenueSuburbs(activity);
      }
      return explicitVenueSuburbs;
    },
    getTitleTokens() {
      if (titleTokens === undefined) {
        titleTokens = tokenizeNormalized(activity?.title || '');
      }
      return titleTokens;
    },
    getTitleSlug() {
      if (titleSlug === undefined) {
        titleSlug = slugify(activity?.title || '');
      }
      return titleSlug;
    },
    getVenueNameSlug() {
      if (venueNameSlug === undefined) {
        venueNameSlug = normalizeVenueNameForDedup(activity?.venue?.name);
      }
      return venueNameSlug;
    },
    getIsVirtualVenue() {
      if (isVirtualVenue === undefined) {
        isVirtualVenue = isVirtualOrOnlineVenueName(activity?.venue?.name);
      }
      return isVirtualVenue;
    },
    getNormalizedBookingUrl() {
      if (normalizedBookingUrl === undefined) {
        normalizedBookingUrl = normalizeUrlForDuplicateComparison(activity?.booking_url);
      }
      return normalizedBookingUrl;
    },
    getNormalizedSourceUrls() {
      if (normalizedSourceUrls === undefined) {
        normalizedSourceUrls = collectNormalizedSourceUrls(activity);
      }
      return normalizedSourceUrls;
    }
  };
}

function addToIndexBucket(map, key, index) {
  if (key === null || key === undefined || key === '') return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(index);
}

function removeFromIndexBucket(map, key, index) {
  if (key === null || key === undefined || key === '') return;
  const set = map.get(key);
  if (!set) return;
  set.delete(index);
  if (set.size === 0) {
    map.delete(key);
  }
}

class CatalogMatchIndex {
  constructor(initialCatalog = []) {
    this.featuresByIndex = [];
    this.byKey = new Map();
    this.nonWeeklyByDate = new Map();
    this.nonWeeklyByDow = new Map();
    this.weeklyByDow = new Map();

    for (let i = 0; i < initialCatalog.length; i++) {
      this.add(i, initialCatalog[i]);
    }
  }

  add(index, doc) {
    const features = buildActivityMatchFeatures(doc);
    this.featuresByIndex[index] = features;

    for (const key of features.allKeys) {
      addToIndexBucket(this.byKey, key, index);
    }

    if (features.isWeekly) {
      if (features.dayOfWeek !== null) {
        addToIndexBucket(this.weeklyByDow, features.dayOfWeek, index);
      }
    } else {
      if (features.startDate) {
        addToIndexBucket(this.nonWeeklyByDate, features.startDate, index);
      }
      if (features.dayOfWeek !== null) {
        addToIndexBucket(this.nonWeeklyByDow, features.dayOfWeek, index);
      }
    }
  }

  update(index, nextDoc) {
    const oldFeatures = this.featuresByIndex[index];
    if (oldFeatures) {
      for (const key of oldFeatures.allKeys) {
        removeFromIndexBucket(this.byKey, key, index);
      }
      if (oldFeatures.isWeekly) {
        if (oldFeatures.dayOfWeek !== null) {
          removeFromIndexBucket(this.weeklyByDow, oldFeatures.dayOfWeek, index);
        }
      } else {
        if (oldFeatures.startDate) {
          removeFromIndexBucket(this.nonWeeklyByDate, oldFeatures.startDate, index);
        }
        if (oldFeatures.dayOfWeek !== null) {
          removeFromIndexBucket(this.nonWeeklyByDow, oldFeatures.dayOfWeek, index);
        }
      }
    }
    this.add(index, nextDoc);
  }

  getCandidateIndices(incomingFeatures) {
    const candidates = new Set();

    const addBucket = (map, key) => {
      if (key === null || key === undefined || key === '') return;
      const set = map.get(key);
      if (!set) return;
      for (const idx of set) {
        candidates.add(idx);
      }
    };

    addBucket(this.byKey, incomingFeatures.sourceKey);
    addBucket(this.byKey, incomingFeatures.id);

    if (incomingFeatures.isWeekly) {
      if (incomingFeatures.dayOfWeek !== null) {
        addBucket(this.weeklyByDow, incomingFeatures.dayOfWeek);
        addBucket(this.nonWeeklyByDow, incomingFeatures.dayOfWeek);
      }
    } else {
      if (incomingFeatures.startDate) {
        addBucket(this.nonWeeklyByDate, incomingFeatures.startDate);
      }
      if (incomingFeatures.dayOfWeek !== null) {
        addBucket(this.weeklyByDow, incomingFeatures.dayOfWeek);
      }
    }

    return candidates;
  }
}

function isSuppressedPairFeatures(featA, featB) {
  if (featA.notDuplicateSet) {
    if (
      (featB.id && featA.notDuplicateSet.has(featB.id)) ||
      (featB.sourceKey && featA.notDuplicateSet.has(featB.sourceKey))
    ) {
      return true;
    }
  }
  if (featB.notDuplicateSet) {
    if (
      (featA.id && featB.notDuplicateSet.has(featA.id)) ||
      (featA.sourceKey && featB.notDuplicateSet.has(featA.sourceKey))
    ) {
      return true;
    }
  }
  return false;
}

function normalizeVenueNameForDedup(name) {
  return typeof name === 'string' ? slugify(name) : '';
}

function isVirtualOrOnlineVenueName(name) {
  return typeof name === 'string' && VIRTUAL_VENUE_NAME_REGEX.test(name.trim());
}

const CONFLICTING_SUBURB_MIN_DISTANCE_KM = 2.0;
const CONFLICTING_COORD_TO_SUBURB_MIN_DISTANCE_KM = 3.0;

const SPECIFIC_PERTH_SUBURB_MATCHERS = (() => {
  const seen = new Set();
  const entries = [];
  for (const suburb of PERTH_SUBURBS) {
    const lowerName = String(suburb?.name || '').trim().toLowerCase();
    // Exclude generic "Perth" (metro city name frequently mixed with specific suburbs)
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

function extractSuburbsFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  let working = text.toLowerCase();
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

  return found;
}

function extractUrlPathText(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    return decodeURIComponent(parsed.pathname).replace(/[/\-_]+/g, ' ');
  } catch {
    return '';
  }
}

/**
 * Extracts explicit Greater Perth suburbs (excluding generic "Perth") from an Activity's
 * venue metadata (`venue.suburb`, then `venue.name` + `venue.address`), falling back to
 * source URL path segments (e.g. `/timetables/joondalup`) when venue fields name no suburb.
 * Never reads `organizer.name`, which may reflect a different branch or headquarters.
 *
 * @param {object} [activity={}]
 * @returns {Array<{ name: string, postcode: string, lat: number, lng: number }>}
 */
function extractExplicitVenueSuburbs(activity = {}) {
  const fromSuburbField = extractSuburbsFromText(activity.venue?.suburb);
  if (fromSuburbField.length > 0) {
    return fromSuburbField;
  }

  const venueText = [activity.venue?.name, activity.venue?.address]
    .filter(v => typeof v === 'string' && v.trim())
    .join(' ');
  const fromVenueText = extractSuburbsFromText(venueText);
  if (fromVenueText.length > 0) {
    return fromVenueText;
  }

  const urlCandidates = [activity.source_url, activity.raw_source_url];
  for (const ref of extractSourceReferences(activity)) {
    urlCandidates.push(ref.source_url, ref.raw_source_url);
  }
  const urlPathText = urlCandidates.map(extractUrlPathText).filter(Boolean).join(' ');
  return extractSuburbsFromText(urlPathText);
}

function hasConflictingActivityLocations(
  a,
  b,
  fallbackA,
  fallbackB,
  suburbsA = extractExplicitVenueSuburbs(a),
  suburbsB = extractExplicitVenueSuburbs(b)
) {
  if (suburbsA.length > 0 && suburbsB.length > 0) {
    let minDistKm = Infinity;
    for (const subA of suburbsA) {
      for (const subB of suburbsB) {
        if (subA.name.toLowerCase() === subB.name.toLowerCase()) {
          return false;
        }
        const distKm = calculateDistanceKm(subA, subB);
        if (distKm < minDistKm) {
          minDistKm = distKm;
        }
      }
    }
    if (minDistKm > CONFLICTING_SUBURB_MIN_DISTANCE_KM) {
      return true;
    }
  }

  if (!fallbackA && hasValidCoordinates(a.venue?.coordinates) && suburbsB.length > 0) {
    const minDistKm = Math.min(...suburbsB.map(subB => calculateDistanceKm(a.venue.coordinates, subB)));
    if (minDistKm > CONFLICTING_COORD_TO_SUBURB_MIN_DISTANCE_KM) {
      return true;
    }
  }

  if (!fallbackB && hasValidCoordinates(b.venue?.coordinates) && suburbsA.length > 0) {
    const minDistKm = Math.min(...suburbsA.map(subA => calculateDistanceKm(b.venue.coordinates, subA)));
    if (minDistKm > CONFLICTING_COORD_TO_SUBURB_MIN_DISTANCE_KM) {
      return true;
    }
  }

  return false;
}

/**
 * Reconciles existing `recurrence: 'weekly'` Activity records against cleanly
 * re-scraped `organizer_website` and PDF `Source Reference` URLs.
 *
 * @param {object} [params={}]
 * @param {Array<object>} [params.existingActivities=[]]
 * @param {Map<string, Set<string>>} [params.cleanUrlSourceKeys=new Map()]
 * @returns {{ deleteIds: Array<string>, prunedActivities: Array<object> }}
 */
export function reconcileStaleWeeklyActivities({
  existingActivities = [],
  cleanUrlSourceKeys = new Map()
} = {}) {
  if (!Array.isArray(existingActivities) || !(cleanUrlSourceKeys instanceof Map) || cleanUrlSourceKeys.size === 0) {
    return { deleteIds: [], prunedActivities: [] };
  }

  const normalizedCleanMap = new Map();
  for (const [url, keys] of cleanUrlSourceKeys.entries()) {
    const normUrl = normalizeSourceComparisonUrl(url);
    if (!normUrl) continue;
    const existingSet = normalizedCleanMap.get(normUrl) || new Set();
    for (const k of keys || []) {
      existingSet.add(k);
    }
    normalizedCleanMap.set(normUrl, existingSet);
  }

  const deleteIds = [];
  const prunedActivities = [];

  for (const activity of existingActivities) {
    if (!activity?.id) continue;
    if (activity.schedule?.recurrence !== 'weekly') continue;

    const refs = extractSourceReferences(activity);
    if (refs.length === 0) continue;

    const staleRefs = [];
    const keptRefs = [];

    for (const ref of refs) {
      const refNormUrl = normalizeSourceComparisonUrl(ref.raw_source_url || ref.source_url || '');
      const cleanKeysForUrl = ref.source === 'organizer_website' && refNormUrl
        ? normalizedCleanMap.get(refNormUrl)
        : null;

      if (cleanKeysForUrl && !cleanKeysForUrl.has(ref.source_key)) {
        staleRefs.push(ref);
      } else {
        keptRefs.push(ref);
      }
    }

    if (staleRefs.length === 0) continue;

    if (keptRefs.length === 0) {
      deleteIds.push(activity.id);
    } else {
      const primaryRef = selectPrimarySourceReference(keptRefs);
      prunedActivities.push({
        ...activity,
        source: primaryRef.source,
        source_id: primaryRef.source_id,
        source_key: primaryRef.source_key,
        source_url: primaryRef.source_url,
        raw_source_url: primaryRef.raw_source_url,
        verified: primaryRef.verified,
        sources: keptRefs,
        source_keys: keptRefs.map(r => r.source_key)
      });
    }
  }

  return { deleteIds, prunedActivities };
}

function hasValidCoordinates(coords) {
  return Boolean(
    coords &&
    typeof coords.lat === 'number' &&
    !Number.isNaN(coords.lat) &&
    typeof coords.lng === 'number' &&
    !Number.isNaN(coords.lng)
  );
}

function parseMinutesSinceMidnight(timeStr) {
  if (typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function resolveDayOfWeek(schedule = {}) {
  if (typeof schedule.day_of_week === 'number' && schedule.day_of_week >= 0 && schedule.day_of_week <= 6) {
    return schedule.day_of_week;
  }
  if (typeof schedule.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(schedule.start_date.trim())) {
    const parsed = new Date(`${schedule.start_date.trim()}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.getUTCDay();
    }
  }
  return null;
}

function hasSourceKey(candidate, sourceKey) {
  if (!sourceKey) return false;
  if (candidate.id === sourceKey) return true;
  if (buildSourceKey(candidate) === sourceKey) return true;
  if (Array.isArray(candidate.source_keys) && candidate.source_keys.includes(sourceKey)) return true;
  if (Array.isArray(candidate.sources) && candidate.sources.some(s => s.source_key === sourceKey)) return true;
  return false;
}

function isCanonicalOrganizerMatch(a, b) {
  const orgA = a.organizer?.id;
  const orgB = b.organizer?.id;
  if (!orgA || !orgB || orgA !== orgB) return false;
  if (INVALID_ORGANIZER_REVIEW_REASONS.has(a.review_reason) || INVALID_ORGANIZER_REVIEW_REASONS.has(b.review_reason)) {
    return false;
  }
  return true;
}

function isSuppressedDuplicatePair(a, b) {
  const listA = Array.isArray(a?.not_duplicate_of) ? a.not_duplicate_of : [];
  const listB = Array.isArray(b?.not_duplicate_of) ? b.not_duplicate_of : [];
  if (listA.length === 0 && listB.length === 0) return false;

  const idA = a?.id;
  const keyA = buildSourceKey(a);
  const idB = b?.id;
  const keyB = buildSourceKey(b);

  if ((idB && listA.includes(idB)) || (keyB && listA.includes(keyB))) {
    return true;
  }
  if ((idA && listB.includes(idA)) || (keyA && listB.includes(keyA))) {
    return true;
  }
  return false;
}

export function computePairComparisonSignals(incoming = {}, candidate = {}) {
  const schedA = incoming.schedule || {};
  const schedB = candidate.schedule || {};
  const isWeeklyA = schedA.recurrence === 'weekly';
  const isWeeklyB = schedB.recurrence === 'weekly';

  let scheduleDateMatches = false;
  if (!isWeeklyA && !isWeeklyB) {
    scheduleDateMatches = Boolean(
      schedA.start_date &&
      schedB.start_date &&
      schedA.start_date === schedB.start_date
    );
  } else {
    const dayA = resolveDayOfWeek(schedA);
    const dayB = resolveDayOfWeek(schedB);
    scheduleDateMatches = dayA !== null && dayB !== null && dayA === dayB;
  }

  const minA = parseMinutesSinceMidnight(schedA.start_time);
  const minB = parseMinutesSinceMidnight(schedB.start_time);
  const timeDiffMinutes = minA !== null && minB !== null ? Math.abs(minA - minB) : null;

  const fallbackA = isFallbackVenueOrCentroid(incoming);
  const fallbackB = isFallbackVenueOrCentroid(candidate);
  const sameCanonicalVenue = Boolean(
    !fallbackA &&
    !fallbackB &&
    ((incoming.venue?.id && candidate.venue?.id && incoming.venue.id === candidate.venue.id) ||
      (incoming.venue?.google_place_id && candidate.venue?.google_place_id && incoming.venue.google_place_id === candidate.venue.google_place_id))
  );

  let nonFallbackDistanceMeters = Infinity;
  if (!fallbackA && !fallbackB && hasValidCoordinates(incoming.venue?.coordinates) && hasValidCoordinates(candidate.venue?.coordinates)) {
    nonFallbackDistanceMeters = calculateDistanceKm(
      incoming.venue.coordinates,
      candidate.venue.coordinates
    ) * 1000;
  }

  const tokensA = tokenizeNormalized(incoming.title || '');
  const tokensB = tokenizeNormalized(candidate.title || '');
  const { jaccard, allSmallerContained } = computeTokenSimilarity(tokensA, tokensB);
  const sameOrg = isCanonicalOrganizerMatch(incoming, candidate);
  const sharedUrl = hasSharedNormalizedSourceUrl(incoming, candidate);

  return {
    minA,
    minB,
    scheduleDateMatches,
    timeDiffMinutes,
    fallbackA,
    fallbackB,
    sameCanonicalVenue,
    nonFallbackDistanceMeters,
    distanceMeters: Number.isFinite(nonFallbackDistanceMeters) ? Math.round(nonFallbackDistanceMeters) : null,
    tokensA,
    tokensB,
    jaccard: Number(jaccard.toFixed(2)),
    rawJaccard: jaccard,
    allSmallerContained,
    sameOrg,
    isOrganizerUnknown: !getStatedOrganizer(incoming) || !getStatedOrganizer(candidate),
    sharedUrl
  };
}

function evaluateCandidateMatch(
  incoming,
  candidate,
  featA = buildActivityMatchFeatures(incoming),
  featB = buildActivityMatchFeatures(candidate)
) {
  if (
    (featA.sourceKey && featB.allKeys.has(featA.sourceKey)) ||
    (featA.id && featB.id === featA.id)
  ) {
    return { action: 'merge', reason: 'source_key', score: 1000 };
  }

  if (isSuppressedPairFeatures(featA, featB)) {
    return { action: 'keep', reason: 'not_duplicate_of', score: 0 };
  }

  let scheduleDateMatches = false;
  if (!featA.isWeekly && !featB.isWeekly) {
    scheduleDateMatches = Boolean(
      featA.startDate &&
      featB.startDate &&
      featA.startDate === featB.startDate
    );
  } else {
    scheduleDateMatches =
      featA.dayOfWeek !== null &&
      featB.dayOfWeek !== null &&
      featA.dayOfWeek === featB.dayOfWeek;
  }

  if (!scheduleDateMatches) {
    return { action: 'keep', reason: 'different_date', score: 0 };
  }

  const minA = featA.startMinutes;
  const minB = featB.startMinutes;
  const timeDiff = minA !== null && minB !== null ? Math.abs(minA - minB) : null;
  if (timeDiff !== null && timeDiff > 60) {
    return { action: 'keep', reason: 'different_time', score: 0 };
  }

  const timesWithin30 = timeDiff !== null && timeDiff <= 30;
  const compareTitles = () => computeTokenSimilarity(featA.getTitleTokens(), featB.getTitleTokens());

  // A stored Venue can be wrong, so the link outranks where the two are said to be.
  if (timesWithin30 && isLinkedByBooking(featA, featB)) {
    const similarity = compareTitles();
    if (isStrongTitleMatch(similarity)) {
      return { action: 'merge', reason: 'booking_link', score: 490 + similarity.jaccard * 100 };
    }
  }

  const fallbackA = featA.getFallback();
  const fallbackB = featB.getFallback();
  const sameCanonicalVenue = Boolean(
    !fallbackA &&
    !fallbackB &&
    ((incoming.venue?.id && candidate.venue?.id && incoming.venue.id === candidate.venue.id) ||
      (incoming.venue?.google_place_id &&
        candidate.venue?.google_place_id &&
        incoming.venue.google_place_id === candidate.venue.google_place_id))
  );

  if (
    !sameCanonicalVenue &&
    hasConflictingActivityLocations(
      incoming,
      candidate,
      fallbackA,
      fallbackB,
      featA.getExplicitVenueSuburbs(),
      featB.getExplicitVenueSuburbs()
    )
  ) {
    return { action: 'keep', reason: 'different_location', score: 0 };
  }

  let nonFallbackDistanceMeters = Infinity;
  if (
    !fallbackA &&
    !fallbackB &&
    hasValidCoordinates(incoming.venue?.coordinates) &&
    hasValidCoordinates(candidate.venue?.coordinates)
  ) {
    nonFallbackDistanceMeters =
      calculateDistanceKm(incoming.venue.coordinates, candidate.venue.coordinates) * 1000;
  }

  const within250m = sameCanonicalVenue || nonFallbackDistanceMeters <= 250;
  const within500m = sameCanonicalVenue || nonFallbackDistanceMeters <= 500;
  const within2km = sameCanonicalVenue || nonFallbackDistanceMeters <= 2000;

  const titleSimilarity = compareTitles();
  const { jaccard } = titleSimilarity;
  const strongTitle = isStrongTitleMatch(titleSimilarity);
  const sameOrg = Boolean(
    featA.canonicalOrgId &&
    featB.canonicalOrgId &&
    featA.canonicalOrgId === featB.canonicalOrgId
  );
  const titleSlugA = featA.getTitleSlug();
  const exactNormalizedTitle = titleSlugA !== '' && titleSlugA === featB.getTitleSlug();
  const moderateTitle = jaccard >= 0.35;
  const weakTitle = jaccard >= 0.25;

  const bothMissingStartTime = minA === null && minB === null;
  const timesCompatibleForExactMerge = timesWithin30 || bothMissingStartTime;
  const venueNameA = featA.getVenueNameSlug();
  const sameNormalizedVenueName = venueNameA !== '' && venueNameA === featB.getVenueNameSlug();
  const bothVirtualVenue = sameNormalizedVenueName && featA.getIsVirtualVenue();

  if (timesWithin30 && within250m && (strongTitle || (sameOrg && moderateTitle))) {
    return {
      action: 'merge',
      reason: 'high_confidence',
      score: 500 + jaccard * 100 - (sameCanonicalVenue ? 0 : Math.min(nonFallbackDistanceMeters, 250) / 250)
    };
  }

  const hasSharedUrl = () =>
    hasSharedNormalizedSourceUrls(featA.getNormalizedSourceUrls(), featB.getNormalizedSourceUrls());

  if (
    (bothMissingStartTime && within250m && exactNormalizedTitle) ||
    (timesCompatibleForExactMerge && exactNormalizedTitle && (bothVirtualVenue || hasSharedUrl())) ||
    (timesWithin30 && sameOrg && strongTitle && hasSharedUrl())
  ) {
    return {
      action: 'merge',
      reason: 'high_confidence',
      score: (within250m ? 500 : 480) + jaccard * 100
    };
  }

  if (
    (within500m && (weakTitle || sameOrg)) ||
    ((fallbackA || fallbackB) && exactNormalizedTitle && (sameOrg || sameNormalizedVenueName)) ||
    (((fallbackA || fallbackB) || within2km) && (jaccard >= 0.45 || titleSimilarity.allSmallerContained))
  ) {
    return {
      action: 'flag_borderline',
      reason: 'possible_duplicate',
      score: 100 + jaccard * 50
    };
  }

  return { action: 'keep', reason: 'distinct', score: 0 };
}

function choosePreferredField(prevVal, nextVal, prevPriority, nextPriority, isSingleSameSource) {
  const prevEmpty = prevVal === undefined || prevVal === null || prevVal === '';
  const nextEmpty = nextVal === undefined || nextVal === null || nextVal === '';
  if (prevEmpty && nextEmpty) return prevVal;
  if (prevEmpty) return nextVal;
  if (nextEmpty) return prevVal;

  if (isSingleSameSource) {
    return nextVal;
  }

  return nextPriority > prevPriority ? nextVal : prevVal;
}

function getVenueCompletenessScore(doc) {
  if (!doc?.venue) return 0;
  let score = 0;
  if (!isFallbackVenueOrCentroid(doc)) score += 4;
  if (doc.venue.google_place_id) score += 2;
  if (doc.venue.address) score += 1;
  return score;
}

function hasLinkedOrganizer(doc) {
  return Boolean(doc.organizer?.id) && !INVALID_ORGANIZER_REVIEW_REASONS.has(doc.review_reason);
}

function isStrongTitleMatch({ jaccard, allSmallerContained }) {
  return jaccard >= 0.65 || allSmallerContained;
}

function getOrganizerCompletenessScore(doc) {
  if (!doc?.organizer?.name) return 0;
  if (!getStatedOrganizer(doc)) return 1;
  if (!hasLinkedOrganizer(doc)) return 2;
  return doc.organizer.google_place_id ? 4 : 3;
}

function getCostCompletenessScore(doc) {
  if (!doc?.cost) return 0;
  if (typeof doc.cost.display_price === 'string' && doc.cost.display_price.trim()) return 2;
  if (doc.cost.is_free === true) return 1;
  return 0;
}

/**
 * Weekly absorbs a dated occurrence (ADR 0010), so a one-off mislabelled as weekly would erase
 * the other side's real date. Both sides describe the same Activity, so the text of either one
 * can expose the mislabelling. A date the other side already states outranks one read from text.
 *
 * @returns {[object | undefined, object | undefined]} Existing and incoming schedules, corrected
 */
function withoutMislabelledWeekly(existingDoc, incomingDoc) {
  const title = `${existingDoc.title || ''}\n${incomingDoc.title || ''}`;
  const description = `${existingDoc.description || ''}\n${incomingDoc.description || ''}`;
  const readAtMs = toTimestampMillis(incomingDoc.updated_at);
  const referenceDate = Number.isFinite(readAtMs) ? readAtMs : Date.now();

  const correct = (schedule, otherSchedule) => {
    const resolved = resolveOneOffSchedule({ schedule, title, description, referenceDate });
    const otherIsDated = otherSchedule?.recurrence !== 'weekly' && Boolean(otherSchedule?.start_date);
    return resolved !== schedule && otherIsDated ? toOneOff(schedule) : resolved;
  };
  return [
    correct(existingDoc.schedule, incomingDoc.schedule),
    correct(incomingDoc.schedule, existingDoc.schedule)
  ];
}

function mergeSchedule(prevSchedule = {}, nextSchedule = {}, { prevPriority = 0, nextPriority = 0, isSingleSameSource = false } = {}) {
  const isWeekly = prevSchedule.recurrence === 'weekly' || nextSchedule.recurrence === 'weekly';

  if (isWeekly) {
    const weeklySide = prevSchedule.recurrence === 'weekly' ? prevSchedule : nextSchedule;
    const otherSide = prevSchedule.recurrence === 'weekly' ? nextSchedule : prevSchedule;
    return {
      recurrence: 'weekly',
      start_date: weeklySide.start_date ?? null,
      start_time: weeklySide.start_time || otherSide.start_time || null,
      end_date: null,
      end_time: weeklySide.end_time || otherSide.end_time || null,
      day_of_week: weeklySide.day_of_week ?? otherSide.day_of_week ?? resolveDayOfWeek(weeklySide) ?? resolveDayOfWeek(otherSide)
    };
  }

  return {
    recurrence: 'none',
    start_date: isSingleSameSource ? (nextSchedule.start_date || prevSchedule.start_date || null) : (prevSchedule.start_date || nextSchedule.start_date || null),
    start_time: choosePreferredField(prevSchedule.start_time, nextSchedule.start_time, prevPriority, nextPriority, isSingleSameSource) || null,
    end_date: isSingleSameSource ? (nextSchedule.end_date || prevSchedule.end_date || null) : (prevSchedule.end_date || nextSchedule.end_date || null),
    end_time: choosePreferredField(prevSchedule.end_time, nextSchedule.end_time, prevPriority, nextPriority, isSingleSameSource) || null,
    day_of_week: prevSchedule.day_of_week ?? nextSchedule.day_of_week ?? null
  };
}

function mergeDemographics(prevDemo = {}, nextDemo = {}, { prevPriority = 0, nextPriority = 0, isSingleSameSource = false } = {}) {
  const pickSpecific = (a, b) => {
    const aSpec = a && a !== 'all';
    const bSpec = b && b !== 'all';
    if (aSpec && !bSpec) return a;
    if (bSpec && !aSpec) return b;
    if (isSingleSameSource && bSpec) return b;
    return nextPriority > prevPriority ? (b || a || 'all') : (a || b || 'all');
  };
  return {
    gender: pickSpecific(prevDemo.gender, nextDemo.gender),
    age: pickSpecific(prevDemo.age, nextDemo.age)
  };
}

/**
 * Deterministically merges an incoming Activity into an existing canonical Activity,
 * retaining the first-seen `id`, combining `sources`/`source_keys`, selecting primary
 * `source_url`, and preserving human-approved curation (`needs_review === false`).
 *
 * @param {object} existingDoc
 * @param {object} incomingDoc
 * @returns {object}
 */
export function mergeMatchedActivities(existingDoc, incomingDoc) {
  const existingSources = extractSourceReferences(existingDoc);
  const combinedSourcesMap = new Map();
  for (const ref of existingSources) {
    combinedSourcesMap.set(ref.source_key, ref);
  }
  for (const ref of extractSourceReferences(incomingDoc)) {
    combinedSourcesMap.set(ref.source_key, ref);
  }
  const sources = Array.from(combinedSourcesMap.values()).sort((a, b) => a.source_key.localeCompare(b.source_key));
  const sourceKeys = sources.map(s => s.source_key);
  const primaryRef = selectPrimarySourceReference(sources);

  const prevPriority = Math.max(
    getSourcePriority(existingDoc.source),
    ...existingSources.map(s => getSourcePriority(s.source))
  );
  const nextPriority = getSourcePriority(incomingDoc.source);
  const isSingleSameSource = existingSources.length <= 1 && buildSourceKey(existingDoc) === buildSourceKey(incomingDoc);
  const priorityCtx = { prevPriority, nextPriority, isSingleSameSource };

  const venueScoreA = getVenueCompletenessScore(existingDoc);
  const venueScoreB = getVenueCompletenessScore(incomingDoc);
  const useIncomingVenue = isSingleSameSource
    ? venueScoreB >= venueScoreA
    : (venueScoreB > venueScoreA || (venueScoreB === venueScoreA && nextPriority > prevPriority));

  const orgScoreA = getOrganizerCompletenessScore(existingDoc);
  const orgScoreB = getOrganizerCompletenessScore(incomingDoc);
  // A re-crawl that names an Organizer without linking it withdraws the link of an earlier crawl,
  // and one that names none withdraws a title that was stored in its place.
  const isLinkWithdrawn = !incomingDoc.organizer?.id &&
    Boolean(incomingDoc.organizer?.name || !getStatedOrganizer(existingDoc));
  const useIncomingOrg = isSingleSameSource
    ? (isLinkWithdrawn || orgScoreB >= orgScoreA)
    : (orgScoreB > orgScoreA || (orgScoreB === orgScoreA && nextPriority > prevPriority));

  const costScoreA = getCostCompletenessScore(existingDoc);
  const costScoreB = getCostCompletenessScore(incomingDoc);
  const useIncomingCost = isSingleSameSource
    ? costScoreB >= costScoreA
    : (costScoreB > costScoreA || (costScoreB === costScoreA && nextPriority > prevPriority));

  const mergedSchedule = mergeSchedule(
    ...withoutMislabelledWeekly(existingDoc, incomingDoc),
    priorityCtx
  );

  const chosenVenue = useIncomingVenue ? incomingDoc.venue : existingDoc.venue;
  const chosenOrganizer = useIncomingOrg ? incomingDoc.organizer : existingDoc.organizer;
  const chosenCost = useIncomingCost ? incomingDoc.cost : existingDoc.cost;
  const chosenDescription = choosePreferredField(existingDoc.description, incomingDoc.description, prevPriority, nextPriority, isSingleSameSource) || '';
  const chosenDemographics = mergeDemographics(existingDoc.demographics, incomingDoc.demographics, priorityCtx);
  const chosenTitle = choosePreferredField(existingDoc.title, incomingDoc.title, prevPriority, nextPriority, isSingleSameSource) || existingDoc.title || incomingDoc.title;

  const existingPointsToIncoming = Boolean(
    existingDoc.duplicate_candidate_id &&
    (existingDoc.duplicate_candidate_id === incomingDoc.id || hasSourceKey(incomingDoc, existingDoc.duplicate_candidate_id))
  );
  const incomingPointsToExisting = Boolean(
    incomingDoc.duplicate_candidate_id &&
    (incomingDoc.duplicate_candidate_id === existingDoc.id || hasSourceKey(existingDoc, incomingDoc.duplicate_candidate_id))
  );

  const deriveRemainingReviewReason = (baseReason) => {
    if (baseReason && baseReason !== 'possible_duplicate') {
      return baseReason;
    }
    if (isFallbackVenueOrCentroid({ ...existingDoc, venue: chosenVenue, review_reason: null })) {
      return 'unmatched_venue';
    }
    if (!mergedSchedule.start_time) {
      return 'missing_start_time';
    }
    return null;
  };

  let needsReview;
  let reviewReason;
  let duplicateCandidateId = existingDoc.duplicate_candidate_id || null;

  if (existingDoc.needs_review === false) {
    needsReview = false;
    reviewReason = null;
    duplicateCandidateId = null;
  } else if (existingDoc.review_reason === 'possible_duplicate') {
    if (existingPointsToIncoming) {
      duplicateCandidateId = null;
      const incomingBaseReason = incomingPointsToExisting ? null : incomingDoc.review_reason;
      reviewReason = deriveRemainingReviewReason(useIncomingVenue ? incomingBaseReason : null);
      needsReview = Boolean(reviewReason);
    } else {
      needsReview = true;
      reviewReason = 'possible_duplicate';
      duplicateCandidateId = existingDoc.duplicate_candidate_id || null;
    }
  } else if (useIncomingVenue) {
    if (incomingDoc.review_reason === 'possible_duplicate' && incomingPointsToExisting) {
      reviewReason = deriveRemainingReviewReason(existingDoc.review_reason);
      needsReview = Boolean(reviewReason);
      duplicateCandidateId = null;
    } else {
      needsReview = Boolean(incomingDoc.needs_review);
      reviewReason = incomingDoc.review_reason || null;
    }
  } else {
    needsReview = Boolean(existingDoc.needs_review);
    reviewReason = existingDoc.review_reason || null;
  }

  const organizerDoc = useIncomingOrg ? incomingDoc : existingDoc;
  if (INVALID_ORGANIZER_REVIEW_REASONS.has(reviewReason) && hasLinkedOrganizer(organizerDoc) && getStatedOrganizer(organizerDoc)) {
    // The other record supplied the Organizer that this review was about.
    reviewReason = deriveRemainingReviewReason(null);
    needsReview = Boolean(reviewReason);
  }

  const hadDuplicateMetadata = Boolean(
    existingDoc.duplicate_candidate_id ||
    incomingDoc.duplicate_candidate_id ||
    existingDoc.duplicate_review ||
    incomingDoc.duplicate_review
  );

  const nextForMerge = {
    ...incomingDoc,
    id: existingDoc.id,
    source: existingDoc.source || incomingDoc.source,
    source_id: existingDoc.source_id || incomingDoc.source_id,
    source_url: primaryRef ? primaryRef.source_url : (incomingDoc.source_url || null),
    raw_source_url: primaryRef ? primaryRef.raw_source_url : (incomingDoc.raw_source_url || null),
    verified: primaryRef ? primaryRef.verified : Boolean(incomingDoc.verified),
    sources,
    source_keys: sourceKeys,
    title: chosenTitle,
    description: chosenDescription,
    venue: chosenVenue,
    organizer: chosenOrganizer,
    schedule: mergedSchedule,
    expire_at: mergedSchedule.recurrence === 'weekly'
      ? null
      : (incomingDoc.expire_at ?? existingDoc.expire_at ?? computeActivityExpireAt(mergedSchedule)),
    cost: chosenCost,
    demographics: chosenDemographics,
    needs_review: needsReview,
    review_reason: reviewReason,
    ...(duplicateCandidateId
      ? { duplicate_candidate_id: duplicateCandidateId }
      : hadDuplicateMetadata
        ? { duplicate_candidate_id: null, duplicate_review: null }
        : {})
  };

  return mergeActivityDocuments(existingDoc, nextForMerge);
}

function findBestCandidateMatch(incoming, catalog, index = null) {
  let bestMergeIndex = -1;
  let bestMergeMatch = null;
  let bestBorderlineIndex = -1;
  let bestBorderlineMatch = null;

  const incomingFeatures = buildActivityMatchFeatures(incoming);
  const candidateIndices = index ? index.getCandidateIndices(incomingFeatures) : null;

  const considerCandidate = (i) => {
    const candidate = catalog[i];
    const candidateFeatures = index ? index.featuresByIndex[i] : undefined;
    const evaluation = evaluateCandidateMatch(incoming, candidate, incomingFeatures, candidateFeatures);
    if (evaluation.action === 'merge') {
      if (
        !bestMergeMatch ||
        evaluation.score > bestMergeMatch.score ||
        (evaluation.score === bestMergeMatch.score && i < bestMergeIndex)
      ) {
        bestMergeMatch = evaluation;
        bestMergeIndex = i;
      }
    } else if (evaluation.action === 'flag_borderline') {
      if (
        !bestBorderlineMatch ||
        evaluation.score > bestBorderlineMatch.score ||
        (evaluation.score === bestBorderlineMatch.score && i < bestBorderlineIndex)
      ) {
        bestBorderlineMatch = evaluation;
        bestBorderlineIndex = i;
      }
    }
  };

  if (candidateIndices) {
    for (const i of candidateIndices) {
      considerCandidate(i);
    }
  } else {
    for (let i = 0; i < catalog.length; i++) {
      considerCandidate(i);
    }
  }

  return { bestMergeIndex, bestMergeMatch, bestBorderlineIndex, bestBorderlineMatch };
}

/**
 * Converts any stored timestamp shape (Firestore Timestamp, Date, ISO string) to epoch
 * milliseconds, or Infinity when it is missing or invalid.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function toTimestampMillis(value) {
  if (value === undefined || value === null) return Infinity;
  if (typeof value?.toMillis === 'function') {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : Infinity;
  }
  if (typeof value?.toDate === 'function') {
    const ms = value.toDate().getTime();
    return Number.isFinite(ms) ? ms : Infinity;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : Infinity;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : Infinity;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Infinity;
  }
  if (typeof value === 'object' && typeof value.seconds === 'number') {
    const ms = value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
    return Number.isFinite(ms) ? ms : Infinity;
  }
  return Infinity;
}

/**
 * Deduplicates incoming Activity documents against an existing /activities catalog.
 *
 * @param {Array<object>} [incomingActivities=[]]
 * @param {Array<object>} [existingActivities=[]]
 * @returns {{ activitiesToUpsert: Array<object>, catalog: Array<object>, stats: object }}
 */
export function deduplicateActivities(incomingActivities = [], existingActivities = []) {
  const catalog = existingActivities.map(doc => ({ ...doc }));
  const matchIndex = new CatalogMatchIndex(catalog);
  const upsertMap = new Map();
  const merges = [];
  const stats = {
    total: incomingActivities.length,
    merged: 0,
    flaggedBorderline: 0,
    distinct: 0,
    idempotentSourceHits: 0
  };

  for (const incoming of incomingActivities) {
    const {
      bestMergeIndex,
      bestMergeMatch,
      bestBorderlineIndex
    } = findBestCandidateMatch(incoming, catalog, matchIndex);

    if (bestMergeIndex !== -1) {
      const merged = mergeMatchedActivities(catalog[bestMergeIndex], incoming);
      const existingCurated = Array.isArray(catalog[bestMergeIndex].curated_fields)
        ? catalog[bestMergeIndex].curated_fields
        : [];
      const survivorWasCurated =
        catalog[bestMergeIndex].needs_review === false ||
        existingCurated.includes('organizer');
      merges.push({
        incomingId: incoming?.id || null,
        survivorId: merged?.id || null,
        survivorWasCurated,
        reason: bestMergeMatch.reason
      });
      catalog[bestMergeIndex] = merged;
      matchIndex.update(bestMergeIndex, merged);
      upsertMap.set(merged.id, merged);
      stats.merged += 1;
      if (bestMergeMatch.reason === 'source_key') {
        stats.idempotentSourceHits += 1;
      }
      continue;
    }

    const ownSources = extractSourceReferences(incoming);
    const prepared = {
      ...incoming,
      sources: ownSources,
      source_keys: ownSources.map(s => s.source_key)
    };

    if (bestBorderlineIndex !== -1) {
      prepared.needs_review = true;
      prepared.review_reason = 'possible_duplicate';
      prepared.duplicate_candidate_id = catalog[bestBorderlineIndex].id;
      stats.flaggedBorderline += 1;
    } else {
      stats.distinct += 1;
    }

    const nextIndex = catalog.length;
    catalog.push(prepared);
    matchIndex.add(nextIndex, prepared);
    upsertMap.set(prepared.id, prepared);
  }

  return {
    activitiesToUpsert: Array.from(upsertMap.values()),
    catalog,
    stats,
    merges
  };
}

function flagBorderlineDoc(doc, candidate, dirtyIds, borderlinePairs) {
  const alreadyFlagged = doc.needs_review === true &&
    doc.review_reason === 'possible_duplicate' &&
    doc.duplicate_candidate_id === candidate.id;

  const updatedDoc = alreadyFlagged
    ? { ...doc }
    : {
        ...doc,
        needs_review: true,
        review_reason: 'possible_duplicate',
        duplicate_candidate_id: candidate.id
      };

  if (!alreadyFlagged) {
    dirtyIds.add(doc.id);
  }

  borderlinePairs.push({
    activityId: doc.id,
    title: doc.title || '',
    candidateId: candidate.id,
    candidateTitle: candidate.title || '',
    alreadyFlagged
  });

  return updatedDoc;
}

/**
 * Checks whether two records are the same Activity by the high-confidence rule (ADR 0010).
 *
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
export function isSameActivity(a, b) {
  return evaluateCandidateMatch(a, b).action === 'merge';
}

/**
 * Merges two records of the same Activity into the first-seen one (ADR 0010).
 *
 * @param {object} a
 * @param {object} b
 * @returns {{ survivor: object, redundantId: string }}
 */
export function mergeDuplicatePair(a, b) {
  const [first, second] = [a, b].sort(compareActivitySurvivorOrder);
  return { survivor: mergeClusterPair(first, second), redundantId: second.id };
}

function mergeClusterPair(survivor, doc) {
  const survivorCuratedCount = Array.isArray(survivor.curated_fields) ? survivor.curated_fields.length : 0;
  const docCuratedCount = Array.isArray(doc.curated_fields) ? doc.curated_fields.length : 0;
  const preferDocAsCuratedAnchor =
    (survivor.needs_review !== false && doc.needs_review === false) ||
    (survivorCuratedCount === 0 && docCuratedCount > 0);

  if (preferDocAsCuratedAnchor) {
    // Keep the first-seen survivor identity/created_at and both Source References while preserving approved/field-level curation
    const combinedRefs = [
      ...extractSourceReferences(survivor),
      ...extractSourceReferences(doc)
    ];
    const curatedAnchor = {
      ...doc,
      id: survivor.id,
      source: survivor.source,
      source_id: survivor.source_id,
      sources: combinedRefs,
      source_keys: Array.from(new Set(combinedRefs.map(r => r.source_key))).sort(),
      created_at: survivor.created_at
    };
    return mergeKeepingCuration(curatedAnchor, survivor);
  }
  return mergeKeepingCuration(survivor, doc);
}

/** Keeps the Admin-curated fields of both records; where both curated a field, the anchor's wins. */
function mergeKeepingCuration(anchor, other) {
  const merged = mergeMatchedActivities(anchor, other);
  return restoreCuratedFields(anchor, restoreCuratedFields(other, merged));
}

/**
 * Plans a deduplication pass across an existing /activities catalog, grouping
 * high-confidence duplicate clusters into their first-seen canonical survivor
 * and flagging borderline pairs as Unreviewed Listing without deleting them.
 *
 * @param {Array<object>} [existingActivities=[]]
 * @returns {object} Deduplication plan with clusters, borderlinePairs, updates, deletes, and stats
 */
function compareActivitySurvivorOrder(a, b) {
  const aMs = toTimestampMillis(a?.created_at);
  const bMs = toTimestampMillis(b?.created_at);
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;

  const curationDiff = Number(b?.needs_review === false) - Number(a?.needs_review === false);
  if (curationDiff !== 0) return curationDiff;

  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function planActivityDeduplication(existingActivities = []) {
  const count = Array.isArray(existingActivities) ? existingActivities.length : 0;
  if (count <= 1) {
    return {
      scannedCount: count,
      clusters: [],
      borderlinePairs: [],
      activitiesToUpdate: [],
      activityIdsToDelete: [],
      stats: {
        scanned: count,
        clusters: 0,
        mergedDocuments: 0,
        deletedDocuments: 0,
        borderlineFlagged: 0,
        borderlinePairs: 0,
        unchanged: count
      }
    };
  }

  const sorted = [...existingActivities].sort(compareActivitySurvivorOrder);

  const catalog = [];
  const matchIndex = new CatalogMatchIndex();
  const clustersBySurvivorId = new Map();
  const borderlinePairs = [];
  const dirtyIds = new Set();
  const deletedIds = [];

  for (const doc of sorted) {
    const { bestMergeIndex, bestBorderlineIndex } = findBestCandidateMatch(doc, catalog, matchIndex);

    if (bestMergeIndex !== -1) {
      const survivor = catalog[bestMergeIndex];
      const merged = mergeClusterPair(survivor, doc);
      catalog[bestMergeIndex] = merged;
      matchIndex.update(bestMergeIndex, merged);
      dirtyIds.add(survivor.id);

      if (doc.id && doc.id !== survivor.id) {
        deletedIds.push(doc.id);
        if (!clustersBySurvivorId.has(survivor.id)) {
          clustersBySurvivorId.set(survivor.id, { mergedIds: [] });
        }
        clustersBySurvivorId.get(survivor.id).mergedIds.push(doc.id);
      }
      continue;
    }

    if (bestBorderlineIndex !== -1) {
      const candidate = catalog[bestBorderlineIndex];
      if (doc.needs_review !== false) {
        const flagged = flagBorderlineDoc(doc, candidate, dirtyIds, borderlinePairs);
        const nextIndex = catalog.length;
        catalog.push(flagged);
        matchIndex.add(nextIndex, flagged);
      } else {
        const nextIndex = catalog.length;
        const copy = { ...doc };
        catalog.push(copy);
        matchIndex.add(nextIndex, copy);
        if (candidate.needs_review !== false) {
          const flaggedCandidate = flagBorderlineDoc(candidate, doc, dirtyIds, borderlinePairs);
          catalog[bestBorderlineIndex] = flaggedCandidate;
          matchIndex.update(bestBorderlineIndex, flaggedCandidate);
        }
      }
      continue;
    }

    const nextIndex = catalog.length;
    const copy = { ...doc };
    catalog.push(copy);
    matchIndex.add(nextIndex, copy);
  }

  const catalogById = new Map(catalog.map(doc => [doc.id, doc]));
  const activeBorderlineFlaggedIds = new Set(borderlinePairs.map(pair => pair.activityId));
  let staleFlagsCleared = 0;

  const clusterMergedInto = new Map();
  for (const [survivorId, entry] of clustersBySurvivorId.entries()) {
    for (const mergedId of entry.mergedIds) {
      if (mergedId && survivorId && mergedId !== survivorId) {
        clusterMergedInto.set(mergedId, survivorId);
      }
    }
  }
  if (clusterMergedInto.size > 0 || deletedIds.length > 0) {
    const reconciled = reconcileDanglingDuplicateReferences({
      catalog,
      mergedInto: clusterMergedInto,
      deletedIds: new Set(deletedIds)
    });
    catalog.splice(0, catalog.length, ...reconciled.catalog);
    for (const updated of reconciled.updatedActivities) {
      catalogById.set(updated.id, updated);
      dirtyIds.add(updated.id);
      if (updated.review_reason !== 'possible_duplicate') {
        staleFlagsCleared += 1;
      }
    }
  }

  for (let i = 0; i < catalog.length; i++) {
    const doc = catalog[i];
    if (doc.review_reason !== 'possible_duplicate' && !doc.duplicate_candidate_id) {
      continue;
    }
    if (activeBorderlineFlaggedIds.has(doc.id)) {
      continue;
    }
    const target = doc.duplicate_candidate_id ? catalogById.get(doc.duplicate_candidate_id) : null;
    if (!target || evaluateCandidateMatch(doc, target).action === 'keep') {
      const cleared = clearPossibleDuplicateFlag(doc);
      catalog[i] = cleared;
      catalogById.set(cleared.id, cleared);
      dirtyIds.add(cleared.id);
      staleFlagsCleared += 1;
    }
  }

  const clusters = Array.from(clustersBySurvivorId.entries()).map(([survivorId, entry]) => {
    const finalDoc = catalogById.get(survivorId) || {};
    return {
      survivorId,
      title: finalDoc.title || '',
      redundantIds: entry.mergedIds,
      primarySourceUrl: finalDoc.source_url || null,
      verified: Boolean(finalDoc.verified),
      recurrence: finalDoc.schedule?.recurrence || 'none',
      sources: finalDoc.sources || extractSourceReferences(finalDoc),
      sourceKeys: finalDoc.source_keys || []
    };
  });

  const activitiesToUpdate = catalog.filter(doc => dirtyIds.has(doc.id));

  return {
    scannedCount: count,
    clusters,
    borderlinePairs,
    activitiesToUpdate,
    activityIdsToDelete: deletedIds,
    stats: {
      scanned: count,
      clusters: clusters.length,
      mergedDocuments: deletedIds.length,
      deletedDocuments: deletedIds.length,
      borderlineFlagged: borderlinePairs.filter(p => !p.alreadyFlagged).length,
      borderlinePairs: borderlinePairs.length,
      staleFlagsCleared,
      unchanged: catalog.length - dirtyIds.size
    }
  };
}

const REVIEW_OPS = {
  clearPossibleDuplicateFlag,
  compareActivitySurvivorOrder,
  computePairComparisonSignals,
  extractSourceReferences,
  isSuppressedDuplicatePair,
  mergeClusterPair,
  reconcileDanglingDuplicateReferences
};

/**
 * Runs deterministic catalog deduplication followed by optional Gemini Decision 2 borderline review.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function deduplicateCatalog({
  existingActivities = [],
  decisionClient = null,
  geminiClient = null,
  noLlm = false,
  recheck = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console
} = {}) {
  const basePlan = planActivityDeduplication(existingActivities);
  const activeClient = noLlm ? null : (decisionClient || geminiClient);
  return reviewCatalogBorderlineDuplicates({
    plan: basePlan,
    activities: existingActivities,
    decisionClient: activeClient,
    recheck,
    concurrency,
    now,
    logger,
    ops: REVIEW_OPS
  });
}

/**
 * Runs deterministic ingestion deduplication followed by optional Gemini Decision 2 borderline review,
 * returning one uniform `merges` / `activitiesToUpsert` / `deleteIds` delta.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function deduplicateAndReviewIngestion({
  incoming = [],
  catalog = [],
  persistedIds = [],
  decisionClient = null,
  geminiClient = null,
  noLlm = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console
} = {}) {
  const dedupResult = deduplicateActivities(incoming, catalog);
  const reviewed = await reviewIngestionBorderlineDuplicates({
    activitiesToUpsert: dedupResult.activitiesToUpsert,
    catalog: dedupResult.catalog,
    existingIds: persistedIds,
    decisionClient: decisionClient || geminiClient,
    noLlm,
    concurrency,
    now,
    logger,
    ops: REVIEW_OPS
  });

  return {
    catalog: reviewed.catalog,
    activitiesToUpsert: reviewed.activitiesToUpsert,
    deleteIds: reviewed.activityIdsToDelete,
    merges: [...dedupResult.merges, ...reviewed.merges],
    stats: dedupResult.stats,
    llmReview: reviewed.llmReview
  };
}

/**
 * Runs optional Gemini Decision 2 borderline review over already-staged Activities (e.g. during committer flush),
 * returning the same uniform `merges` / `activitiesToUpsert` / `deleteIds` delta.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function reviewStagedActivities({
  stagedActivities = [],
  catalog = [],
  persistedIds = [],
  decisionClient = null,
  geminiClient = null,
  noLlm = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console
} = {}) {
  const reviewed = await reviewIngestionBorderlineDuplicates({
    activitiesToUpsert: stagedActivities,
    catalog,
    existingIds: persistedIds,
    decisionClient: decisionClient || geminiClient,
    noLlm,
    concurrency,
    now,
    logger,
    ops: REVIEW_OPS
  });

  return {
    catalog: reviewed.catalog,
    activitiesToUpsert: reviewed.activitiesToUpsert,
    deleteIds: reviewed.activityIdsToDelete,
    merges: reviewed.merges,
    llmReview: reviewed.llmReview
  };
}

function resolveMergedSurvivorId(candidateId, mergedInto) {
  if (!candidateId || !(mergedInto instanceof Map) || mergedInto.size === 0) {
    return candidateId;
  }
  let current = candidateId;
  const seen = new Set();
  while (current && mergedInto.has(current) && !seen.has(current)) {
    seen.add(current);
    current = mergedInto.get(current);
  }
  return current;
}

/**
 * Reconciles surviving Activities whose `duplicate_candidate_id` points to a deleted,
 * TTL-missing, or merged Activity.
 * - Merged targets are retargeted to the final survivor (clearing stale `duplicate_review`)
 *   only when `survivorId !== doc.id`, not in `not_duplicate_of`, and `evaluateCandidateMatch`
 *   does not return `'keep'`.
 * - Deleted/missing/incompatible targets have `possible_duplicate` cleared with remaining-reason fallback.
 *
 * @param {object} [params={}]
 * @param {Array<object>} [params.catalog=[]]
 * @param {Map<string, string>} [params.mergedInto=new Map()]
 * @param {Set<string>} [params.deletedIds=new Set()]
 * @returns {{ catalog: Array<object>, updatedActivities: Array<object> }}
 */
export function reconcileDanglingDuplicateReferences({
  catalog = [],
  mergedInto = new Map(),
  deletedIds = new Set()
} = {}) {
  const deletedSet = deletedIds instanceof Set ? deletedIds : new Set(deletedIds || []);
  const mergedMap = mergedInto instanceof Map ? mergedInto : new Map();

  const catalogById = new Map();
  for (const doc of catalog) {
    if (doc?.id && !deletedSet.has(doc.id)) {
      catalogById.set(doc.id, doc);
    }
  }

  const nextCatalog = [];
  const updatedActivities = [];

  for (const doc of catalog) {
    if (!doc?.id || deletedSet.has(doc.id)) {
      continue;
    }

    if (doc.review_reason !== 'possible_duplicate' && !doc.duplicate_candidate_id) {
      nextCatalog.push(doc);
      continue;
    }

    const candId = doc.duplicate_candidate_id;
    const resolvedId = resolveMergedSurvivorId(candId, mergedMap);
    const target = resolvedId ? catalogById.get(resolvedId) : null;

    if (target) {
      if (resolvedId === candId) {
        // Candidate still exists as-is; keep intact
        nextCatalog.push(doc);
        continue;
      }

      // Candidate was merged into `target` (`resolvedId`)
      const canRetarget =
        doc.needs_review !== false &&
        resolvedId !== doc.id &&
        !isSuppressedDuplicatePair(doc, target) &&
        evaluateCandidateMatch(doc, target).action !== 'keep';

      if (canRetarget) {
        const retargeted = {
          ...doc,
          needs_review: true,
          review_reason: 'possible_duplicate',
          duplicate_candidate_id: resolvedId,
          duplicate_review: null
        };
        nextCatalog.push(retargeted);
        updatedActivities.push(retargeted);
      } else {
        const cleared = clearPossibleDuplicateFlag(doc);
        nextCatalog.push(cleared);
        updatedActivities.push(cleared);
      }
      continue;
    }

    // Candidate was deleted, TTL-purged, or missing
    const cleared = clearPossibleDuplicateFlag(doc);
    nextCatalog.push(cleared);
    updatedActivities.push(cleared);
  }

  return { catalog: nextCatalog, updatedActivities };
}
