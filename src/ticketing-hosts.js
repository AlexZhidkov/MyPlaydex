import { isUrlOnHost, parseNormalizedUrl } from './url-utils.js';

/** Sites that sell tickets to Activities run by others. */
export const DIRECT_TICKETING_HOSTS = Object.freeze([
  'ticketek.com.au',
  'ticketmaster.com.au',
  'moshtix.com.au',
  'oztix.com.au',
  'eventbrite.com.au',
  'eventbrite.com',
  'humanitix.com',
  'trybooking.com',
  'axs.com',
  'livenation.com.au',
  'frontiertouring.com',
  'megatix.com.au',
  'ticketbooth.com.au',
  'tix.yt',
  'tickets.com',
  'showclix.com',
  'eventfinda.com.au',
  'seatgeek.com'
]);

/** Platforms that identify an Activity by path alone, and the section that holds Organizer pages. */
const PATH_ONLY_PLATFORMS = Object.freeze([
  { hosts: ['humanitix.com'], organizerSection: 'host' },
  { hosts: ['eventbrite.com', 'eventbrite.com.au'], organizerSection: 'o' }
]);

/**
 * Canonicalizes a link to the page that sells tickets to one Activity, dropping the checkout
 * step and the tracking and per-visit parameters that would make the same page look different.
 *
 * @param {string} rawUrl
 * @returns {string | null} Null when the link is not to such a page
 */
export function toBookingUrl(rawUrl) {
  const url = parseNormalizedUrl(rawUrl);
  if (!url || !DIRECT_TICKETING_HOSTS.some(host => isUrlOnHost(url, host))) return null;

  const [section] = url.pathname.split('/').filter(Boolean);
  if (!section) return null;

  const platform = PATH_ONLY_PLATFORMS.find(({ hosts }) => hosts.some(host => isUrlOnHost(url, host)));
  if (platform) {
    if (section === platform.organizerSection) return null;
    url.search = '';
    url.pathname = url.pathname.replace(/\/tickets\/?$/, '');
  }
  url.hash = '';
  return url.href;
}
