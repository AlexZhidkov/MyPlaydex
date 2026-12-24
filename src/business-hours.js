/**
 * Business Hours Rule
 * Recognises entries that say when an office or business is open. That is not a scheduled
 * gathering, so it is not an Activity. Text only: no network, storage, or crawler knowledge.
 */

import { DAY_NAME_TO_INT, MONTH_NAME_TO_NUM } from './schedule-recurrence.js';

const HOURS_PHRASE_REGEX = /\b(?:office|reception|admin(?:istration)?|opening|open|trading|business|operating)[\s-]+(?:hours|times)\b/i;

// "Opening Hours - Nedlands Yacht Club". Office hours are left out: "Office Hours: Live Comedy".
const LEADING_HOURS_REGEX = /^\s*(?:opening|trading|business|operating)[\s-]+(?:hours|times)(?:\s*[-–—:|]|\s+(?:at|for|of)\s)/i;

// "Social Tennis After Office Hours" is an Activity placed relative to the hours.
const RELATIVE_PREFIX_REGEX = /\b(?:(?:after|before|outside|beyond|during|within)\s+(?:[\w'’]+\s+){0,2}|(?:in|of)\s+(?:(?:the|our)\s+)?)$/i;
const RELATIVE_PREFIX_LENGTH = 60;

const WORD_SEPARATOR_REGEX = /[\s\-–—:|,&/()[\]]+|[.!]+(?=\s|$)/;

// Words that only say which days, times or season the hours are for.
const WHEN_WORDS = new Set([
  ...Object.keys(DAY_NAME_TO_INT),
  ...Object.keys(MONTH_NAME_TO_NUM),
  'tues', 'thur', 'thurs', 'am', 'pm', 'a.m', 'p.m',
  'daily', 'weekday', 'weekdays', 'weekend', 'weekends', 'summer', 'autumn', 'winter', 'spring', 'season',
  'school', 'public', 'holiday', 'holidays', 'period', 'closed',
  'christmas', 'xmas', 'easter', 'good', 'new', 'year', 'years', "year's", 'year’s', 'boxing', 'eve', 'day',
  'from', 'to', 'until', 'til', 'till', 'and', 'the', 'over', 'for', 'by', 'appointment'
]);
const NUMBER_OR_TIME_REGEX = /^\d{1,4}(?:\.\d{2})?(?:st|nd|rd|th|[ap]\.?m)?$/;

function isWhenWord(word) {
  const normalized = word.toLowerCase();
  return WHEN_WORDS.has(normalized) || NUMBER_OR_TIME_REGEX.test(normalized);
}

/**
 * Checks whether a title names office or opening hours, such as "Nedlands Yacht Club Office Hours"
 * or "Opening Hours - Monday". Pass only the title: a real Activity's description often mentions
 * the Venue's hours.
 *
 * @param {unknown} title
 * @returns {boolean}
 */
export function isBusinessHoursTitle(title) {
  if (typeof title !== 'string') return false;
  if (LEADING_HOURS_REGEX.test(title)) return true;

  const match = HOURS_PHRASE_REGEX.exec(title);
  if (!match) return false;
  const prefix = title.slice(Math.max(0, match.index - RELATIVE_PREFIX_LENGTH), match.index);
  if (RELATIVE_PREFIX_REGEX.test(prefix)) return false;
  return title
    .slice(match.index + match[0].length)
    .split(WORD_SEPARATOR_REGEX)
    .every(word => !word || isWhenWord(word));
}
