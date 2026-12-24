/**
 * Shared Listing Domain Constants and Derived-Field Helpers.
 * Pure ES2022 module shared between browser (/admin) and Node backend (ADR 0012).
 */

import { PERTH_SUBURBS } from './perth-suburbs.js';

const CENTROID_EPSILON_DEG = 0.0001;

export const CANONICAL_CATEGORIES = Object.freeze([
  'sports',
  'health',
  'arts',
  'music',
  'community',
  'family',
  'food',
  'hobbies',
  'outdoors',
  'business',
  'markets',
  'social',
  'other'
]);

export const CANONICAL_SPORT_SLUGS = Object.freeze([
  'soccer',
  'volleyball',
  'basketball',
  'afl',
  'tennis',
  'pickleball',
  'running',
  'social-fitness',
  'walking',
  'cricket',
  'martial-arts',
  'swimming',
  'water-sports',
  'cycling',
  'netball',
  'golf',
  'other'
]);

export const CATEGORY_TAXONOMY_VERSION = 'v2-13cat-17sport';

export const CANONICAL_GENDERS = Object.freeze([
  'all',
  'women_only',
  'men_only'
]);

export const CANONICAL_AGES = Object.freeze([
  'all',
  'adults',
  'juniors',
  'masters'
]);

export const CANONICAL_RECURRENCES = Object.freeze([
  'none',
  'weekly'
]);

export const DAY_NAMES = Object.freeze([
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday'
]);

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function addTwoDaysAwst(dateStr) {
  const trimmed = typeof dateStr === 'string' ? dateStr.trim() : '';
  if (!ISO_DATE_RE.test(trimmed)) {
    return null;
  }
  const startOfDayMs = Date.parse(`${trimmed}T00:00:00+08:00`);
  return Number.isNaN(startOfDayMs) ? null : new Date(startOfDayMs + 2 * ONE_DAY_MS);
}

/**
 * Computes the expiration Date for an Activity schedule.
 * Perpetual weekly recurring activities (without an explicit `end_date`) return `null`.
 * Non-recurring activities and finite weekly series expire 24 hours after the conclusion of `end_date`
 * (or `start_date` if `end_date` is omitted for non-recurring) in AWST (UTC+08:00).
 *
 * @param {object} [schedule={}]
 * @returns {Date | null}
 */
export function computeActivityExpireAt(schedule = {}) {
  if (!schedule || typeof schedule !== 'object') {
    return null;
  }

  const recurrence = schedule.recurrence || 'none';
  if (recurrence === 'weekly') {
    return addTwoDaysAwst(schedule.end_date);
  }

  return addTwoDaysAwst(schedule.end_date || schedule.start_date);
}

/**
 * Computes `day_of_week` (0 = Sunday .. 6 = Saturday) for an Activity schedule.
 * - For `recurrence === 'weekly'`: uses explicit integer `day_of_week` (0..6) if provided;
 *   otherwise derives from `start_date` (`YYYY-MM-DD`), or returns `null`.
 * - For non-weekly schedules: always derives from `start_date` (`YYYY-MM-DD`), or returns `null`.
 *
 * @param {object} [schedule={}]
 * @returns {number | null}
 */
export function computeScheduleDayOfWeek(schedule = {}) {
  if (!schedule || typeof schedule !== 'object') {
    return null;
  }

  const recurrence = schedule.recurrence || 'none';
  const rawDay = schedule.day_of_week;

  if (recurrence === 'weekly') {
    if (typeof rawDay === 'number' && Number.isInteger(rawDay) && rawDay >= 0 && rawDay <= 6) {
      return rawDay;
    }
  }

  const startDate = typeof schedule.start_date === 'string' ? schedule.start_date.trim() : '';
  if (!ISO_DATE_RE.test(startDate)) {
    return null;
  }

  const dateObj = new Date(`${startDate}T12:00:00Z`);
  if (Number.isNaN(dateObj.getTime())) {
    return null;
  }

  return dateObj.getUTCDay();
}

/**
 * Normalizes a `curated_fields` list into a deduplicated array of non-empty field paths.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeCuratedFields(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const normalized = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Checks whether an Admin has curated a field, or any part of it.
 *
 * @param {object} doc
 * @param {string} field - Such as `organizer`, which `organizer.name` is a part of
 * @returns {boolean}
 */
export function isFieldCurated(doc, field) {
  return normalizeCuratedFields(doc?.curated_fields)
    .some(curated => curated === field || curated.startsWith(`${field}.`));
}

/**
 * Merges existing `curated_fields` with newly edited field names, preserving existing order
 * and deduplicating.
 *
 * @param {unknown} existing
 * @param {unknown} added
 * @returns {string[]}
 */
export function mergeCuratedFields(existing, added) {
  return normalizeCuratedFields([
    ...normalizeCuratedFields(existing),
    ...normalizeCuratedFields(added)
  ]);
}

/**
 * Returns true iff `value` is a non-empty valid `http://` or `https://` URL.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Normalizes, merges, deduplicates, and sorts `not_duplicate_of` Activity IDs,
 * excluding empty values and `selfId`.
 *
 * @param {unknown} existingList
 * @param {unknown} [addedList=[]]
 * @param {string | null} [selfId=null]
 * @returns {string[]}
 */
export function mergeNotDuplicateIds(existingList, addedList = [], selfId = null) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const added = Array.isArray(addedList) ? addedList : (addedList ? [addedList] : []);
  const combined = [...existing, ...added].filter(
    (id) => typeof id === 'string' && id.trim() !== '' && id !== selfId
  );
  return Array.from(new Set(combined)).sort();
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

function isNearSuburbCentroid(coords) {
  if (!hasValidCoordinates(coords)) return false;
  return PERTH_SUBURBS.some(
    (centroid) =>
      Math.abs(centroid.lat - coords.lat) <= CENTROID_EPSILON_DEG &&
      Math.abs(centroid.lng - coords.lng) <= CENTROID_EPSILON_DEG
  );
}

/**
 * Returns true when an Activity's venue/coordinates are a fallback pin
 * (unmatched_venue, missing venue ID, or suburb centroid without a canonical Place ID).
 *
 * @param {object} [activity={}]
 * @returns {boolean}
 */
export function isFallbackVenueOrCentroid(activity = {}) {
  if (!activity || typeof activity !== 'object') return true;
  if (activity.review_reason === 'unmatched_venue') return true;
  if (activity.venue?.is_fallback === true) return true;
  const venueId = activity.venue?.id;
  if (!venueId || String(venueId).startsWith('venue_unmatched')) return true;
  if (!activity.venue?.google_place_id && isNearSuburbCentroid(activity.venue?.coordinates)) {
    return true;
  }
  return false;
}

/**
 * Resolves any non-duplicate review reason still applicable to an Activity.
 *
 * @param {object | null | undefined} doc
 * @returns {string | null}
 */
export function resolveRemainingReviewReason(doc) {
  if (doc?.review_reason && doc.review_reason !== 'possible_duplicate') {
    return doc.review_reason;
  }
  if (isFallbackVenueOrCentroid({ ...doc, review_reason: null })) return 'unmatched_venue';
  if (!doc?.organizer?.id) return 'unmatched_organizer';
  if (!doc?.schedule?.start_time) return 'missing_start_time';
  return null;
}

/**
 * Clears `possible_duplicate` metadata on an Activity, only clearing `needs_review`
 * when no other review reason applies.
 *
 * @param {object} doc
 * @returns {object}
 */
export function clearPossibleDuplicateFlag(doc) {
  const next = {
    ...doc,
    duplicate_candidate_id: null,
    duplicate_review: null
  };

  if (doc?.needs_review === false) {
    next.needs_review = false;
    next.review_reason = null;
    return next;
  }

  const remainingReason = resolveRemainingReviewReason(doc);
  if (remainingReason) {
    next.needs_review = true;
    next.review_reason = remainingReason;
  } else {
    next.needs_review = false;
    next.review_reason = null;
  }
  return next;
}
