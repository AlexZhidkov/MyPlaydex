import { PUBLIC_APP_ORIGIN, trimNonEmpty } from './search-common.js';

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
export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Resolves the display label for an Activity's Venue, suppressing unlinked
 * fallback venue names that merely duplicate the Activity title.
 *
 * @param {object} activity
 * @param {string} title
 * @returns {string}
 */
export function resolveDigestVenueLabel(activity, title) {
  const titleLower = title.toLowerCase();
  const hasCanonicalVenue =
    Boolean(trimNonEmpty(activity.venue?.id)) ||
    Boolean(trimNonEmpty(activity.venue?.google_place_id));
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

/**
 * Renders a list item wrapping an `<article>` with pre-rendered HTML fragments.
 *
 * @param {Array<string>} parts
 * @returns {string}
 */
export function renderDigestArticleItem(parts) {
  return `      <li>\n        <article>\n          ${parts.join('\n          ')}\n        </article>\n      </li>`;
}

/**
 * Renders a clean, indexable semantic HTML digest document.
 *
 * @param {object} params
 * @param {string} params.title
 * @param {string} params.summaryLine
 * @param {Array<string>} params.itemHtmlList
 * @param {string} [params.siteUrl=PUBLIC_APP_ORIGIN]
 * @returns {string}
 */
export function renderDigestDocument({
  title,
  summaryLine,
  itemHtmlList,
  siteUrl = PUBLIC_APP_ORIGIN
}) {
  const listHtml = itemHtmlList.length > 0
    ? `\n    <ol>\n${itemHtmlList.join('\n')}\n    </ol>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <p>Discover local activities on <a href="${escapeHtml(siteUrl)}">${escapeHtml(siteUrl)}</a>.</p>
    <p>${escapeHtml(summaryLine)}</p>
  </header>
  <main>${listHtml}
  </main>
</body>
</html>
`;
}
