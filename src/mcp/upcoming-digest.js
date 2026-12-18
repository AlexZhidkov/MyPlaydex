import {
  getTodayAwstDate,
  isActivityExpired,
  isActivityUpcoming,
  resolveActivityDateTime
} from '../../public/shared/discovery-engine.js';
import { isValidHttpUrl } from '../../public/shared/listing-domain.js';
import {
  escapeHtml,
  renderDigestArticleItem,
  renderDigestDocument,
  resolveDigestVenueLabel
} from './digest-common.js';
import {
  DEFAULT_REGION_ID,
  normalizeRegionId,
  PUBLIC_APP_ORIGIN,
  trimNonEmpty
} from './search-common.js';

export const UPCOMING_DIGEST_WINDOW_DAYS = 7;
export const UPCOMING_DIGEST_MAX_ITEMS = 200;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const AWST_OFFSET = '+08:00';

/**
 * Adds `days` calendar days to an ISO `YYYY-MM-DD` date string.
 *
 * @param {string} dateStr
 * @param {number} days
 * @returns {string}
 */
function addDaysToCalendarDate(dateStr, days) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return utc.toISOString().slice(0, 10);
}

function isWithinRollingWindow({ date, time }, { startDateAwst, endDateAwst, windowEndMs, maxUntimedDateAwst }) {
  if (!date || date < startDateAwst || date > endDateAwst) {
    return false;
  }
  if (!time) {
    return date <= maxUntimedDateAwst;
  }
  const occurrenceMs = Date.parse(`${date}T${time}:00${AWST_OFFSET}`);
  return Number.isFinite(occurrenceMs) && occurrenceMs <= windowEndMs;
}

function compareOptionalTimes(timeA, timeB) {
  if (timeA === timeB) return 0;
  if (!timeA) return 1;
  if (!timeB) return -1;
  return timeA.localeCompare(timeB);
}

/**
 * Selects verified, reviewed, non-expired Perth Activities occurring within the
 * rolling 7-day AWST window, ordered chronologically (soonest first) and capped.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @param {Date|string|number} [options.now]
 * @param {number} [options.windowDays=UPCOMING_DIGEST_WINDOW_DAYS]
 * @param {number} [options.maxItems=UPCOMING_DIGEST_MAX_ITEMS]
 * @returns {{ items: Array<object>, entries: Array<{ activity: object, date: string, time: string | null }>, totalCount: number, truncated: boolean, startDateAwst: string, endDateAwst: string }}
 */
export function selectUpcomingDigestActivities(activities, options = {}) {
  const {
    now = new Date(),
    windowDays = UPCOMING_DIGEST_WINDOW_DAYS,
    maxItems = UPCOMING_DIGEST_MAX_ITEMS
  } = options;

  const referenceDate = now instanceof Date ? now : new Date(now);
  const startDateAwst = getTodayAwstDate(referenceDate);
  const endDateAwst = addDaysToCalendarDate(startDateAwst, windowDays);
  const maxUntimedDateAwst = addDaysToCalendarDate(startDateAwst, Math.max(0, windowDays - 1));
  const windowEndMs = referenceDate.getTime() + windowDays * ONE_DAY_MS;

  const eligible = [];
  for (const activity of Array.isArray(activities) ? activities : []) {
    if (!activity || typeof activity !== 'object') {
      continue;
    }
    if (normalizeRegionId(activity.region_id) !== DEFAULT_REGION_ID) {
      continue;
    }
    if (!activity.verified || activity.needs_review) {
      continue;
    }
    if (isActivityExpired(activity, referenceDate) || !isActivityUpcoming(activity, referenceDate)) {
      continue;
    }

    const resolved = resolveActivityDateTime(activity, referenceDate);
    if (!isWithinRollingWindow(resolved, { startDateAwst, endDateAwst, windowEndMs, maxUntimedDateAwst })) {
      continue;
    }

    eligible.push({
      activity,
      date: resolved.date,
      time: resolved.time
    });
  }

  eligible.sort((a, b) => {
    if (a.date !== b.date) {
      return a.date.localeCompare(b.date);
    }
    const timeOrder = compareOptionalTimes(a.time, b.time);
    if (timeOrder !== 0) {
      return timeOrder;
    }
    return String(a.activity.id || '').localeCompare(String(b.activity.id || ''));
  });

  const totalCount = eligible.length;
  const entries = eligible.slice(0, maxItems);
  const items = entries.map((entry) => entry.activity);

  return {
    items,
    entries,
    totalCount,
    truncated: totalCount > maxItems,
    startDateAwst,
    endDateAwst
  };
}

function formatSummaryLine({ items, totalCount, truncated, startDateAwst, endDateAwst }) {
  if (totalCount === 0) {
    return `No upcoming verified activities in Greater Perth between ${startDateAwst} and ${endDateAwst} (AWST).`;
  }
  if (truncated) {
    return `Showing ${items.length} of ${totalCount} upcoming verified activities in Greater Perth (${startDateAwst} to ${endDateAwst} AWST).`;
  }
  const noun = totalCount === 1 ? 'activity' : 'activities';
  return `${totalCount} upcoming verified ${noun} in Greater Perth (${startDateAwst} to ${endDateAwst} AWST).`;
}

function formatAwstWhen(date, time) {
  return time ? `${date} ${time} AWST` : `${date} (AWST)`;
}

function formatAwstDatetimeAttr(date, time) {
  return time ? `${date}T${time}:00${AWST_OFFSET}` : date;
}

function resolveSubcategoryDisplay(activity) {
  const direct = trimNonEmpty(activity.subcategory || activity.sport);
  if (direct) {
    return direct;
  }
  if (Array.isArray(activity.subcategories)) {
    const cleaned = activity.subcategories.map(trimNonEmpty).filter(Boolean);
    if (cleaned.length > 0) {
      return cleaned.join(', ');
    }
  }
  return '';
}

function resolveVenueDisplay(activity, title) {
  const venueLabel = resolveDigestVenueLabel(activity, title);
  const suburb = trimNonEmpty(activity.venue?.suburb) || trimNonEmpty(activity.suburb);
  if (venueLabel && suburb && !venueLabel.toLowerCase().includes(suburb.toLowerCase())) {
    return `${venueLabel}, ${suburb}`;
  }
  return venueLabel || suburb;
}

function renderUpcomingActivityItem({ activity, date, time }) {
  const title = trimNonEmpty(activity.title) || 'Untitled Activity';
  const whenLabel = formatAwstWhen(date, time);
  const datetimeAttr = formatAwstDatetimeAttr(date, time);
  const category = trimNonEmpty(activity.category);
  const subcategory = resolveSubcategoryDisplay(activity);
  const venueLabel = resolveVenueDisplay(activity, title);
  const organizerName = trimNonEmpty(activity.organizer?.name);
  const description = trimNonEmpty(activity.description);
  const referralUrl = isValidHttpUrl(activity.source_url) ? activity.source_url.trim() : '';

  const parts = [
    `<h2>${escapeHtml(title)}</h2>`,
    `<p><strong>When:</strong> <time datetime="${escapeHtml(datetimeAttr)}">${escapeHtml(whenLabel)}</time></p>`
  ];
  if (category) {
    parts.push(`<p><strong>Category:</strong> ${escapeHtml(category)}</p>`);
  }
  if (subcategory) {
    parts.push(`<p><strong>Subcategory:</strong> ${escapeHtml(subcategory)}</p>`);
  }
  if (venueLabel) {
    parts.push(`<p><strong>Venue:</strong> ${escapeHtml(venueLabel)}</p>`);
  }
  if (organizerName) {
    parts.push(`<p><strong>Organizer:</strong> ${escapeHtml(organizerName)}</p>`);
  }
  if (description) {
    parts.push(`<p>${escapeHtml(description)}</p>`);
  }
  if (referralUrl) {
    parts.push(`<p><a href="${escapeHtml(referralUrl)}" rel="noopener noreferrer">Official listing / details</a></p>`);
  }

  return renderDigestArticleItem(parts);
}

/**
 * Renders the upcoming digest selection as clean, indexable semantic HTML.
 *
 * @param {{ items: Array<object>, entries: Array<{ activity: object, date: string, time: string | null }>, totalCount: number, truncated: boolean, startDateAwst: string, endDateAwst: string }} digest
 * @param {object} [options={}]
 * @param {string} [options.siteUrl=PUBLIC_APP_ORIGIN]
 * @returns {string}
 */
export function renderUpcomingDigestHtml(digest, options = {}) {
  const rawSiteUrl = options.siteUrl || PUBLIC_APP_ORIGIN;
  const siteUrl = `${rawSiteUrl.replace(/\/+$/, '')}/`;

  return renderDigestDocument({
    title: 'MyPlaydex — Upcoming Greater Perth Activities (Next 7 Days)',
    summaryLine: formatSummaryLine(digest),
    itemHtmlList: digest.entries.map(renderUpcomingActivityItem),
    siteUrl
  });
}

/**
 * Filters, orders, caps, and renders the `/upcoming-digest` HTML document.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @returns {string}
 */
export function buildUpcomingDigestHtml(activities, options = {}) {
  const digest = selectUpcomingDigestActivities(activities, options);
  return renderUpcomingDigestHtml(digest, options);
}
