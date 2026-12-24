/**
 * Organizer Credit Repair Planning
 * Plans the correction of stored Activities credited to an unrelated Organizer, and of Organizers
 * whose stored website is not their own (issue #143). Pure planning: no network or storage.
 */

import { isFieldCurated } from '../public/shared/listing-domain.js';
import { extractSourceReferences } from './activity-deduplicator.js';
import { findCouncilByName, findCouncilBySource } from './councils.js';
import { compareOrganizerNames } from './entity-matcher.js';
import { isMajorVenueUrl, isOwnOrganizerWebsite, isSiteNamedAfter } from './organizer-website-policy.js';
import { slugify } from './slug.js';
import { isUrlOnHost, parseNormalizedUrl } from './url-utils.js';

/** Sources whose Organizer is whoever's website was crawled, not one the page names. */
const WEBSITE_SOURCES = new Set(['organizer_website', 'venue_website']);

const ORGANIZER_REVIEW_REASONS = new Set(['uncertain_organizer_match', 'unmatched_organizer']);

/**
 * @typedef {object} CreditRepair
 * @property {string} id
 * @property {string} title
 * @property {string | null} sourceUrl
 * @property {{ id: string, name: string }} from - The Organizer credited now
 * @property {{ id: string | null, name: string } | null} to - The Organizer to credit, or null for none
 * @property {'council' | 'venue_site' | 'crawled_wrong_site'} reason
 * @property {boolean} isCurated - An Admin set this credit, so it is kept
 *
 * @typedef {object} WebsiteRepair
 * @property {string} id
 * @property {string} name
 * @property {string} website - The website to clear
 * @property {boolean} isCurated - An Admin set this website, so it is kept
 */

function planWebsiteRepairs(organizers) {
  return organizers
    // Unparseable websites are bad data entry, not somebody else's website.
    .filter(({ name, website }) => parseNormalizedUrl(website) && !isOwnOrganizerWebsite(website, name))
    .map(organizer => ({
      id: organizer.id,
      name: organizer.name,
      website: organizer.website,
      isCurated: isFieldCurated(organizer, 'website')
    }));
}

/** The council that listed the Activity, when the credit went to a lookalike of its name. */
function findMistakenCouncil({ organizer }, references) {
  const council = references.map(({ source }) => findCouncilBySource(source)).find(Boolean);
  if (!council) return null;
  const { isSame, isSimilar } = compareOrganizerNames(council.name, organizer.name);
  return isSimilar && !isSame ? council : null;
}

function namesOrganizer({ title, description }, { name }) {
  return `_${slugify(`${title} ${description ?? ''}`)}_`.includes(`_${slugify(name)}_`);
}

function isOnOwnWebsite(url, { website }) {
  const own = parseNormalizedUrl(website);
  return Boolean(own) && isUrlOnHost(url, own.hostname);
}

/**
 * Whether the credit came from crawling a website. Facebook is the lowest-priority source, so a
 * copy from there merged into a crawled Activity left the crawled credit in place.
 */
function isCrawledCredit({ source }, references) {
  return references.every(ref =>
    WEBSITE_SOURCES.has(ref.source) || (ref.source === 'facebook' && source === 'organizer_website'));
}

/**
 * Why a credit that rests only on crawled websites is unfounded, or null when it may be right.
 */
function findUnfoundedCrawl(activity, references, { organizer, hasWrongWebsite }) {
  if (!isCrawledCredit(activity, references)) return null;
  if (namesOrganizer(activity, organizer)) return null;

  const urls = references.map(ref => ref.source_url || ref.raw_source_url).filter(Boolean);
  if (!hasWrongWebsite && urls.some(url => isOnOwnWebsite(url, organizer))) return null;
  if (urls.some(url => isMajorVenueUrl(url) && !isOwnOrganizerWebsite(url, organizer.name))) return 'venue_site';
  return hasWrongWebsite && !urls.some(url => isSiteNamedAfter(url, organizer.name)) ? 'crawled_wrong_site' : null;
}

/** An Activity on a Venue's own website needs no Organizer; any other without one needs review. */
function applyCredit(activity, { to, reason }) {
  const credited = { ...activity, organizer: to };
  const isSettled = Boolean(to?.id) || reason === 'venue_site';
  if (isSettled && ORGANIZER_REVIEW_REASONS.has(activity.review_reason)) {
    return { ...credited, needs_review: false, review_reason: null };
  }
  if (!isSettled && !(activity.needs_review && activity.review_reason)) {
    return { ...credited, needs_review: true, review_reason: 'unmatched_organizer' };
  }
  return credited;
}

/**
 * Plans the repair of wrong Organizer credits and websites:
 * - a council's Activity credited to a lookalike of the council's name: credit the council
 * - a major Venue's own show credited to an Organizer it does not name: credit nobody
 * - an Activity found by crawling a website that was never the Organizer's: credit nobody
 * - a website that belongs to a council, a Venue or an event listing: clear it
 *
 * @param {object} params
 * @param {Array<object>} [params.activities] - The whole /activities catalog
 * @param {Array<object>} [params.organizers] - The whole /organizers catalog
 * @returns {{
 *   scannedActivities: number,
 *   scannedOrganizers: number,
 *   credits: Array<CreditRepair>,
 *   websites: Array<WebsiteRepair>,
 *   activityUpdates: Array<object>,
 *   clearWebsiteIds: Array<string>
 * }}
 */
export function planOrganizerCreditRepair({ activities = [], organizers = [] } = {}) {
  const websites = planWebsiteRepairs(organizers);
  const clearWebsiteIds = websites.filter(website => !website.isCurated).map(({ id }) => id);
  const wrongWebsiteIds = new Set(clearWebsiteIds);
  const organizersById = new Map(organizers.map(organizer => [organizer.id, organizer]));

  const creditCouncil = (council) => {
    const record = organizers.find(({ name }) => findCouncilByName(name) === council);
    return { id: record?.id ?? null, name: record?.name ?? council.name };
  };

  const findCorrection = (activity) => {
    const references = extractSourceReferences(activity);
    const council = findMistakenCouncil(activity, references);
    if (council) return { to: creditCouncil(council), reason: 'council' };

    const { id } = activity.organizer;
    const reason = findUnfoundedCrawl(activity, references, {
      organizer: organizersById.get(id) ?? activity.organizer,
      hasWrongWebsite: wrongWebsiteIds.has(id)
    });
    return reason && { to: null, reason };
  };

  const credits = [];
  const activityUpdates = [];
  for (const activity of activities) {
    if (!activity.organizer?.id) continue;
    const correction = findCorrection(activity);
    if (!correction) continue;

    const credit = {
      id: activity.id,
      title: activity.title,
      sourceUrl: activity.source_url || activity.raw_source_url || null,
      from: activity.organizer,
      ...correction,
      isCurated: isFieldCurated(activity, 'organizer')
    };
    credits.push(credit);
    if (!credit.isCurated) activityUpdates.push(applyCredit(activity, correction));
  }

  return {
    scannedActivities: activities.length,
    scannedOrganizers: organizers.length,
    credits,
    websites,
    activityUpdates,
    clearWebsiteIds
  };
}
