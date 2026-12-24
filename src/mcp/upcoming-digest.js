import {
  getTodayAwstDate,
  isActivityExpired,
  isActivityUpcoming,
  isWeeklyActivity,
  resolveActivityDateTime
} from '../../public/shared/discovery-engine.js';
import {
  computeScheduleDayOfWeek,
  DAY_NAMES,
  isValidHttpUrl
} from '../../public/shared/listing-domain.js';
import {
  escapeHtml,
  renderDigestArticleItem,
  renderDigestDocument,
  renderDigestList,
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
 * An Activity resolved to its occurrence within the window.
 * @typedef {{ activity: object, date: string, time: string | null }} UpcomingDigestEntry
 */

/**
 * One calendar date of the window: how many Activities were eligible and which were selected.
 * @typedef {{ date: string, eligibleCount: number, entries: Array<UpcomingDigestEntry> }} UpcomingDigestDay
 */

/**
 * @typedef {object} UpcomingDigest
 * @property {Array<object>} items Selected Activities, in display order.
 * @property {Array<UpcomingDigestEntry>} entries Selected occurrences, in display order.
 * @property {Array<UpcomingDigestDay>} days Every calendar date the window touches.
 * @property {number} totalCount Eligible Activities before the cap.
 * @property {boolean} truncated
 * @property {string} startDateAwst
 * @property {string} endDateAwst
 * @property {number} windowDays
 * @property {string} generatedAt
 */

/**
 * @typedef {object} UpcomingDigestPayload
 * @property {string} generated_at
 * @property {number} window_days
 * @property {string} region_id
 * @property {number} count Returned items.
 * @property {number} total_count Eligible Activities before the cap.
 * @property {boolean} truncated
 * @property {Array<{ date: string, eligible_count: number, returned_count: number }>} days
 * @property {Array<object>} items
 */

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

/** Rejects well-formed but impossible dates such as `2026-11-31`. */
function isRealCalendarDate(dateStr) {
  return addDaysToCalendarDate(dateStr, 0) === dateStr;
}

function isWithinRollingWindow({ date, time }, { startDateAwst, endDateAwst, windowEndMs, maxUntimedDateAwst }) {
  if (!date || date < startDateAwst || date > endDateAwst || !isRealCalendarDate(date)) {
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

function compareEntriesChronologically(a, b) {
  if (a.date !== b.date) {
    return a.date.localeCompare(b.date);
  }
  const timeOrder = compareOptionalTimes(a.time, b.time);
  if (timeOrder !== 0) {
    return timeOrder;
  }
  return String(a.activity.id || '').localeCompare(String(b.activity.id || ''));
}

/**
 * Shares `maxItems` slots across days, one slot per day per round starting with the
 * soonest day. Days drop out once their demand is met, so unused slots flow to busier days.
 *
 * @param {Array<number>} demands Eligible count for each day, in calendar order.
 * @param {number} maxItems
 * @returns {Array<number>} Slots granted to each day, in the same order.
 */
function allocateDaySlots(demands, maxItems) {
  const slots = demands.map(() => 0);
  let remaining = Math.min(maxItems, demands.reduce((sum, demand) => sum + demand, 0));
  while (remaining > 0) {
    for (let day = 0; day < demands.length && remaining > 0; day += 1) {
      if (slots[day] < demands[day]) {
        slots[day] += 1;
        remaining -= 1;
      }
    }
  }
  return slots;
}

function groupEntriesByDay(entries, { startDateAwst, endDateAwst }) {
  const byDate = new Map();
  for (let date = startDateAwst; date <= endDateAwst; date = addDaysToCalendarDate(date, 1)) {
    byDate.set(date, []);
  }
  for (const entry of entries) {
    byDate.get(entry.date).push(entry);
  }
  return [...byDate].map(([date, dayEntries]) => ({ date, entries: dayEntries }));
}

/**
 * Picks a day's share, one-off Activities ahead of weekly ones and soonest first within each,
 * and returns the picks in chronological order.
 */
function selectDayEntries(dayEntries, slotCount) {
  const oneOffs = dayEntries.filter(({ activity }) => !isWeeklyActivity(activity));
  const weeklies = dayEntries.filter(({ activity }) => isWeeklyActivity(activity));
  return [...oneOffs, ...weeklies].slice(0, slotCount).sort(compareEntriesChronologically);
}

/**
 * Selects verified, reviewed, non-expired Perth Activities occurring within the
 * rolling 7-day AWST window. The cap is shared fairly across days, one-off Activities are
 * chosen ahead of weekly ones within a day, and the result is ordered chronologically.
 *
 * `days` lists every calendar date the window touches: eight when it starts mid-day, since
 * the rolling window then ends part-way through the eighth.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @param {Date|string|number} [options.now]
 * @param {number} [options.windowDays=UPCOMING_DIGEST_WINDOW_DAYS]
 * @param {number} [options.maxItems=UPCOMING_DIGEST_MAX_ITEMS]
 * @returns {UpcomingDigest}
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

  eligible.sort(compareEntriesChronologically);

  const eligibleDays = groupEntriesByDay(eligible, { startDateAwst, endDateAwst });
  const slots = allocateDaySlots(eligibleDays.map((day) => day.entries.length), maxItems);
  const days = eligibleDays.map((day, index) => ({
    date: day.date,
    eligibleCount: day.entries.length,
    entries: selectDayEntries(day.entries, slots[index])
  }));
  const entries = days.flatMap((day) => day.entries);
  const totalCount = eligible.length;
  const items = entries.map((entry) => entry.activity);

  return {
    items,
    entries,
    days,
    totalCount,
    truncated: totalCount > maxItems,
    startDateAwst,
    endDateAwst,
    windowDays,
    generatedAt: referenceDate.toISOString()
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

function formatVenueWithSuburb(venueLabel, suburb) {
  if (venueLabel && suburb && !venueLabel.toLowerCase().includes(suburb.toLowerCase())) {
    return `${venueLabel}, ${suburb}`;
  }
  return venueLabel || suburb;
}

function normalizeUpcomingActivityItem({ activity, date, time }) {
  const title = trimNonEmpty(activity.title) || 'Untitled Activity';
  const venueLabel = resolveDigestVenueLabel(activity, title);
  const suburb = trimNonEmpty(activity.venue?.suburb) || trimNonEmpty(activity.suburb);

  return {
    id: trimNonEmpty(activity.id) || null,
    title,
    category: trimNonEmpty(activity.category) || null,
    subcategory: resolveSubcategoryDisplay(activity) || null,
    start_date: date || null,
    start_time: time || null,
    end_date: trimNonEmpty(activity.schedule?.end_date || activity.end_date) || null,
    venueLabel: venueLabel || null,
    suburb: suburb || null,
    venueDisplay: formatVenueWithSuburb(venueLabel, suburb),
    organizer: trimNonEmpty(activity.organizer?.name) || null,
    url: isValidHttpUrl(activity.source_url) ? activity.source_url.trim() : null,
    description: trimNonEmpty(activity.description) || null
  };
}

function renderUpcomingActivityItem(entry) {
  const item = normalizeUpcomingActivityItem(entry);
  const whenLabel = formatAwstWhen(entry.date, entry.time);
  const datetimeAttr = formatAwstDatetimeAttr(entry.date, entry.time);

  const parts = [
    `<h3>${escapeHtml(item.title)}</h3>`,
    `<p><strong>When:</strong> <time datetime="${escapeHtml(datetimeAttr)}">${escapeHtml(whenLabel)}</time></p>`
  ];
  if (item.category) {
    parts.push(`<p><strong>Category:</strong> ${escapeHtml(item.category)}</p>`);
  }
  if (item.subcategory) {
    parts.push(`<p><strong>Subcategory:</strong> ${escapeHtml(item.subcategory)}</p>`);
  }
  if (item.venueDisplay) {
    parts.push(`<p><strong>Venue:</strong> ${escapeHtml(item.venueDisplay)}</p>`);
  }
  if (item.organizer) {
    parts.push(`<p><strong>Organizer:</strong> ${escapeHtml(item.organizer)}</p>`);
  }
  if (item.description) {
    parts.push(`<p>${escapeHtml(item.description)}</p>`);
  }
  if (item.url) {
    parts.push(`<p><a href="${escapeHtml(item.url)}" rel="noopener noreferrer">Official listing / details</a></p>`);
  }

  return renderDigestArticleItem(parts);
}

function formatDayHeading(date) {
  return `${DAY_NAMES[computeScheduleDayOfWeek({ start_date: date })]} ${date}`;
}

function renderDaySection({ date, eligibleCount, entries }) {
  const totalsHtml = entries.length < eligibleCount
    ? `\n    <p>Showing ${entries.length} of ${eligibleCount} activities on this day.</p>`
    : '';
  const listHtml = renderDigestList(entries.map(renderUpcomingActivityItem));
  return `\n    <section>\n    <h2>${escapeHtml(formatDayHeading(date))}</h2>${totalsHtml}${listHtml}\n    </section>`;
}

/**
 * Renders the upcoming digest selection as clean, indexable semantic HTML.
 *
 * @param {UpcomingDigest} digest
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
    contentHtml: digest.days
      .filter((day) => day.eligibleCount > 0)
      .map(renderDaySection)
      .join(''),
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

function projectUpcomingDigestJsonItem(entry) {
  const item = normalizeUpcomingActivityItem(entry);
  return {
    id: item.id,
    title: item.title,
    category: item.category,
    subcategory: item.subcategory,
    start_date: item.start_date,
    start_time: item.start_time,
    end_date: item.end_date,
    venue: item.venueLabel,
    suburb: item.suburb,
    organizer: item.organizer,
    url: item.url,
    description: item.description
  };
}

/**
 * Renders the upcoming digest selection as a structured JSON payload.
 *
 * @param {UpcomingDigest} digest
 * @param {object} [options={}]
 * @param {Date|string|number} [options.now]
 * @param {number} [options.windowDays=UPCOMING_DIGEST_WINDOW_DAYS]
 * @returns {UpcomingDigestPayload}
 */
export function renderUpcomingDigestJson(digest, options = {}) {
  const items = digest.entries.map(projectUpcomingDigestJsonItem);
  const generatedAt = digest.generatedAt
    || (options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())).toISOString();
  const windowDays = options.windowDays ?? digest.windowDays ?? UPCOMING_DIGEST_WINDOW_DAYS;

  return {
    generated_at: generatedAt,
    window_days: windowDays,
    region_id: DEFAULT_REGION_ID,
    count: items.length,
    total_count: digest.totalCount,
    truncated: digest.truncated,
    days: digest.days.map((day) => ({
      date: day.date,
      eligible_count: day.eligibleCount,
      returned_count: day.entries.length
    })),
    items
  };
}

/**
 * Filters, orders, caps, and renders the `/upcoming-digest` JSON payload.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @returns {UpcomingDigestPayload}
 */
export function buildUpcomingDigestJson(activities, options = {}) {
  const digest = selectUpcomingDigestActivities(activities, options);
  return renderUpcomingDigestJson(digest, options);
}
