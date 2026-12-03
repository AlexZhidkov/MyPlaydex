import { filterAndRankActivities } from '../../public/shared/discovery-engine.js';
import {
  computeScheduleDayOfWeek,
  DAY_NAMES,
  isValidHttpUrl
} from '../../public/shared/listing-domain.js';
import {
  getSuburbByPostcodeOrName,
  getSuburbBySlugOrName
} from '../../public/shared/perth-suburbs.js';

export const DEFAULT_REGION_ID = 'perth';
export const DEFAULT_RADIUS_KM = 10;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 25;
export const PUBLIC_APP_ORIGIN = 'https://myplaydex.web.app';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function trimNonEmpty(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeRegionId(value) {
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

function matchesSubcategory(activity, subcategory) {
  const target = subcategory.toLowerCase();
  const sport = trimNonEmpty(activity.sport).toLowerCase();
  if (sport === target) {
    return true;
  }
  if (Array.isArray(activity.subcategories)) {
    return activity.subcategories.some((s) => trimNonEmpty(s).toLowerCase() === target);
  }
  return false;
}

function matchesKeyword(activity, keyword) {
  const needle = keyword.toLowerCase();
  const haystackParts = [
    activity.title,
    activity.description,
    activity.sport,
    ...(Array.isArray(activity.subcategories) ? activity.subcategories : []),
    activity.venue?.name,
    activity.venue?.suburb,
    activity.organizer?.name
  ];

  return haystackParts.some((part) => typeof part === 'string' && part.toLowerCase().includes(needle));
}

function resolveResultLimit(limit) {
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
 * Strips internal/admin fields and projects a public Activity Listing payload.
 *
 * @param {object} activity
 * @returns {object}
 */
export function projectPublicActivity(activity) {
  const {
    raw_source_url: _rawSourceUrl,
    curated_fields: _curatedFields,
    not_duplicate_of: _notDuplicateOf,
    distanceKm,
    ...rest
  } = activity;

  const verified = Boolean(rest.verified);
  const safeSourceUrl = verified && isValidHttpUrl(rest.source_url)
    ? rest.source_url.trim()
    : null;

  return {
    ...rest,
    verified,
    source_url: safeSourceUrl,
    myplaydex_url: rest.id ? `${PUBLIC_APP_ORIGIN}/?activity=${encodeURIComponent(rest.id)}` : null,
    distance_km: typeof distanceKm === 'number' && Number.isFinite(distanceKm)
      ? Math.round(distanceKm * 100) / 100
      : null
  };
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

  const results = ranked.map(projectPublicActivity);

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
