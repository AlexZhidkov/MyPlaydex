import {
  isActivityExpired,
  parseDateInput
} from '../../public/shared/discovery-engine.js';
import {
  PUBLIC_APP_ORIGIN,
  trimNonEmpty
} from './search-common.js';

export const DAILY_DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DAILY_DIGEST_MAX_ITEMS = 200;

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

/**
 * Escapes special HTML characters in dynamic text.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Converts a Firestore Timestamp, Date, ISO string, or epoch ms into epoch milliseconds.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function toCreatedAtMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = parseDateInput(value);
  return parsed ? parsed.date.getTime() : null;
}

/**
 * Selects published, non-expired Activities created within the rolling 24-hour window,
 * across all Regions (including Unreviewed and Unverified Listings), sorted newest-first
 * and capped at `maxItems`.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @param {Date|string|number} [options.now]
 * @param {number} [options.windowMs=DAILY_DIGEST_WINDOW_MS]
 * @param {number} [options.maxItems=DAILY_DIGEST_MAX_ITEMS]
 * @returns {{ items: Array<object>, totalCount: number, truncated: boolean }}
 */
export function selectDailyDigestActivities(activities, options = {}) {
  const {
    now = new Date(),
    windowMs = DAILY_DIGEST_WINDOW_MS,
    maxItems = DAILY_DIGEST_MAX_ITEMS
  } = options;

  const referenceDate = now instanceof Date ? now : new Date(now);
  const cutoffMs = referenceDate.getTime() - windowMs;

  const eligible = [];
  for (const activity of Array.isArray(activities) ? activities : []) {
    if (!activity || typeof activity !== 'object') {
      continue;
    }
    if (isActivityExpired(activity, referenceDate)) {
      continue;
    }
    const createdAtMs = toCreatedAtMs(activity.created_at);
    if (createdAtMs === null || createdAtMs < cutoffMs) {
      continue;
    }
    eligible.push({ activity, createdAtMs });
  }

  eligible.sort((a, b) => {
    if (b.createdAtMs !== a.createdAtMs) {
      return b.createdAtMs - a.createdAtMs;
    }
    return String(a.activity.id || '').localeCompare(String(b.activity.id || ''));
  });

  const totalCount = eligible.length;
  const items = eligible.slice(0, maxItems).map((entry) => entry.activity);

  return {
    items,
    totalCount,
    truncated: totalCount > maxItems
  };
}

function formatSummaryLine({ items, totalCount, truncated }) {
  if (totalCount === 0) {
    return 'No new activities were added in the last 24 hours.';
  }
  if (truncated) {
    return `Showing ${items.length} of ${totalCount} new activities added in the last 24 hours.`;
  }
  const noun = totalCount === 1 ? 'activity' : 'activities';
  return `${totalCount} new ${noun} added in the last 24 hours.`;
}

function resolveDigestVenueLabel(activity, title) {
  const titleLower = title.toLowerCase();
  const hasCanonicalVenue = Boolean(trimNonEmpty(activity.venue?.id)) || Boolean(trimNonEmpty(activity.venue?.google_place_id));
  const candidates = [
    activity.venue?.name,
    activity.venue?.address,
    activity.address,
    activity.venue?.suburb,
    activity.suburb
  ];

  for (const rawCandidate of candidates) {
    const candidate = trimNonEmpty(rawCandidate);
    if (!candidate) {
      continue;
    }
    if (hasCanonicalVenue || candidate.toLowerCase() !== titleLower) {
      return candidate;
    }
  }
  return '';
}

function renderActivityItem(activity) {
  const title = trimNonEmpty(activity.title) || 'Untitled Activity';
  const venueLabel = resolveDigestVenueLabel(activity, title);
  const organizerName = trimNonEmpty(activity.organizer?.name);
  const description = trimNonEmpty(activity.description);

  const parts = [`<h2>${escapeHtml(title)}</h2>`];
  if (venueLabel) {
    parts.push(`<p><strong>Venue:</strong> ${escapeHtml(venueLabel)}</p>`);
  }
  if (organizerName) {
    parts.push(`<p><strong>Organizer:</strong> ${escapeHtml(organizerName)}</p>`);
  }
  if (description) {
    parts.push(`<p>${escapeHtml(description)}</p>`);
  }

  return `      <li>\n        <article>\n          ${parts.join('\n          ')}\n        </article>\n      </li>`;
}

/**
 * Renders the daily digest selection as clean, indexable semantic HTML.
 *
 * @param {{ items: Array<object>, totalCount: number, truncated: boolean }} digest
 * @param {object} [options={}]
 * @param {string} [options.siteUrl=PUBLIC_APP_ORIGIN]
 * @returns {string}
 */
export function renderDailyDigestHtml(digest, options = {}) {
  const siteUrl = options.siteUrl || PUBLIC_APP_ORIGIN;
  const summaryLine = formatSummaryLine(digest);
  const listHtml = digest.items.length > 0
    ? `\n    <ol>\n${digest.items.map(renderActivityItem).join('\n')}\n    </ol>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>MyPlaydex — New Activities (Last 24 Hours)</title>
</head>
<body>
  <header>
    <h1>MyPlaydex — New Activities (Last 24 Hours)</h1>
    <p>Discover local activities on <a href="${escapeHtml(siteUrl)}">${escapeHtml(siteUrl)}</a>.</p>
    <p>${escapeHtml(summaryLine)}</p>
  </header>
  <main>${listHtml}
  </main>
</body>
</html>
`;
}

/**
 * Filters, orders, caps, and renders the `/daily-digest` HTML document.
 *
 * @param {Array<object>} activities
 * @param {object} [options={}]
 * @returns {string}
 */
export function buildDailyDigestHtml(activities, options = {}) {
  const digest = selectDailyDigestActivities(activities, options);
  return renderDailyDigestHtml(digest, options);
}
