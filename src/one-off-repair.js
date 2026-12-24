/**
 * One-Off Repair Planning
 * Plans the correction of stored Activities labelled weekly whose own words show they are
 * one-offs (issue #142). Pure planning: no network or storage.
 */

import { getTodayAwstDate } from '../public/shared/discovery-engine.js';
import { computeActivityExpireAt, normalizeCuratedFields } from '../public/shared/listing-domain.js';
import {
  isSameActivity,
  mergeDuplicatePair,
  reconcileDanglingDuplicateReferences,
  toTimestampMillis
} from './activity-deduplicator.js';
import { slugify } from './sanitizer.js';
import { detectOneOff, toOneOff } from './schedule-recurrence.js';

/**
 * @typedef {object} OneOffRepair
 * @property {'correct' | 'merge' | 'remove' | 'flag' | 'keep'} action
 * @property {string} id
 * @property {string} title
 * @property {string} evidence - The words that show it is a one-off
 * @property {object} schedule - The schedule as stored
 * @property {{ start: string, end: string } | null} span - The dates acted on, or null when unknown
 * @property {string} [mergedWithId] - For `merge`: the correct record that already exists
 * @property {string} [survivorId] - For `merge`: which of the two records is kept
 */

/**
 * Detects a mislabelled one-off as of when the record was crawled. The record does not say when
 * its text was last read, only when it was first and last written, so a date that falls in
 * different years for those two times is unknown.
 */
function detectStoredOneOff({ schedule, title, description, created_at: createdAt, updated_at: updatedAt }, now) {
  const writtenAt = [createdAt, updatedAt].map(toTimestampMillis).filter(Number.isFinite);
  const [first, last = first] = (writtenAt.length > 0 ? writtenAt : [now])
    .map(referenceDate => detectOneOff({ schedule, title, description, referenceDate }));
  if (!first || !last) return null;
  const isSameSpan = first.span?.start === last.span?.start && first.span?.end === last.span?.end;
  return isSameSpan ? first : { ...first, span: null };
}

function isScheduleCurated(activity) {
  return normalizeCuratedFields(activity.curated_fields)
    .some(field => field === 'schedule' || field.startsWith('schedule.'));
}

function withExpiry(activity) {
  return { ...activity, expire_at: computeActivityExpireAt(activity.schedule) };
}

function withDates(activity, span) {
  return withExpiry({ ...activity, schedule: toOneOff(activity.schedule, span) });
}

function spanOf({ start_date: start, end_date: end }) {
  return { start, end: end || start };
}

/**
 * Finds the correctly dated record of the same one-off: one whose dates include the stated ones.
 * A one-off that states no date needs a record with its own title, and none that disagree on the
 * date, because "Super Sundowner" does not say when "FINAL Super Sundowner of Summer" is.
 */
function findCorrectRecord(activity, statedSpan, catalog) {
  const dated = catalog.filter(({ schedule }) => schedule?.recurrence !== 'weekly' && schedule?.start_date);
  if (statedSpan) {
    return dated.find((record) => {
      const span = spanOf(record.schedule);
      const overlaps = span.start <= statedSpan.end && statedSpan.start <= span.end;
      return overlaps && isSameActivity(withDates(activity, span), record);
    }) ?? null;
  }
  const title = slugify(activity.title);
  const matches = dated.filter(record => slugify(record.title) === title && isSameActivity(activity, record));
  const dates = new Set(matches.map(({ schedule }) => schedule.start_date));
  return dates.size === 1 ? matches[0] : null;
}

/**
 * Plans the repair of every one-off Activity stored as weekly:
 * - a correct record of it already exists: `merge` the two
 * - its stated date has passed: `remove`
 * - its date is known: `correct` the schedule and expiry
 * - its date is unknown: `flag` it, undated, for Admin review
 * - an Admin curated its schedule: `keep` it as it is
 *
 * @param {object} params
 * @param {Array<object>} [params.activities] - The whole /activities catalog
 * @param {Date} [params.now]
 * @returns {{
 *   scanned: number,
 *   repairs: Array<OneOffRepair>,
 *   updatedFlagIds: Array<string>,
 *   updates: Array<object>,
 *   deleteIds: Array<string>
 * }} `updatedFlagIds` are other Activities whose duplicate flag pointed at a deleted record
 */
export function planOneOffRepair({ activities = [], now = new Date() } = {}) {
  const today = getTodayAwstDate(now);
  const catalog = new Map(activities.map(activity => [activity.id, activity]));
  const changedIds = new Set();
  const removedIds = new Set();
  const mergedInto = new Map();

  const isCurrent = span => Boolean(span) && span.end >= today;
  const stageUpdate = (activity) => {
    catalog.set(activity.id, activity);
    changedIds.add(activity.id);
  };

  const stageRepair = (activity, statedSpan) => {
    if (isScheduleCurated(activity)) return { action: 'keep', span: statedSpan };

    const correctRecord = findCorrectRecord(activity, statedSpan, [...catalog.values()]);
    const recordSpan = correctRecord && spanOf(correctRecord.schedule);
    if (isCurrent(recordSpan) || (correctRecord && isCurrent(statedSpan))) {
      const { survivor, redundantId } = mergeDuplicatePair(withDates(activity, recordSpan), correctRecord);
      catalog.delete(redundantId);
      mergedInto.set(redundantId, survivor.id);
      stageUpdate(withExpiry(survivor));
      return { action: 'merge', span: recordSpan, mergedWithId: correctRecord.id, survivorId: survivor.id };
    }
    if (!statedSpan) {
      stageUpdate({ ...withDates(activity, null), needs_review: true, review_reason: 'missing_date' });
      return { action: 'flag', span: null };
    }
    if (!isCurrent(statedSpan)) {
      catalog.delete(activity.id);
      removedIds.add(activity.id);
      return { action: 'remove', span: statedSpan };
    }
    stageUpdate(withDates(activity, statedSpan));
    return { action: 'correct', span: statedSpan };
  };

  // Dated ones first, so that an undated copy can find a sibling corrected in the same run.
  const oneOffs = activities
    .map(activity => ({ activity, oneOff: detectStoredOneOff(activity, now) }))
    .filter(({ oneOff }) => oneOff)
    .sort((a, b) => Number(!a.oneOff.span) - Number(!b.oneOff.span));

  const repairs = [];
  for (const { activity, oneOff } of oneOffs) {
    const { id, title, schedule } = activity;
    repairs.push({ id, title, evidence: oneOff.evidence, schedule, ...stageRepair(activity, oneOff.span) });
  }

  const deletedIds = new Set([...removedIds, ...mergedInto.keys()]);
  const { updatedActivities } = reconcileDanglingDuplicateReferences({
    catalog: [...catalog.values()],
    mergedInto,
    deletedIds: removedIds
  });
  const updatedFlagIds = [];
  for (const updated of updatedActivities) {
    // Flags left dangling by anything else are not this command's to repair.
    if (!deletedIds.has(catalog.get(updated.id).duplicate_candidate_id)) continue;
    if (!changedIds.has(updated.id)) updatedFlagIds.push(updated.id);
    stageUpdate(updated);
  }

  return {
    scanned: activities.length,
    repairs,
    updatedFlagIds,
    updates: [...changedIds].filter(id => catalog.has(id)).map(id => catalog.get(id)),
    deleteIds: [...deletedIds]
  };
}
