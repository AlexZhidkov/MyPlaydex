/**
 * Organizer Website Ownership
 * Decides whether a URL can be an Organizer's own website. A website that belongs to someone else
 * credits that Organizer with everything published there: Bibra Lake parkrun was once credited with
 * The Rechabite's shows (issue #143).
 */

import { findCouncilByUrl } from './councils.js';
import { MAJOR_VENUE_SEEDS } from './major-venue-seeds.js';
import { slugify } from './slug.js';
import { DIRECT_TICKETING_HOSTS } from './ticketing-hosts.js';
import { isFacebookUrl, isUrlOnHost, parseNormalizedUrl } from './url-utils.js';

/** Sites whose pages are about Activities run by others. */
const ACTIVITY_LISTING_HOSTS = Object.freeze([...DIRECT_TICKETING_HOSTS, 'visitperth.com']);

/** Platforms that host both Organizer pages and Activity pages: which one a path is. */
const PLATFORM_RULES = Object.freeze([
  { isPlatform: isFacebookUrl, isActivityPath: ([first]) => first === 'events' },
  { isPlatform: url => /(^|\.)eventbrite\./.test(url.hostname), isActivityPath: ([first]) => first !== 'o' },
  { isPlatform: url => isUrlOnHost(url, 'humanitix.com'), isActivityPath: ([first]) => first !== 'host' },
  { isPlatform: url => isUrlOnHost(url, 'meetup.com'), isActivityPath: segments => segments.includes('events') }
]);

/** A site section that holds one page per Activity, such as `/events/` or `/tc-events/`. */
const ACTIVITY_SECTION = /(?:^|-)(?:events?|gigs?|shows?|whats-?on)$/;

/**
 * Checks whether a site is named after an Organizer, by its initials ("rpyc.com.au" for Royal Perth
 * Yacht Club) or by two of its words.
 *
 * @param {string | URL} url
 * @param {string} organizerName
 * @returns {boolean}
 */
export function isSiteNamedAfter(url, organizerName) {
  const parsed = url instanceof URL ? url : parseNormalizedUrl(url);
  if (!parsed) return false;
  const [siteName] = parsed.hostname.toLowerCase().replace(/^www\./, '').split('.');
  const words = slugify(organizerName).split('_').filter(word => word && word !== 'of');
  const initials = words.map(word => word[0]).join('');
  return (siteName.length >= 3 && initials.startsWith(siteName)) ||
    words.filter(word => word.length >= 3 && siteName.includes(word)).length >= 2;
}

/** Whether a URL is a page about one Activity, on a site that is not visibly the Organizer's. */
function isActivityPage(url, organizerName) {
  const segments = url.pathname.toLowerCase().split('/').filter(Boolean);
  const platform = PLATFORM_RULES.find(({ isPlatform }) => isPlatform(url));
  if (platform) return platform.isActivityPath(segments);
  if (isSiteNamedAfter(url, organizerName)) return false;
  return ACTIVITY_LISTING_HOSTS.some(host => isUrlOnHost(url, host)) ||
    segments.slice(0, -1).some(segment => ACTIVITY_SECTION.test(segment));
}

/** Includes a part of the owner that says so, such as "City of Gosnells - Leisure World". */
function isNamedAfter(organizerName, ownerNames) {
  const name = `_${slugify(organizerName)}_`;
  return ownerNames.some(owner => name.includes(`_${slugify(owner).replace(/^the_/, '')}_`));
}

/**
 * Checks whether a URL is on the official website of a major Venue.
 *
 * @param {string | URL} url
 * @returns {boolean}
 */
export function isMajorVenueUrl(url) {
  return MAJOR_VENUE_SEEDS.some(seed => isOnVenueSite(url, seed));
}

function isOnVenueSite(url, { whatsOnUrl }) {
  return isUrlOnHost(url, new URL(whatsOnUrl).hostname);
}

/**
 * Checks that a URL can be the Organizer's own website: not a page about one Activity, and not the
 * website of a council or major Venue unless the Organizer is, or is part of, that council or Venue.
 *
 * @param {unknown} website
 * @param {string} organizerName
 * @returns {boolean}
 */
export function isOwnOrganizerWebsite(website, organizerName) {
  const url = parseNormalizedUrl(website);
  if (!url) return false;

  const council = findCouncilByUrl(url);
  const venues = MAJOR_VENUE_SEEDS.filter(seed => isOnVenueSite(url, seed));
  const ownerNames = [
    ...(council ? [council.name] : []),
    ...venues.flatMap(({ name, aliases = [] }) => [name, ...aliases])
  ];
  return ownerNames.length > 0 ? isNamedAfter(organizerName, ownerNames) : !isActivityPage(url, organizerName);
}
