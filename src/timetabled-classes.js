/**
 * Timetabled Classes Rule (ADR 0024)
 * MyPlaydex helps people discover something new, so a weekly class timetable for people who have
 * already joined is not an Activity, while a weekly session open to newcomers is. This module owns
 * the definitions; page extraction and the cleanup CLI both judge against them.
 */

import { isLeisureCentreTimetableUrl } from './pdf-timetable-seeds.js';

/** Bump when a definition changes, so saved judgements and extractions are made again. */
export const SESSION_TYPE_RULE_VERSION = 1;

export const SESSION_TYPE_CRITERIA = Object.freeze({
  open_session: 'Anyone can turn up or join for a single session without enrolling: social sport, a social run or walk, drop-in, come-and-try, a free trial session, a club or games night, a market, a meal, live entertainment, or another public gathering.',
  class_or_training: 'A regular class, lesson, course, term program, coaching session, or squad or team training that people enrol in or need a membership for, including classes split by grade, level or age group.',
  not_a_session: 'General gym access, opening hours, or a summary of everything a business offers, rather than one particular session.'
});

export const SESSION_TYPES = Object.freeze(Object.keys(SESSION_TYPE_CRITERIA));

const EXCLUDED_SESSION_TYPES = new Set(['class_or_training', 'not_a_session']);

/**
 * Checks whether a session type is one that does not belong in the app when it repeats weekly.
 *
 * @param {unknown} sessionType
 * @returns {boolean}
 */
export function isExcludedSessionType(sessionType) {
  return EXCLUDED_SESSION_TYPES.has(sessionType);
}

/**
 * Checks whether the rule covers an entry. Dated Activities are never covered, and neither are
 * the leisure-centre group fitness timetables, which are kept on purpose.
 *
 * @param {object} params
 * @param {boolean} params.isWeekly
 * @param {Array<string>} params.sourceUrls - Every page the entry was listed on
 * @returns {boolean}
 */
export function isCoveredByTimetableRule({ isWeekly, sourceUrls }) {
  return isWeekly && !sourceUrls.some(isLeisureCentreTimetableUrl);
}
