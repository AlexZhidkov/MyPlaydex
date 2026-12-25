/**
 * Stored Venue Repair Planning
 * Plans moving the Activities stored at one Venue whose source page states another. A crawl cannot
 * correct these itself: an approved Activity keeps its stored Venue. No page is fetched here.
 */

import { isFieldCurated } from '../public/shared/listing-domain.js';
import { extractJsonLdActivities, formatSchemaAddress } from './crawlers/eventbrite-parser.js';
import { createVenueResolver } from './venue-resolver.js';

const VENUE_REVIEW_REASONS = new Set(['unmatched_venue', 'uncertain_venue_match']);

/**
 * @typedef {object} StatedVenue
 * @property {string} name
 * @property {string} address
 * @property {string} suburb
 *
 * @typedef {object} VenueRepair
 * @property {string} id
 * @property {string} title
 * @property {string | null} sourceUrl
 * @property {'move' | 'confirmed' | 'unmatched' | 'unreadable'} outcome
 * @property {string} from - Name of the stored Venue
 * @property {string | null} to - Name of the Venue the page states, when it states one
 * @property {boolean} isCurated - An Admin set this Venue, so it is kept
 */

/**
 * Reads the one physical Venue an Activity page states in its JSON-LD.
 *
 * @param {string} html
 * @returns {StatedVenue | null} Null when the page states none, or several
 */
export function readStatedVenue(html) {
  const venues = new Map();
  for (const { location } of extractJsonLdActivities(html)) {
    for (const place of [location].flat()) {
      const name = typeof place?.name === 'string' ? place.name.trim() : '';
      if (!name || place['@type'] !== 'Place') continue;
      const address = formatSchemaAddress(place.address);
      venues.set(`${name}|${address}`, { name, address, suburb: place.address?.addressLocality ?? '' });
    }
  }
  return venues.size === 1 ? [...venues.values()][0] : null;
}

/**
 * @param {object} activity
 * @returns {string | null} The page an Activity was listed on
 */
export function getActivityPageUrl(activity) {
  return activity.source_url || activity.raw_source_url || null;
}

/**
 * The fields to write: the resolved Venue, and its review state only where the review was about the
 * Venue. The timestamps are required by the adapter, which would otherwise reset them.
 */
function buildMove(activity, resolved) {
  const { id, created_at, updated_at } = activity;
  const moved = { id, created_at, updated_at, venue: resolved.venue };
  return VENUE_REVIEW_REASONS.has(activity.review_reason)
    ? { ...moved, needs_review: resolved.needs_review, review_reason: resolved.review_reason }
    : moved;
}

/**
 * Plans the repair of the Activities stored at one Venue. Only a confident match moves an Activity.
 *
 * @param {object} params
 * @param {string} params.venueId - The Venue in doubt
 * @param {Array<object>} params.activities - The Activities stored there
 * @param {Map<string, string>} params.pagesByActivityId - Source page HTML, where it could be read
 * @param {Array<object>} params.venues - The whole /venues catalog
 * @param {Array<object>} params.organizers - The whole /organizers catalog
 * @param {{ lookupVenue: Function } | null} [params.placesVenueLookup]
 * @returns {Promise<{ repairs: Array<VenueRepair>, activityUpdates: Array<object>, newVenues: Array<object> }>}
 */
export async function planStoredVenueRepair({
  venueId,
  activities,
  pagesByActivityId,
  venues,
  organizers,
  placesVenueLookup = null
}) {
  const resolver = createVenueResolver({ venuesCatalog: venues, organizersCatalog: organizers, placesVenueLookup });

  const assess = async (activity) => {
    const stated = readStatedVenue(pagesByActivityId.get(activity.id) ?? '');
    if (!stated) return { outcome: 'unreadable', to: null };

    const { activity: resolved } = await resolver.resolveActivity({
      source: activity.source,
      source_id: activity.source_id,
      title: activity.title,
      organizer: activity.organizer,
      venue_name: stated.name,
      address: stated.address,
      suburb: stated.suburb
    });
    if (!resolved?.venue?.id || VENUE_REVIEW_REASONS.has(resolved.review_reason)) {
      return { outcome: 'unmatched', to: stated.name };
    }
    return resolved.venue.id === venueId
      ? { outcome: 'confirmed', to: resolved.venue.name }
      : { outcome: 'move', to: resolved.venue.name, resolved };
  };

  const repairs = [];
  const activityUpdates = [];
  for (const activity of activities) {
    const { resolved, ...assessment } = await assess(activity);
    const isCurated = isFieldCurated(activity, 'venue');
    repairs.push({
      id: activity.id,
      title: activity.title,
      sourceUrl: getActivityPageUrl(activity),
      from: activity.venue.name,
      ...assessment,
      isCurated
    });
    if (resolved && !isCurated) activityUpdates.push(buildMove(activity, resolved));
  }

  const usedVenueIds = new Set(activityUpdates.map(({ venue }) => venue.id));
  const newVenues = resolver.getCreatedVenues().filter(({ id }) => usedVenueIds.has(id));
  return { repairs, activityUpdates, newVenues };
}
