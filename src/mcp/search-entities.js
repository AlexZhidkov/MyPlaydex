import {
  filterAndRankOrganizers,
  filterAndRankVenues
} from '../../public/shared/discovery-engine.js';
import {
  DEFAULT_RADIUS_KM,
  formatSearchResponse,
  matchesKeyword,
  matchesSubcategory,
  normalizeRegionId,
  projectPublicListing,
  resolveResultLimit,
  resolveSearchLocation,
  trimNonEmpty
} from './search-common.js';

/**
 * Strips internal/admin fields and projects a public Organizer Listing payload.
 *
 * @param {object} organizer
 * @returns {object}
 */
export function projectPublicOrganizer(organizer) {
  return projectPublicListing(organizer, { queryParam: 'organizer' });
}

/**
 * Strips internal/admin fields and projects a public Venue Listing payload.
 *
 * @param {object} venue
 * @returns {object}
 */
export function projectPublicVenue(venue) {
  return projectPublicListing(venue, { queryParam: 'venue' });
}

function searchEntities(entities = [], params = {}, { filterAndRank, project }) {
  const regionId = normalizeRegionId(params.region_id);
  const location = resolveSearchLocation(params);
  const subcategory = trimNonEmpty(params.subcategory) || null;
  const keyword = trimNonEmpty(params.keyword) || null;
  const limit = resolveResultLimit(params.limit);

  const preFiltered = entities.filter((item) => {
    if (normalizeRegionId(item.region_id) !== regionId) {
      return false;
    }
    if (subcategory && !matchesSubcategory(item, subcategory)) {
      return false;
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

  const radiusKm = params.radius_km !== undefined ? params.radius_km : DEFAULT_RADIUS_KM;

  const ranked = filterAndRank(preFiltered, {
    location,
    radiusKm,
    filters,
    maxResults: limit
  });

  return formatSearchResponse({
    regionId,
    location,
    results: ranked.map(project)
  });
}

/**
 * Searches published Organizers using the shared discovery engine.
 *
 * @param {Array<object>} [organizers=[]]
 * @param {object} [params={}]
 * @returns {{ region_id: string, location: object, count: number, results: Array<object> }}
 */
export function searchOrganizers(organizers = [], params = {}) {
  return searchEntities(organizers, params, {
    filterAndRank: filterAndRankOrganizers,
    project: projectPublicOrganizer
  });
}

/**
 * Searches published Venues using the shared discovery engine.
 *
 * @param {Array<object>} [venues=[]]
 * @param {object} [params={}]
 * @returns {{ region_id: string, location: object, count: number, results: Array<object> }}
 */
export function searchVenues(venues = [], params = {}) {
  return searchEntities(venues, params, {
    filterAndRank: filterAndRankVenues,
    project: projectPublicVenue
  });
}
