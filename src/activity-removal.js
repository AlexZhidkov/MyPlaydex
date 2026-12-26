/**
 * Activity Removal
 * Shared by the cleanup CLIs: removes Activities and clears duplicate flags that pointed at them.
 */

import { reconcileDanglingDuplicateReferences } from './activity-deduplicator.js';

/**
 * @param {Array<object>} activities - The whole /activities catalog
 * @param {Iterable<string>} ids - Activities to remove
 * @returns {{ deleteIds: Array<string>, updates: Array<object> }}
 *   `updates` are other Activities whose duplicate flag pointed at a removed one
 */
export function planActivityRemoval(activities, ids) {
  const deletedIds = new Set(ids);
  // Flags left dangling by anything else are not the caller's to repair.
  const flagged = activities.filter(({ duplicate_candidate_id: candidateId }) => deletedIds.has(candidateId));
  const { updatedActivities } = reconcileDanglingDuplicateReferences({ catalog: flagged, deletedIds });
  return { deleteIds: [...deletedIds], updates: updatedActivities };
}

/**
 * @param {object} adapter
 * @param {{ deleteIds: Array<string>, updates: Array<object> }} plan
 * @returns {Promise<object|null>} The write counts, or null when there was nothing to remove
 */
export async function applyActivityRemoval(adapter, { deleteIds, updates }) {
  return deleteIds.length === 0
    ? null
    : adapter.batchApplyActivityDeduplication({ updates, deleteIds });
}

/**
 * Throws when Firestore rejected any of the writes, so the CLI exits with an error.
 *
 * @param {string} label - Names the cleanup in the error
 * @param {object|null} applied
 */
export function assertRemovalApplied(label, applied) {
  if (!(applied?.failed > 0)) return;
  const cause = applied.errors?.[0];
  throw new Error(
    `${label} failed with ${applied.failed} failed Firestore writes${cause ? `: ${cause.message}` : ''}`,
    { cause }
  );
}
