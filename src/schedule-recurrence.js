/**
 * Schedule Recurrence Rules
 * Decides whether an Activity's words describe a weekly session or a dated one-off:
 * a weekday beside a calendar date describes that date, not a recurrence.
 * Text and calendar logic only: no network, storage, or crawler knowledge.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
// A year-less date this recently past is a stale page, not next year's Activity.
const RECENT_PAST_MS = 60 * DAY_MS;
// Dates spread over a week or more are a season or series, not one multi-day Activity.
const MAX_ONE_OFF_SPAN_MS = 6 * DAY_MS;

export const DAY_NAME_TO_INT = {
  sunday: 0,
  sundays: 0,
  sun: 0,
  monday: 1,
  mondays: 1,
  mon: 1,
  tuesday: 2,
  tuesdays: 2,
  tue: 2,
  wednesday: 3,
  wednesdays: 3,
  wed: 3,
  thursday: 4,
  thursdays: 4,
  thu: 4,
  friday: 5,
  fridays: 5,
  fri: 5,
  saturday: 6,
  saturdays: 6,
  sat: 6
};

export const MONTH_NAME_TO_NUM = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAY = '(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)';
const FULL_WEEKDAY = '(?:sun|mon|tues|wednes|thurs|fri|satur)day';
const DAY_NUMBER = '\\d{1,2}(?:st|nd|rd|th)?';

const DATE_MENTION_REGEX = new RegExp(
  [
    '\\b(?<isoYear>20\\d{2})-(?<isoMonth>\\d{2})-(?<isoDay>\\d{2})\\b',
    '\\b(?<slashDay>\\d{1,2})/(?<slashMonth>\\d{1,2})/(?<slashYear>20\\d{2})\\b',
    // "Friday 5th March 2027", "16 and 17 January 2027", "31 December"
    `(?<![\\d.:/])(?:\\b(?<dayFirstWeekday>${WEEKDAY})[,.]?\\s+)?(?:\\b(?<rangeDay>${DAY_NUMBER})\\s*(?:[-–—&]|and|to)\\s*(?:${WEEKDAY}[,.]?\\s+)?)?\\b(?<day>${DAY_NUMBER})\\s+(?:of\\s+)?(?<month>${MONTH})\\b(?:,?\\s+(?<year>20\\d{2})\\b)?`,
    // "Friday, March 5, 2027"
    `(?:\\b(?<monthFirstWeekday>${WEEKDAY})[,.]?\\s+)?\\b(?<leadingMonth>${MONTH})\\.?\\s+(?<trailingDay>${DAY_NUMBER})\\b(?![:.]?\\d|\\s*[ap]m\\b)(?:,?\\s+(?<trailingYear>20\\d{2})\\b)?`
  ].join('|'),
  'gi'
);

const RECURRENCE_WORD_REGEX = new RegExp(`\\b(?:every|weekly|${FULL_WEEKDAY}s)\\b`, 'i');
const WEEKDAY_WORD_REGEX = new RegExp(`\\b${FULL_WEEKDAY}s?\\b`, 'i');
const WEEKDAY_SESSIONS = `\\b${FULL_WEEKDAY}\\s+(?:mornings|afternoons|evenings|nights)\\b`;
const NUMERIC_DATE_REGEX = /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d{1,2}-\d{1,2}-\d{2,4}\b/;

const TERM_PATTERN = '\\b(?:school\\s+terms?|terms?\\s*[1-4]|term[\\s-]+(?:dates?|time|fees?|only)|(?:per|during|each|every|this|next|of)\\s+term)\\b';
const TERM_REGEX = new RegExp(TERM_PATTERN, 'i');

// Prose needs a narrower "every" than schedule fields do ("every ticket includes a drink").
const PROSE_RECURRENCE_REGEX = new RegExp(
  [
    `\\b(?:weekly|bi-?weekly|fortnightly|monthly|${FULL_WEEKDAY}s)\\b`,
    `\\b(?:every|each)\\s+(?:(?:other|second|1st|2nd|3rd|4th|first|third|fourth|last)\\s+)?(?:week|weekday|weekend|fortnight|month|${WEEKDAY})\\b`,
    WEEKDAY_SESSIONS,
    TERM_PATTERN
  ].join('|'),
  'i'
);

const RANGE_SEPARATOR_REGEX = /^\s*(?:[-–—&]|and|to|until|till?|through)\s*$/i;
// Dates that bound a series or an administrative step rather than name the Activity's day.
const BOUNDARY_PREFIX_REGEX = new RegExp(
  '\\b(?:from|start(?:s|ing)?|commenc(?:es|ing)|begin(?:s|ning)?|resum(?:es|ing)|return(?:s|ing)?|back|until|till?|end(?:s|ing)?|clos(?:es|ing)'
  + '|(?<!\\b(?:doors?|gates?)\\s)opens?|on\\s+sale|released|by|before|after|since|updated|est(?:ablished)?|founded|formed'
  + '|(?:start|end|finish|opening|closing|commencement)\\s+date)[\\s:.]+(?:(?:is|on|the|from|week|of)\\s+)*$',
  'i'
);
// "Next class Tuesday 5 January" names one session of a series.
const SERIES_SESSION_PREFIX_REGEX = /\b(?:next|first|last|final)\s+(?:class|session|training|meeting|meetup|game|match|lesson|rehearsal|round|run|ride)\b[^.!?\n]{0,25}$/i;
const OPEN_ENDED_SUFFIX_REGEX = /^\s*,?\s*(?:onwards?|and\s+ongoing)\b/i;
const NEGATED_PREFIX_REGEX = /\b(?:no|not|except|exclud(?:es|ing)|excl|closed|cancelled)\b[\s:.]*(?:\w+\s+){0,2}$/i;
const PREFIX_LENGTH = 60;

const TITLE_OCCASIONS = [
  { pattern: /\b(?:nye|new\s+year['’]?s?['’]?\s+eve)\b/i, day: 31, month: 12 },
  { pattern: /\bnew\s+year['’]?s?['’]?\s+day\b/i, day: 1, month: 1 },
  { pattern: /\b(?:christmas|xmas)\s+eve\b/i, day: 24, month: 12 },
  { pattern: /\b(?:christmas|xmas)\s+day\b/i, day: 25, month: 12 },
  { pattern: /\bboxing\s+day\b/i, day: 26, month: 12 }
];

const TITLE_ONE_OFF_REGEX = /\b(?:final|last|farewell|closing)\b[^|\n]{0,60}\b(?:of|for)\s+(?:the\s+|this\s+)?(?:year|season|summer|autumn|winter|spring|20\d{2})\b|\bfinal\s+(?:ever\s+)?(?:show|performance|party|gig)\b|\bfarewell\s+(?:show|performance|party|gig)\b|\bone[- ]off\b/i;
const PROSE_ONE_OFF_REGEX = new RegExp(
  [
    '\\bone[- ]night[- ]only\\b',
    '\\bone[- ]off\\s+(?:event|show|session|workshop|class|performance|party|gig)\\b',
    // "The final Super Sundowner of summer", but not "the last game of the season"
    '\\b(?:the|our)\\s+(?:final|last)\\s+(?!(?:class|session|training|meeting|game|match|lesson|round|week|day|date)\\b)[^.!?\\n]{1,60}\\b(?:of|for|this)\\s+(?:the\\s+)?(?:year|season|summer|autumn|winter|spring|20\\d{2})\\b'
  ].join('|'),
  'i'
);

function toIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const isRealDate = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return isRealDate ? date.toISOString().slice(0, 10) : null;
}

function toMs(isoDate) {
  return Date.parse(`${isoDate}T00:00:00Z`);
}

function weekdayOf(isoDate) {
  return new Date(toMs(isoDate)).getUTCDay();
}

/**
 * Resolves a day and month without a year to the year the source most plausibly means.
 * A stated weekday pins the year; otherwise the next occurrence wins, unless the date
 * has only recently passed.
 *
 * @param {{ day: number, month: number, weekday?: number | null }} parts
 * @param {Date | string | number} referenceDate - When the source was read
 * @returns {string | null} YYYY-MM-DD, or null for an impossible date
 */
export function resolveYearlessDate({ day, month, weekday = null }, referenceDate) {
  const reference = new Date(referenceDate);
  const referenceMs = reference.getTime();
  if (Number.isNaN(referenceMs)) return null;

  const year = reference.getUTCFullYear();
  const candidates = [year - 1, year, year + 1].map(y => toIsoDate(y, month, day)).filter(Boolean);

  if (weekday !== null) {
    const onWeekday = candidates
      .filter(date => weekdayOf(date) === weekday)
      .sort((a, b) => Math.abs(toMs(a) - referenceMs) - Math.abs(toMs(b) - referenceMs));
    if (onWeekday.length > 0) return onWeekday[0];
  }
  return candidates.find(date => toMs(date) >= referenceMs - RECENT_PAST_MS) ?? null;
}

/**
 * Finds the first weekday named in full ("Friday", "Fridays").
 *
 * @param {string} text
 * @returns {number | null} 0 (Sunday) to 6, or null when none is named
 */
export function findWeekday(text = '') {
  const match = WEEKDAY_WORD_REGEX.exec(text);
  return match ? DAY_NAME_TO_INT[match[0].toLowerCase()] : null;
}

/**
 * Checks a schedule field for explicit recurrence wording such as "every" or "Tuesdays".
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasRecurrenceWord(text = '') {
  return RECURRENCE_WORD_REGEX.test(text);
}

function parseMention(match, referenceDate) {
  const g = match.groups;
  const monthName = g.month || g.leadingMonth;
  const yearText = g.isoYear || g.slashYear || g.year || g.trailingYear;
  // "ages 8 to 12 may attend" is not a date.
  if (monthName === 'may' && !yearText) return null;

  const month = monthName ? MONTH_NAME_TO_NUM[monthName.toLowerCase()] : Number(g.isoMonth || g.slashMonth);
  const lastDay = parseInt(g.isoDay || g.slashDay || g.day || g.trailingDay, 10);
  const firstDay = g.rangeDay ? parseInt(g.rangeDay, 10) : lastDay;
  const weekdayName = g.dayFirstWeekday || g.monthFirstWeekday;
  const weekday = weekdayName ? DAY_NAME_TO_INT[weekdayName.slice(0, 3).toLowerCase()] : null;

  const first = yearText
    ? toIsoDate(Number(yearText), month, firstDay)
    : resolveYearlessDate({ day: firstDay, month, weekday }, referenceDate);
  if (!first) return null;
  const last = toIsoDate(Number(first.slice(0, 4)), month, lastDay);
  return { dates: last ? [first, last] : [first], weekday };
}

/**
 * Groups the dates named in prose, joining "1 Oct to 31 May" into one range.
 */
function extractDateGroups(text, referenceDate) {
  const groups = [];
  let previousEnd = null;
  let groupStart = 0;

  for (const match of text.matchAll(DATE_MENTION_REGEX)) {
    const mention = parseMention(match, referenceDate);
    if (!mention) continue;

    const { dates, weekday } = mention;
    const continuesRange = previousEnd !== null && RANGE_SEPARATOR_REGEX.test(text.slice(previousEnd, match.index));
    previousEnd = match.index + match[0].length;
    if (continuesRange) {
      groups.at(-1).dates.push(...dates);
      groups.at(-1).weekdays.push(weekday);
      groups.at(-1).text = text.slice(groupStart, previousEnd);
      continue;
    }

    groupStart = match.index;
    const prefix = text.slice(Math.max(0, match.index - PREFIX_LENGTH), match.index);
    groups.push({
      text: match[0],
      dates,
      weekdays: [weekday],
      isBoundary: BOUNDARY_PREFIX_REGEX.test(prefix)
        || SERIES_SESSION_PREFIX_REGEX.test(prefix)
        || OPEN_ENDED_SUFFIX_REGEX.test(text.slice(previousEnd)),
      isNegated: NEGATED_PREFIX_REGEX.test(prefix)
    });
  }
  return groups;
}

/**
 * Keeps the dates an Activity happens on, dropping cancelled dates and lone start, end or
 * booking dates. "From 5 to 7 March" is a complete range, so it stays.
 */
function selectOccurrences(groups) {
  return groups.filter(group => !group.isNegated && !(group.isBoundary && new Set(group.dates).size === 1));
}

/** "Friday 5 - Sunday 21 February" runs continuously; "Friday 5 February - Friday 26 March" repeats. */
function runsBetweenDifferentWeekdays({ weekdays }) {
  return new Set(weekdays.filter(weekday => weekday !== null)).size > 1;
}

function toDateSpan(dates) {
  const sorted = [...dates].sort();
  const start = sorted[0];
  const end = sorted.at(-1);
  return { start, end, isShort: toMs(end) - toMs(start) <= MAX_ONE_OFF_SPAN_MS };
}

function spanIncludesWeekday({ start, end }, weekday) {
  if (typeof weekday !== 'number') return true;
  for (let ms = toMs(start); ms <= toMs(end); ms += DAY_MS) {
    if (new Date(ms).getUTCDay() === weekday) return true;
  }
  return false;
}

/**
 * Decides whether a source's schedule field (not free prose) describes a weekly Activity.
 * It does when it says so outright, or names a weekday with any of: no calendar date, term
 * wording, only a start or exception date ("Friday from 5 February"), or a season-long range
 * on that weekday ("Friday 30 January - Friday 27 November").
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isWeeklyScheduleText(text = '') {
  if (hasRecurrenceWord(text)) return true;
  if (findWeekday(text) === null) return false;
  if (TERM_REGEX.test(text)) return true;

  // Only how far apart the dates are matters here, so the year they resolve to does not.
  const groups = extractDateGroups(text, new Date());
  if (groups.length === 0) return !NUMERIC_DATE_REGEX.test(text);
  const occurrences = selectOccurrences(groups);
  if (occurrences.length === 0) return true;
  return !toDateSpan(occurrences.flatMap(group => group.dates)).isShort && !occurrences.some(runsBetweenDifferentWeekdays);
}

/**
 * Finds the day or short run of days a one-off happens on. Dates on other weekdays, such as a
 * ticket sale date, are set aside when the named dates do not form one run together.
 *
 * @returns {OneOffDetection | null}
 */
function findDatedOccurrence(groups, weekday) {
  const occurrences = selectOccurrences(groups);
  const onWeekday = occurrences.filter(group => spanIncludesWeekday(toDateSpan(group.dates), weekday));
  if (onWeekday.length === 0) return null;
  return [occurrences, onWeekday]
    .map(candidates => ({
      span: toDateSpan(candidates.flatMap(group => group.dates)),
      evidence: [...new Set(candidates.map(group => group.text))].join(', ')
    }))
    .find(({ span }) => span.isShort) ?? null;
}

/** @returns {OneOffDetection | null} An occasion on another weekday than scheduled has no span. */
function findTitleOccasion(title, weekday, referenceDate) {
  for (const { pattern, day, month } of TITLE_OCCASIONS) {
    const match = pattern.exec(title);
    if (!match || NEGATED_PREFIX_REGEX.test(title.slice(0, match.index))) continue;
    const date = resolveYearlessDate({ day, month }, referenceDate);
    const span = { start: date, end: date };
    return { span: spanIncludesWeekday(span, weekday) ? span : null, evidence: match[0] };
  }
  return null;
}

/**
 * Turns a weekly schedule into a one-off, keeping its times.
 *
 * @param {object} schedule - Canonical schedule
 * @param {{ start: string, end: string } | null} [span] - Its dates, or null when unknown
 * @returns {object} Canonical schedule
 */
export function toOneOff(schedule, span = null) {
  return {
    ...schedule,
    recurrence: 'none',
    start_date: span?.start ?? null,
    end_date: span?.end ?? null,
    day_of_week: span ? weekdayOf(span.start) : null
  };
}

/**
 * @typedef {object} OneOffDetection
 * @property {{ start: string, end: string } | null} span - Its dates, or null when unknown
 * @property {string} evidence - The Activity's own words that show it is a one-off
 */

/**
 * Finds the words showing that an Activity labelled weekly is a one-off, and the dates they name.
 * Returns null when the schedule is not an undated weekly one, or when the text describes a
 * genuine series.
 *
 * A date only counts when it falls on the schedule's weekday, so an unrelated date in a
 * weekly Activity's description does not convert it.
 *
 * @param {object} params
 * @param {object} params.schedule - Canonical schedule
 * @param {string} [params.title]
 * @param {string} [params.description]
 * @param {Date | string | number} [params.referenceDate] - When the source was read
 * @returns {OneOffDetection | null}
 */
export function detectOneOff({ schedule, title = '', description = '', referenceDate = new Date() }) {
  if (schedule?.recurrence !== 'weekly' || schedule.start_date) return null;

  const text = `${title}\n${description}`;
  if (PROSE_RECURRENCE_REGEX.test(text)) return null;

  const groups = extractDateGroups(text, referenceDate);
  if (groups.some(group => !toDateSpan(group.dates).isShort)) return null;

  const dated = findDatedOccurrence(groups, schedule.day_of_week)
    ?? findTitleOccasion(title, schedule.day_of_week, referenceDate);
  if (dated) return dated;

  const wording = TITLE_ONE_OFF_REGEX.exec(title) ?? PROSE_ONE_OFF_REGEX.exec(text);
  return wording ? { span: null, evidence: wording[0] } : null;
}

/**
 * Corrects a schedule labelled weekly when the Activity's own words show it is a one-off
 * (see `detectOneOff`); any other schedule comes back unchanged. A one-off whose date cannot
 * be established comes back with `recurrence: 'none'` and no `start_date`.
 *
 * @param {object} params - As for `detectOneOff`
 * @returns {object} Canonical schedule
 */
export function resolveOneOffSchedule(params) {
  const oneOff = detectOneOff(params);
  return oneOff ? toOneOff(params.schedule, oneOff.span) : params.schedule;
}
