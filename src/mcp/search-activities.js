import { filterAndRankActivities } from '../../public/shared/discovery-engine.js';
import {
  computeScheduleDayOfWeek,
  DAY_NAMES
} from '../../public/shared/listing-domain.js';
import {
  DEFAULT_LIMIT,
  DEFAULT_RADIUS_KM,
  DEFAULT_REGION_ID,
  formatSearchResponse,
  matchesKeyword,
  matchesSubcategory,
  MAX_LIMIT,
  normalizeRegionId,
  projectPublicListing,
  PUBLIC_APP_ORIGIN,
  resolveResultLimit,
  resolveSearchLocation,
  trimNonEmpty
} from './search-common.js';

export {
  DEFAULT_LIMIT,
  DEFAULT_RADIUS_KM,
  DEFAULT_REGION_ID,
  MAX_LIMIT,
  PUBLIC_APP_ORIGIN,
  resolveSearchLocation
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeDayOfWeek(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6) {
    return value;
  }
  const str = String(value).trim().toLowerCase();
  if (/^[0-6]$/.test(str)) {
    return Number(str);
  }
  const idx = DAY_NAMES.findIndex((day) => {
    const lower = day.toLowerCase();
    return lower === str || lower.slice(0, 3) === str;
  });
  if (idx === -1) {
    throw new Error(`Invalid day_of_week: ${value}`);
  }
  return idx;
}

function matchesExactDate(activity, dateStr) {
  if (!ISO_DATE_RE.test(dateStr)) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  const targetDayOfWeek = computeScheduleDayOfWeek({ start_date: dateStr });
  if (targetDayOfWeek === null) {
    throw new Error(`Invalid date: ${dateStr}`);
  }

  const schedule = activity.schedule || {};
  const startDate = trimNonEmpty(schedule.start_date);
  const endDate = trimNonEmpty(schedule.end_date);

  if (schedule.recurrence === 'weekly') {
    if (startDate && ISO_DATE_RE.test(startDate) && dateStr < startDate) {
      return false;
    }
    if (endDate && ISO_DATE_RE.test(endDate) && dateStr > endDate) {
      return false;
    }
    return computeScheduleDayOfWeek(schedule) === targetDayOfWeek;
  }

  if (!startDate || !ISO_DATE_RE.test(startDate)) {
    return false;
  }
  const effectiveEnd = endDate && ISO_DATE_RE.test(endDate) ? endDate : startDate;
  return dateStr >= startDate && dateStr <= effectiveEnd;
}

/**
 * Strips internal/admin fields and projects a public Activity Listing payload.
 *
 * @param {object} activity
 * @returns {object}
 */
export function projectPublicActivity(activity) {
  return projectPublicListing(activity, { queryParam: 'activity' });
}

/**
 * Searches published, non-expired Activities using the shared discovery engine.
 *
 * @param {Array<object>} activities
 * @param {object} [params={}]
 * @param {object} [options={}]
 * @param {Date|string} [options.referenceDate]
 * @param {string} [options.todayAwst]
 * @returns {{ region_id: string, location: object, count: number, results: Array<object> }}
 */
export function searchActivities(activities = [], params = {}, options = {}) {
  const regionId = normalizeRegionId(params.region_id);
  const location = resolveSearchLocation(params);
  const targetDayOfWeek = normalizeDayOfWeek(params.day_of_week);
  const exactDate = trimNonEmpty(params.date) || null;
  const fromDate = exactDate || trimNonEmpty(params.from_date) || null;
  const subcategory = trimNonEmpty(params.subcategory) || null;
  const keyword = trimNonEmpty(params.keyword) || null;
  const costFilter = trimNonEmpty(params.cost).toLowerCase() || (params.free_only === true ? 'free' : null);
  const limit = resolveResultLimit(params.limit);

  const preFiltered = activities.filter((item) => {
    if (normalizeRegionId(item.region_id) !== regionId) {
      return false;
    }

    if (targetDayOfWeek !== null && computeScheduleDayOfWeek(item.schedule) !== targetDayOfWeek) {
      return false;
    }

    if (exactDate && !matchesExactDate(item, exactDate)) {
      return false;
    }

    if (subcategory && !matchesSubcategory(item, subcategory)) {
      return false;
    }

    if (costFilter === 'paid') {
      const isFree = item.cost ? Boolean(item.cost.is_free) : Boolean(item.is_free);
      if (isFree) return false;
    }

    if (keyword && !matchesKeyword(item, keyword)) {
      return false;
    }

    return true;
  });

  const filters = {};
  const category = trimNonEmpty(params.category).toLowerCase();
  if (category) {
    filters.categories = [category];
  }
  if (costFilter === 'free') {
    filters.freeOnly = true;
  }
  const gender = trimNonEmpty(params.gender).toLowerCase();
  if (gender) {
    filters.gender = gender;
  }
  const age = trimNonEmpty(params.age).toLowerCase();
  if (age) {
    filters.age = age;
  }
  if (fromDate) {
    filters.fromDate = fromDate;
  }

  const radiusKm = params.radius_km !== undefined ? params.radius_km : DEFAULT_RADIUS_KM;

  const ranked = filterAndRankActivities(preFiltered, {
    location,
    radiusKm,
    filters,
    maxResults: limit,
    referenceDate: options.referenceDate,
    todayAwst: options.todayAwst
  });

  return formatSearchResponse({
    regionId,
    location,
    results: ranked.map(projectPublicActivity)
  });
}
