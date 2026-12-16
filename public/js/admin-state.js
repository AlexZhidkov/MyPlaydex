/**
 * Pure State & Filtering Helpers for /admin Curation Workspace.
 * Pure Vanilla JS ES2022 module (zero-build, zero side effects).
 */

import {
  ENTITY_TYPES,
  ENTITY_LABELS,
  formatReviewReason,
  isWithinLast24Hours
} from './admin-data.js';
import {
  buildVenueSnapshot,
  buildOrganizerSnapshot
} from './admin-edit.js';

export const VIEWS = Object.freeze({
  UNREVIEWED: 'unreviewed',
  NEW_24H: 'new_24h'
});

const VALID_ENTITY_FILTERS = new Set(['all', ...ENTITY_TYPES]);

/**
 * Creates the initial workspace state defaulting to Unreviewed Listings.
 *
 * @returns {object}
 */
export function createAdminWorkspaceState() {
  return {
    activeView: VIEWS.UNREVIEWED,
    entityFilter: 'all',
    reasonFilter: 'all',
    unreviewed: [],
    newLast24h: [],
    canonicalVenues: [],
    canonicalOrganizers: [],
    canonicalEntitiesLoaded: false,
    canonicalEntitiesLoading: false,
    canonicalEntitiesError: null,
    loading: false,
    error: null,
    actionError: null,
    approvingKeys: new Set(),
    deletingKeys: new Set(),
    savingKeys: new Set(),
    deleteDialog: null,
    editDrawer: null,
    duplicateReview: null,
    lastLoadedAtMs: null
  };
}

/**
 * Switches between Unreviewed Listings and New (Last 24h) views.
 *
 * @param {object} state
 * @param {'unreviewed' | 'new_24h'} view
 * @returns {object}
 */
export function setActiveView(state, view) {
  const nextView = view === VIEWS.NEW_24H ? VIEWS.NEW_24H : VIEWS.UNREVIEWED;
  return {
    ...state,
    activeView: nextView,
    actionError: null
  };
}

/**
 * Sets the active entity-type filter and resets reasonFilter if the new
 * entity slice has zero matches for the previously selected reason.
 *
 * @param {object} state
 * @param {'all' | 'activities' | 'organizers' | 'venues'} entityFilter
 * @returns {object}
 */
export function setEntityFilter(state, entityFilter) {
  const nextEntity = VALID_ENTITY_FILTERS.has(entityFilter) ? entityFilter : 'all';
  let nextReason = state.reasonFilter;

  if (nextReason !== 'all') {
    const options = getReviewReasonOptions(state.unreviewed, nextEntity);
    const hasMatch = options.some((opt) => opt.value === nextReason);
    if (!hasMatch) {
      nextReason = 'all';
    }
  }

  return {
    ...state,
    entityFilter: nextEntity,
    reasonFilter: nextReason,
    actionError: null
  };
}

/**
 * Sets the active review_reason filter.
 *
 * @param {object} state
 * @param {string} reasonFilter
 * @returns {object}
 */
export function setReasonFilter(state, reasonFilter) {
  return {
    ...state,
    reasonFilter: typeof reasonFilter === 'string' && reasonFilter ? reasonFilter : 'all',
    actionError: null
  };
}

/**
 * Computes live counts across all entity types for a listing array.
 *
 * @param {Array<object>} listings
 * @returns {{ all: number, activities: number, organizers: number, venues: number }}
 */
export function getEntityCounts(listings = []) {
  const counts = {
    all: 0,
    activities: 0,
    organizers: 0,
    venues: 0
  };
  for (const item of listings) {
    if (item && typeof item.entityType === 'string' && item.entityType in counts) {
      counts[item.entityType] += 1;
      counts.all += 1;
    }
  }
  return counts;
}

/**
 * Returns sorted review_reason filter options with counts for the active entity slice.
 *
 * @param {Array<object>} unreviewedListings
 * @param {'all' | 'activities' | 'organizers' | 'venues'} [entityFilter='all']
 * @returns {Array<{ value: string, label: string, count: number }>}
 */
export function getReviewReasonOptions(unreviewedListings = [], entityFilter = 'all') {
  const countsByReason = new Map();

  for (const item of unreviewedListings) {
    if (entityFilter !== 'all' && item.entityType !== entityFilter) continue;
    const key = item.reviewReason || 'unspecified';
    countsByReason.set(key, (countsByReason.get(key) || 0) + 1);
  }

  return [...countsByReason.entries()]
    .map(([value, count]) => ({
      value,
      label: formatReviewReason(value === 'unspecified' ? null : value),
      count
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function compareListingsNewestFirst(a, b, preferUpdated = true) {
  const aTime = preferUpdated ? (a.updatedAtMs ?? a.createdAtMs ?? 0) : (a.createdAtMs ?? 0);
  const bTime = preferUpdated ? (b.updatedAtMs ?? b.createdAtMs ?? 0) : (b.createdAtMs ?? 0);
  if (bTime !== aTime) return bTime - aTime;
  return String(a.name || '').localeCompare(String(b.name || ''));
}

/**
 * Filters and sorts Unreviewed Listings by entityFilter and reasonFilter.
 *
 * @param {object} state
 * @returns {Array<object>}
 */
export function getVisibleUnreviewedListings(state) {
  const { unreviewed = [], entityFilter = 'all', reasonFilter = 'all' } = state;
  return unreviewed
    .filter((item) => {
      if (entityFilter !== 'all' && item.entityType !== entityFilter) return false;
      if (reasonFilter !== 'all') {
        const itemReason = item.reviewReason || 'unspecified';
        if (itemReason !== reasonFilter) return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => compareListingsNewestFirst(a, b, true));
}

/**
 * Builds the strict 24h view model grouped by Activities, Organizers, and Venues.
 *
 * @param {object} state
 * @param {number} [nowMs=Date.now()]
 * @returns {{ counts: { all: number, activities: number, organizers: number, venues: number }, groups: Array<{ entityType: string, label: string, count: number, items: Array<object> }> }}
 */
export function getNewListingsLast24hViewModel(state, nowMs = Date.now()) {
  const fresh = (state.newLast24h || []).filter((item) =>
    isWithinLast24Hours(item.createdAtMs, nowMs)
  );
  const counts = getEntityCounts(fresh);
  const targetTypes = state.entityFilter !== 'all' ? [state.entityFilter] : ENTITY_TYPES;

  const groups = targetTypes.map((entityType) => {
    const items = fresh
      .filter((item) => item.entityType === entityType)
      .slice()
      .sort((a, b) => compareListingsNewestFirst(a, b, false));
    return {
      entityType,
      label: ENTITY_LABELS[entityType],
      count: items.length,
      items
    };
  });

  return { counts, groups };
}

function updateKeySet(keySet, key, shouldAdd) {
  const nextKeys = new Set(keySet);
  if (shouldAdd) {
    nextKeys.add(key);
  } else {
    nextKeys.delete(key);
  }
  return nextKeys;
}

function resolveRemainingReasonFilter(unreviewed, entityFilter, reasonFilter) {
  if (reasonFilter === 'all') return 'all';
  const remainingOptions = getReviewReasonOptions(unreviewed, entityFilter);
  return remainingOptions.some((opt) => opt.value === reasonFilter) ? reasonFilter : 'all';
}

/**
 * Marks a listing key as currently approving (or clears it).
 *
 * @param {object} state
 * @param {string} key
 * @param {boolean} isApproving
 * @returns {object}
 */
export function markApproving(state, key, isApproving) {
  return {
    ...state,
    approvingKeys: updateKeySet(state.approvingKeys, key, isApproving)
  };
}

/**
 * Marks a listing key as currently deleting (or clears it).
 *
 * @param {object} state
 * @param {string} key
 * @param {boolean} isDeleting
 * @returns {object}
 */
export function markDeleting(state, key, isDeleting) {
  return {
    ...state,
    deletingKeys: updateKeySet(state.deletingKeys, key, isDeleting)
  };
}

/**
 * Opens the delete confirmation / linked-Activity protection dialog.
 *
 * @param {object} state
 * @param {{ entityType: string, docId: string, entityId?: string, name?: string }} target
 * @param {'checking' | 'confirm' | 'blocked' | 'deleting' | 'error'} [status='confirm']
 * @returns {object}
 */
export function openDeleteDialog(state, { entityType, docId, entityId = docId, name = docId }, status = 'confirm') {
  return {
    ...state,
    actionError: null,
    deleteDialog: {
      status,
      entityType,
      docId,
      entityId,
      name,
      linkedActivities: [],
      error: null
    }
  };
}

/**
 * Updates fields on the active delete dialog if open.
 *
 * @param {object} state
 * @param {object} patch
 * @returns {object}
 */
export function setDeleteDialogState(state, patch) {
  if (!state.deleteDialog) return state;
  return {
    ...state,
    deleteDialog: {
      ...state.deleteDialog,
      ...patch
    }
  };
}

/**
 * Closes the delete dialog.
 *
 * @param {object} state
 * @returns {object}
 */
export function closeDeleteDialog(state) {
  if (!state.deleteDialog) return state;
  return {
    ...state,
    deleteDialog: null
  };
}

/**
 * Marks a listing key as currently saving (or clears it).
 *
 * @param {object} state
 * @param {string} key
 * @param {boolean} isSaving
 * @returns {object}
 */
export function markSaving(state, key, isSaving) {
  return {
    ...state,
    savingKeys: updateKeySet(state.savingKeys, key, isSaving)
  };
}

/**
 * Opens the edit drawer for a Listing.
 *
 * @param {object} state
 * @param {{ entityType: string, docId: string, originalDoc: object, draft: { readOnly: object, values: object } }} target
 * @returns {object}
 */
export function openEditDrawer(state, { entityType, docId, originalDoc, draft }) {
  return {
    ...state,
    actionError: null,
    editDrawer: {
      status: 'editing',
      revision: 0,
      entityType,
      docId,
      originalDoc: originalDoc || {},
      readOnly: draft?.readOnly || {},
      values: draft?.values || {},
      fieldErrors: {},
      error: null
    }
  };
}

/**
 * Updates canonical Venue/Organizer cache fields on workspace state.
 *
 * @param {object} state
 * @param {object} patch
 * @returns {object}
 */
export function setCanonicalEntitiesState(state, patch) {
  return {
    ...state,
    ...patch
  };
}

/**
 * Applies a canonical Venue or Organizer selection onto the open Activity edit drawer,
 * clearing specified field errors and bumping `revision`.
 *
 * @param {object} state
 * @param {{ values: object, readOnly?: object, clearErrorFields?: string[] }} patch
 * @returns {object}
 */
export function applyCanonicalSelectionToDrawer(state, { values, readOnly, clearErrorFields = [] }) {
  const drawer = state.editDrawer;
  if (!drawer) return state;

  const nextFieldErrors = { ...drawer.fieldErrors };
  for (const field of clearErrorFields) {
    delete nextFieldErrors[field];
  }

  return setEditDrawerState(state, {
    revision: (drawer.revision || 0) + 1,
    values,
    ...(readOnly ? { readOnly: { ...drawer.readOnly, ...readOnly } } : {}),
    fieldErrors: nextFieldErrors,
    error: null
  });
}

/**
 * Updates fields on the active edit drawer if open.
 *
 * @param {object} state
 * @param {object} patch
 * @returns {object}
 */
export function setEditDrawerState(state, patch) {
  if (!state.editDrawer) return state;
  return {
    ...state,
    editDrawer: {
      ...state.editDrawer,
      ...patch
    }
  };
}

/**
 * Closes the edit drawer.
 *
 * @param {object} state
 * @returns {object}
 */
export function closeEditDrawer(state) {
  if (!state.editDrawer) return state;
  return {
    ...state,
    editDrawer: null
  };
}

/**
 * Opens the side-by-side duplicate review dialog for a possible_duplicate Activity.
 *
 * @param {object} state
 * @param {object} flaggedListing
 * @returns {object}
 */
export function openDuplicateReview(state, flaggedListing) {
  return {
    ...state,
    actionError: null,
    duplicateReview: {
      status: 'loading',
      flagged: flaggedListing,
      candidateId: flaggedListing?.duplicateCandidateId || null,
      candidate: null,
      confirmDeleteTarget: null,
      error: null
    }
  };
}

/**
 * Updates fields on the active duplicate review dialog if open.
 *
 * @param {object} state
 * @param {object} patch
 * @returns {object}
 */
export function setDuplicateReviewState(state, patch) {
  if (!state.duplicateReview) return state;
  return {
    ...state,
    duplicateReview: {
      ...state.duplicateReview,
      ...patch
    }
  };
}

/**
 * Closes the duplicate review dialog.
 *
 * @param {object} state
 * @returns {object}
 */
export function closeDuplicateReview(state) {
  if (!state.duplicateReview) return state;
  return {
    ...state,
    duplicateReview: null
  };
}

/**
 * Returns true if deleting targetRole ('flagged' | 'candidate') should clear
 * the possible_duplicate flag on the surviving Activity.
 *
 * @param {'flagged' | 'candidate'} targetRole
 * @param {object | null | undefined} targetListing
 * @param {object | null | undefined} survivor
 * @returns {boolean}
 */
export function shouldClearSurvivorDuplicateFlag(targetRole, targetListing, survivor) {
  if (!survivor || survivor.reviewReason !== 'possible_duplicate') return false;
  if (targetRole === 'candidate') return true;
  if (!targetListing) return false;
  return (
    survivor.duplicateCandidateId === targetListing.id ||
    survivor.duplicateCandidateId === targetListing.docId
  );
}

function cascadeEntitySnapshotToActivities(listings, entityType, updatedListing) {
  if (!Array.isArray(listings) || listings.length === 0) return listings;
  if (entityType !== 'venues' && entityType !== 'organizers') return listings;

  const isVenue = entityType === 'venues';
  const snapshot = isVenue
    ? buildVenueSnapshot(updatedListing)
    : buildOrganizerSnapshot(updatedListing);
  if (!snapshot.id) return listings;

  return listings.map((item) => {
    if (item?.entityType !== 'activities') return item;
    const raw = item.raw || {};
    const linkedId = isVenue ? raw.venue?.id : raw.organizer?.id;
    if (linkedId !== snapshot.id) return item;

    return {
      ...item,
      ...(isVenue ? { venueName: snapshot.name } : { organizerName: snapshot.name }),
      updatedAtMs: updatedListing.updatedAtMs ?? item.updatedAtMs,
      raw: {
        ...raw,
        ...(isVenue ? { venue: snapshot } : { organizer: snapshot })
      }
    };
  });
}

function upsertCanonicalEntity(list, updatedListing, docId) {
  const key = updatedListing.key || `${updatedListing.entityType}:${docId}`;
  const filtered = (list || []).filter((item) => item.key !== key && item.docId !== docId);
  return [...filtered, updatedListing].sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || '')) ||
    String(a.id || '').localeCompare(String(b.id || ''))
  );
}

/**
 * Applies a successful Listing save & auto-approve mutation to local state:
 * removes the row from Unreviewed, updates matching row in New (Last 24h),
 * cascades Venue/Organizer snapshot changes to linked Activities in memory,
 * and closes the drawer.
 *
 * @param {object} state
 * @param {'activities' | 'organizers' | 'venues'} entityType
 * @param {string} docId
 * @param {object} updatedListing
 * @returns {object}
 */
export function applyListingSaved(state, entityType, docId, updatedListing) {
  const key = `${entityType}:${docId}`;
  const filteredUnreviewed = (state.unreviewed || []).filter((item) => item.key !== key);
  const nextUnreviewed = cascadeEntitySnapshotToActivities(filteredUnreviewed, entityType, updatedListing);
  const nextReasonFilter = resolveRemainingReasonFilter(
    nextUnreviewed,
    state.entityFilter,
    state.reasonFilter
  );

  const mappedNewLast24h = (state.newLast24h || []).map((item) =>
    item.key === key ? { ...item, ...updatedListing } : item
  );
  const nextNewLast24h = cascadeEntitySnapshotToActivities(mappedNewLast24h, entityType, updatedListing);

  const nextCanonicalVenues = entityType === 'venues' && state.canonicalEntitiesLoaded
    ? upsertCanonicalEntity(state.canonicalVenues, updatedListing, docId)
    : state.canonicalVenues;
  const nextCanonicalOrganizers = entityType === 'organizers' && state.canonicalEntitiesLoaded
    ? upsertCanonicalEntity(state.canonicalOrganizers, updatedListing, docId)
    : state.canonicalOrganizers;

  return {
    ...state,
    unreviewed: nextUnreviewed,
    newLast24h: nextNewLast24h,
    canonicalVenues: nextCanonicalVenues,
    canonicalOrganizers: nextCanonicalOrganizers,
    reasonFilter: nextReasonFilter,
    savingKeys: updateKeySet(state.savingKeys, key, false),
    editDrawer: null,
    actionError: null
  };
}

/**
 * Applies a successful 1-click Approve mutation to local state:
 * removes the row from Unreviewed and marks it reviewed in New (Last 24h).
 *
 * @param {object} state
 * @param {'activities' | 'organizers' | 'venues'} entityType
 * @param {string} docId
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function applyListingApproved(state, entityType, docId, nowMs = Date.now()) {
  const key = `${entityType}:${docId}`;
  const nextKeys = updateKeySet(state.approvingKeys, key, false);

  const nextUnreviewed = (state.unreviewed || []).filter((item) => item.key !== key);
  const nextReasonFilter = resolveRemainingReasonFilter(
    nextUnreviewed,
    state.entityFilter,
    state.reasonFilter
  );

  const markApprovedInList = (list) =>
    (list || []).map((item) => {
      if (item.key !== key && item.docId !== docId) return item;
      const nextRaw = item.raw ? { ...item.raw } : item.raw;
      if (nextRaw && typeof nextRaw === 'object') {
        delete nextRaw.duplicate_candidate_id;
        delete nextRaw.duplicate_review;
      }
      return {
        ...item,
        needsReview: false,
        reviewReason: null,
        duplicateCandidateId: null,
        duplicateReview: null,
        ...(nextRaw !== undefined ? { raw: nextRaw } : {}),
        updatedAtMs: nowMs
      };
    });

  const nextNewLast24h = markApprovedInList(state.newLast24h);
  const nextCanonicalVenues = entityType === 'venues'
    ? markApprovedInList(state.canonicalVenues)
    : state.canonicalVenues;
  const nextCanonicalOrganizers = entityType === 'organizers'
    ? markApprovedInList(state.canonicalOrganizers)
    : state.canonicalOrganizers;

  return {
    ...state,
    unreviewed: nextUnreviewed,
    newLast24h: nextNewLast24h,
    canonicalVenues: nextCanonicalVenues,
    canonicalOrganizers: nextCanonicalOrganizers,
    reasonFilter: nextReasonFilter,
    approvingKeys: nextKeys,
    actionError: null
  };
}

/**
 * Applies a duplicate flag dismissal to local state: approves the flagged Activity,
 * updates symmetric `not_duplicate_of` lists on both Activities if present, and
 * clears any reciprocal `possible_duplicate` flag on the candidate Activity.
 *
 * @param {object} state
 * @param {string} flaggedDocId
 * @param {string | null} candidateDocId
 * @param {{ flaggedNotDuplicateOf?: string[], candidateNotDuplicateOf?: string[] }} [result]
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function applyDuplicateDismissed(
  state,
  flaggedDocId,
  candidateDocId = null,
  { flaggedNotDuplicateOf = [], candidateNotDuplicateOf = [] } = {},
  nowMs = Date.now()
) {
  const flaggedId = state.duplicateReview?.flagged?.id || flaggedDocId;
  let nextState = applyListingApproved(state, 'activities', flaggedDocId, nowMs);

  const patchNotDuplicateOf = (list, targetDocId, notDupList, clearDupCandidateId) => {
    if (!targetDocId) return list;
    const key = `activities:${targetDocId}`;
    return (list || []).map((item) => {
      if (item.key !== key && item.docId !== targetDocId) return item;
      const nextRaw = { ...(item.raw || {}) };
      if (Array.isArray(notDupList) && notDupList.length > 0) {
        nextRaw.not_duplicate_of = notDupList;
      }
      if (clearDupCandidateId) {
        delete nextRaw.duplicate_candidate_id;
        delete nextRaw.duplicate_review;
      }
      return {
        ...item,
        ...(clearDupCandidateId ? { duplicateCandidateId: null, duplicateReview: null } : {}),
        updatedAtMs: nowMs,
        raw: nextRaw
      };
    });
  };

  let clearedCandidateFlag = false;
  if (candidateDocId) {
    const candidateInUnreviewed = (nextState.unreviewed || []).find(
      (item) =>
        item.docId === candidateDocId &&
        item.reviewReason === 'possible_duplicate' &&
        (item.duplicateCandidateId === flaggedDocId || item.duplicateCandidateId === flaggedId)
    );
    if (candidateInUnreviewed) {
      nextState = applyListingApproved(nextState, 'activities', candidateDocId, nowMs);
      clearedCandidateFlag = true;
    }
  }

  nextState = {
    ...nextState,
    unreviewed: candidateDocId
      ? patchNotDuplicateOf(nextState.unreviewed, candidateDocId, candidateNotDuplicateOf, clearedCandidateFlag)
      : nextState.unreviewed,
    newLast24h: (() => {
      const withFlagged = patchNotDuplicateOf(nextState.newLast24h, flaggedDocId, flaggedNotDuplicateOf, true);
      return candidateDocId
        ? patchNotDuplicateOf(withFlagged, candidateDocId, candidateNotDuplicateOf, clearedCandidateFlag)
        : withFlagged;
    })()
  };

  return nextState;
}

/**
 * Applies cleared `possible_duplicate` flags (with remaining-reason fallback) to
 * `unreviewed` and `newLast24h` in local state.
 *
 * @param {object} state
 * @param {Array<object>} [clearedListings=[]]
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function applyPossibleDuplicateFlagsCleared(state, clearedListings = [], nowMs = Date.now()) {
  const validCleared = Array.isArray(clearedListings)
    ? clearedListings.filter((item) => item?.docId || item?.key)
    : [];
  if (validCleared.length === 0) return state;

  const clearedByKey = new Map();
  for (const item of validCleared) {
    const key = item.key || `activities:${item.docId}`;
    clearedByKey.set(key, {
      ...item,
      key,
      updatedAtMs: nowMs
    });
  }

  const nextUnreviewed = [];
  for (const item of state.unreviewed || []) {
    const updated = clearedByKey.get(item.key);
    if (!updated) {
      nextUnreviewed.push(item);
    } else if (updated.needsReview) {
      nextUnreviewed.push(updated);
    }
  }

  const nextNewLast24h = (state.newLast24h || []).map((item) => {
    const updated = clearedByKey.get(item.key);
    return updated || item;
  });

  const nextReasonFilter = resolveRemainingReasonFilter(
    nextUnreviewed,
    state.entityFilter,
    state.reasonFilter
  );

  return {
    ...state,
    unreviewed: nextUnreviewed,
    newLast24h: nextNewLast24h,
    reasonFilter: nextReasonFilter
  };
}

/**
 * Applies a successful Listing deletion to local state:
 * removes the row from both Unreviewed and New (Last 24h), applies any
 * cascade-cleared `possible_duplicate` updates, and closes the dialog.
 *
 * @param {object} state
 * @param {'activities' | 'organizers' | 'venues'} entityType
 * @param {string} docId
 * @param {Array<object>} [clearedDuplicates=[]]
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function applyListingDeleted(
  state,
  entityType,
  docId,
  clearedDuplicates = [],
  nowMs = Date.now()
) {
  const key = `${entityType}:${docId}`;
  const nextUnreviewed = (state.unreviewed || []).filter((item) => item.key !== key);
  const nextNewLast24h = (state.newLast24h || []).filter((item) => item.key !== key);
  const nextReasonFilter = resolveRemainingReasonFilter(
    nextUnreviewed,
    state.entityFilter,
    state.reasonFilter
  );

  const nextCanonicalVenues = entityType === 'venues'
    ? (state.canonicalVenues || []).filter((item) => item.key !== key && item.docId !== docId)
    : state.canonicalVenues;
  const nextCanonicalOrganizers = entityType === 'organizers'
    ? (state.canonicalOrganizers || []).filter((item) => item.key !== key && item.docId !== docId)
    : state.canonicalOrganizers;

  const shouldCloseEditDrawer =
    state.editDrawer &&
    state.editDrawer.entityType === entityType &&
    state.editDrawer.docId === docId;

  const baseState = {
    ...state,
    unreviewed: nextUnreviewed,
    newLast24h: nextNewLast24h,
    canonicalVenues: nextCanonicalVenues,
    canonicalOrganizers: nextCanonicalOrganizers,
    reasonFilter: nextReasonFilter,
    approvingKeys: updateKeySet(state.approvingKeys, key, false),
    deletingKeys: updateKeySet(state.deletingKeys, key, false),
    deleteDialog: null,
    editDrawer: shouldCloseEditDrawer ? null : state.editDrawer,
    actionError: null
  };

  return applyPossibleDuplicateFlagsCleared(baseState, clearedDuplicates, nowMs);
}
