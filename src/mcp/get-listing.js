import { isActivityExpired } from '../../public/shared/discovery-engine.js';
import { projectPublicListing, trimNonEmpty } from './search-common.js';

export const LISTING_TYPES = Object.freeze(['activity', 'organizer', 'venue']);

const COLLECTION_BY_TYPE = Object.freeze({
  activity: 'activities',
  organizer: 'organizers',
  venue: 'venues'
});

/**
 * Resolves the Firestore collection name for a Listing type.
 *
 * @param {string} type
 * @returns {'activities' | 'organizers' | 'venues'}
 */
export function getCollectionForListingType(type) {
  const normalized = trimNonEmpty(type).toLowerCase();
  const collectionName = COLLECTION_BY_TYPE[normalized];
  if (!collectionName) {
    throw new Error(`Invalid listing type: ${type}. Expected one of: ${LISTING_TYPES.join(', ')}.`);
  }
  return collectionName;
}

/**
 * Looks up a single published Listing by type and ID, returning a sanitized public payload
 * or a structured not-found result for missing Listings or Expired Activities.
 *
 * @param {Array<object>} [items=[]]
 * @param {{ type: string, id: string }} [params={}]
 * @param {{ referenceDate?: Date | string, todayAwst?: string }} [options={}]
 * @returns {{ found: boolean, type: string, id: string, listing: object | null, error?: string }}
 */
export function getListing(items = [], params = {}, options = {}) {
  const type = trimNonEmpty(params.type).toLowerCase();
  getCollectionForListingType(type);

  const id = trimNonEmpty(params.id);
  if (!id) {
    throw new Error('Listing id must be a non-empty string.');
  }

  const list = Array.isArray(items) ? items : [];
  const match = list.find((item) => item && item.id === id);
  const referenceTime = options.referenceDate ?? options.todayAwst ?? new Date();

  if (!match || (type === 'activity' && isActivityExpired(match, referenceTime))) {
    return {
      found: false,
      type,
      id,
      listing: null,
      error: `Listing not found (${type}:${id}).`
    };
  }

  return {
    found: true,
    type,
    id,
    listing: projectPublicListing(match, {
      queryParam: type,
      includeDistance: false
    })
  };
}
