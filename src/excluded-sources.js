/**
 * Shared Sports Fixture Portal & Match-Draw Exclusion Rules
 * Single source of truth for domains and URL path patterns excluded from
 * Organizer website crawling, directory harvesting, PDF timetable ingestion,
 * Facebook link enrichment, Activity extraction, and cleanup tooling.
 *
 * Dedicated fixture/competition portals (e.g. Spawtz, PlayHQ, GameDay) are
 * excluded at the domain level. Hybrid club-website hosts (such as
 * `revolutionise.com.au`) remain crawlable and are filtered via path
 * exclusions and extraction noise rules instead.
 */

export const EXCLUDED_FIXTURE_PORTAL_DOMAINS = Object.freeze([
  'spawtz.com',
  'playhq.com',
  'gameday.com.au',
  'mygameday.app',
  'sportstg.com',
  'sportingpulse.com',
  'sportingpulse.net',
  'squadi.com',
  'dribl.com',
  'mycricket.cricket.com.au',
  'fixionline.com',
  'myhoops.com.au',
  'playfootball.com.au',
  'netballconnect.com.au'
]);

export const EXCLUDED_FIXTURE_PATH_SEGMENTS = Object.freeze([
  'fixtures',
  'fixture',
  'ladders',
  'ladder',
  'draws',
  'draw',
  'standings',
  'results',
  'match-centre',
  'matchcentre',
  'scores'
]);

const EXCLUDED_FIXTURE_PATH_SEGMENT_SET = new Set(EXCLUDED_FIXTURE_PATH_SEGMENTS);

const EXCLUDED_FIXTURE_PDF_REGEX = /(?:^|[^a-z0-9])(?:fixtures?|ladders?|draws?|standings|results|match[-_ ]?centre|scores)(?:$|[^a-z0-9])/i;

function normalizeHostname(hostOrUrl) {
  if (typeof hostOrUrl !== 'string') return '';
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return '';

  let hostname = '';
  if (trimmed.includes('://')) {
    try {
      hostname = new URL(trimmed).hostname;
    } catch {
      return '';
    }
  } else {
    try {
      hostname = new URL(`https://${trimmed}`).hostname;
    } catch {
      hostname = trimmed.split(/[/?#]/)[0];
    }
  }

  return hostname.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

/**
 * Returns true if `hostOrUrl` belongs to a dedicated sports fixture portal
 * domain in `excludedDomains` (matching exact normalized host or subdomain).
 *
 * @param {unknown} hostOrUrl
 * @param {Iterable<string>} [excludedDomains=EXCLUDED_FIXTURE_PORTAL_DOMAINS]
 * @returns {boolean}
 */
export function isExcludedFixturePortalHost(
  hostOrUrl,
  excludedDomains = EXCLUDED_FIXTURE_PORTAL_DOMAINS
) {
  const host = normalizeHostname(hostOrUrl);
  if (!host) return false;

  for (const rawEntry of excludedDomains || []) {
    const entry = normalizeHostname(rawEntry);
    if (!entry) continue;
    if (host === entry || host.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

function extractPathname(urlOrPath) {
  if (typeof urlOrPath !== 'string') return '';
  const trimmed = urlOrPath.trim();
  if (!trimmed) return '';

  if (trimmed.includes('://') || trimmed.startsWith('//')) {
    try {
      const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
      return new URL(normalized).pathname;
    } catch {
      return '';
    }
  }

  return trimmed.split(/[?#]/)[0];
}

/**
 * Extracts normalized (URI-decoded, trimmed, lowercase) non-empty path segments
 * from a URL or pathname string.
 *
 * @param {unknown} urlOrPath
 * @returns {Array<string>}
 */
export function extractNormalizedPathSegments(urlOrPath) {
  const pathname = extractPathname(urlOrPath);
  if (!pathname) return [];

  return pathname
    .split('/')
    .map(segment => {
      try {
        return decodeURIComponent(segment).trim().toLowerCase();
      } catch {
        return segment.trim().toLowerCase();
      }
    })
    .filter(Boolean);
}

/**
 * Returns true if any normalized path segment in `urlOrPath` is in `segmentSet`.
 *
 * @param {unknown} urlOrPath
 * @param {Set<string>} segmentSet
 * @returns {boolean}
 */
export function hasMatchingPathSegment(urlOrPath, segmentSet) {
  if (!(segmentSet instanceof Set) || segmentSet.size === 0) return false;
  return extractNormalizedPathSegments(urlOrPath).some(segment => segmentSet.has(segment));
}

/**
 * Returns true if a URL or path contains an excluded fixture/ladder/draw path
 * segment, or points to a `.pdf` whose filename matches excluded fixture keywords.
 *
 * @param {unknown} urlOrPath
 * @returns {boolean}
 */
export function isExcludedFixturePath(urlOrPath) {
  const segments = extractNormalizedPathSegments(urlOrPath);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    if (EXCLUDED_FIXTURE_PATH_SEGMENT_SET.has(segment)) {
      return true;
    }
  }

  const basename = segments[segments.length - 1] || '';
  if (basename.endsWith('.pdf') && EXCLUDED_FIXTURE_PDF_REGEX.test(basename)) {
    return true;
  }

  return false;
}

/**
 * Classifies whether a URL is excluded because it belongs to a dedicated
 * fixture portal domain or an excluded fixture/ladder/draw path.
 *
 * @param {unknown} rawUrl
 * @param {{ excludedDomains?: Iterable<string> }} [options={}]
 * @returns {{ excluded: boolean, reason: 'fixture_portal_domain' | 'fixture_path' | null }}
 */
export function classifyExcludedFixtureUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { excluded: false, reason: null };
  }
  if (isExcludedFixturePortalHost(rawUrl, options.excludedDomains)) {
    return { excluded: true, reason: 'fixture_portal_domain' };
  }
  if (isExcludedFixturePath(rawUrl)) {
    return { excluded: true, reason: 'fixture_path' };
  }
  return { excluded: false, reason: null };
}

/**
 * Returns true if `rawUrl` matches an excluded fixture portal domain or path.
 *
 * @param {unknown} rawUrl
 * @param {{ excludedDomains?: Iterable<string> }} [options={}]
 * @returns {boolean}
 */
export function isExcludedFixtureUrl(rawUrl, options = {}) {
  return classifyExcludedFixtureUrl(rawUrl, options).excluded;
}
