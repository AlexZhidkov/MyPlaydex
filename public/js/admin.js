/**
 * Protected /admin Workspace Controller for MyPlaydex.
 * Pure Vanilla JS ES2022 module (zero-build, CDN modular ESM).
 */

import { isBrowserEnvironment } from './analytics.js';
import {
  ADMIN_ROUTE,
  resolveCurrentUser,
  loadFirebaseAuthClient,
  buildLoginRedirectUrl,
  stripEditQueryParam,
  defaultNavigate,
  onDomReady
} from './auth-client.js';
import { setAdminHint, clearAdminHint } from './admin-hint.js';
import {
  ENTITY_TYPES,
  loadFirebaseFirestoreClient,
  createAdminFirestoreRepository,
  requiresLinkedActivityCheck,
  normalizeListingDoc
} from './admin-data.js';
import {
  createAdminWorkspaceState,
  setActiveView,
  setEntityFilter,
  setReasonFilter,
  markApproving,
  markDeleting,
  markSaving,
  openDeleteDialog,
  setDeleteDialogState,
  closeDeleteDialog,
  openEditDrawer,
  setEditDrawerState,
  closeEditDrawer,
  setCanonicalEntitiesState,
  applyCanonicalSelectionToDrawer,
  openDuplicateReview,
  setDuplicateReviewState,
  closeDuplicateReview,
  shouldClearSurvivorDuplicateFlag,
  applyListingApproved,
  applyDuplicateDismissed,
  applyPossibleDuplicateFlagsCleared,
  applyListingDeleted,
  applyListingSaved
} from './admin-state.js';
import {
  createEditDraft,
  parseEditFormValues,
  buildVenueSnapshot,
  applyCanonicalVenueToDraftValues,
  applyCanonicalOrganizerToDraftValues
} from './admin-edit.js';
import { isValidHttpUrl } from '../shared/listing-domain.js';
import {
  renderWorkspaceHtml,
  renderDeleteDialogHtml,
  renderEditDrawerHtml,
  renderCanonicalPickerResultsHtml,
  renderDuplicateReviewDialogHtml
} from './admin-ui.js';

/**
 * Parses and validates an `/admin?edit=<collection>:<id>` deep-link query string.
 *
 * @param {string | URLSearchParams | null | undefined} search
 * @returns {{ requested: false } | { requested: true, valid: true, entityType: string, docId: string } | { requested: true, valid: false, error: string, entityType?: string, docId?: string }}
 */
export function parseAdminEditDeepLink(search) {
  const params = search instanceof URLSearchParams
    ? search
    : new URLSearchParams(typeof search === 'string' ? search : '');
  if (!params.has('edit')) {
    return { requested: false };
  }

  const raw = (params.get('edit') ?? '').trim();
  const colonIdx = raw.indexOf(':');
  if (colonIdx <= 0 || colonIdx === raw.length - 1) {
    return {
      requested: true,
      valid: false,
      error: 'Invalid edit link format. Expected ?edit=<collection>:<id>.'
    };
  }

  const entityType = raw.slice(0, colonIdx);
  const docId = raw.slice(colonIdx + 1).trim();

  if (!ENTITY_TYPES.includes(entityType)) {
    return {
      requested: true,
      valid: false,
      entityType,
      docId,
      error: `Unsupported collection "${entityType}". Expected activities, organizers, or venues.`
    };
  }

  if (!docId || docId.includes('/') || docId === '.' || docId === '..') {
    return {
      requested: true,
      valid: false,
      entityType,
      docId,
      error: 'Invalid listing ID in edit link.'
    };
  }

  return {
    requested: true,
    valid: true,
    entityType,
    docId
  };
}

/**
 * Executes the /admin session guard and wires the sign-out action.
 *
 * @param {object} deps
 * @returns {Promise<{ status: string, email?: string, handleSignOut?: () => Promise<void>, error?: unknown }>}
 */
export async function runAdminController(deps) {
  const {
    auth,
    browserLocalPersistence,
    setPersistence,
    signOut,
    onAuthStateChanged,
    currentPath,
    storage,
    navigate = defaultNavigate,
    setStatus = () => {},
    onAuthorized = () => {},
    onSignedOut = () => {}
  } = deps;

  const resolvedPath = currentPath !== undefined
    ? currentPath
    : (typeof window !== 'undefined' && window.location
      ? `${window.location.pathname || ADMIN_ROUTE}${window.location.search || ''}${window.location.hash || ''}`
      : ADMIN_ROUTE);

  try {
    await setPersistence(auth, browserLocalPersistence);
    const user = await resolveCurrentUser(auth, onAuthStateChanged);

    if (!user) {
      clearAdminHint(storage);
      setStatus('Redirecting to sign in...');
      navigate(buildLoginRedirectUrl(resolvedPath));
      return { status: 'redirected-to-login' };
    }

    const tokenResult = await user.getIdTokenResult();
    if (tokenResult?.claims?.admin !== true) {
      clearAdminHint(storage);
      await signOut(auth);
      setStatus('Access denied.');
      return { status: 'access-denied' };
    }

    const email = user.email ?? '';
    setAdminHint(true, storage);
    setStatus('');
    onAuthorized({ email });

    const handleSignOut = async () => {
      try {
        await signOut(auth);
        clearAdminHint(storage);
        onSignedOut();
        setStatus('Signed out.');
      } catch {
        setStatus('Unable to sign out right now. Please try again.');
      }
    };

    return { status: 'authorized', email, handleSignOut };
  } catch (error) {
    setStatus('Unable to verify admin session right now. Please try again.');
    return { status: 'error', error };
  }
}

function isEditDrawerFor(editDrawer, entityType, docId) {
  return Boolean(editDrawer && editDrawer.entityType === entityType && editDrawer.docId === docId);
}

function getEditDrawerListingSummary(editDrawer, entityType, docId) {
  if (!isEditDrawerFor(editDrawer, entityType, docId)) return null;
  return {
    entityType,
    docId,
    id: editDrawer.originalDoc?.id || docId,
    name:
      editDrawer.originalDoc?.name ||
      editDrawer.originalDoc?.title ||
      editDrawer.values?.name ||
      editDrawer.values?.title ||
      docId
  };
}

/**
 * Creates the stateful /admin curation controller coordinating Firestore loads,
 * view/filter transitions, and 1-click Approve mutations.
 *
 * @param {object} deps
 * @param {object} deps.repository
 * @param {(state: object) => void} [deps.onStateChange]
 * @param {() => number} [deps.now]
 */
export function createAdminWorkspaceController({
  repository,
  onStateChange = () => {},
  onClearDeepLink = () => {},
  now = () => Date.now()
}) {
  let state = createAdminWorkspaceState();
  let canonicalLoadPromise = null;

  function commit(nextState) {
    state = nextState;
    onStateChange(state);
    return state;
  }

  function openDrawerForListing(entityType, docId, listing) {
    const originalDoc = listing.raw || listing;
    const draft = createEditDraft(entityType, listing);
    const nextState = commit(
      openEditDrawer(state, {
        entityType,
        docId,
        originalDoc,
        draft
      })
    );
    if (entityType === 'activities') {
      void loadCanonicalEntities();
    }
    return nextState;
  }

  async function loadCanonicalEntities({ force = false } = {}) {
    if (typeof repository.fetchCanonicalEntities !== 'function') return state;
    if (!force && state.canonicalEntitiesLoaded) return state;
    if (canonicalLoadPromise) return canonicalLoadPromise;

    commit(
      setCanonicalEntitiesState(state, {
        canonicalEntitiesLoading: true,
        canonicalEntitiesError: null
      })
    );

    canonicalLoadPromise = (async () => {
      try {
        const [canonicalVenues, canonicalOrganizers] = await Promise.all([
          repository.fetchCanonicalEntities('venues'),
          repository.fetchCanonicalEntities('organizers')
        ]);
        return commit(
          setCanonicalEntitiesState(state, {
            canonicalVenues,
            canonicalOrganizers,
            canonicalEntitiesLoaded: true,
            canonicalEntitiesLoading: false,
            canonicalEntitiesError: null
          })
        );
      } catch {
        return commit(
          setCanonicalEntitiesState(state, {
            canonicalEntitiesLoading: false,
            canonicalEntitiesError: 'Unable to load canonical Venues and Organizers right now.'
          })
        );
      } finally {
        canonicalLoadPromise = null;
      }
    })();

    return canonicalLoadPromise;
  }

  return {
    getState() {
      return state;
    },

    loadCanonicalEntities,

    async loadAll() {
      commit({
        ...state,
        loading: true,
        error: null,
        actionError: null,
        canonicalEntitiesLoaded: false,
        canonicalEntitiesError: null
      });
      try {
        const nowMs = now();
        let [unreviewed, newLast24h] = await Promise.all([
          repository.fetchUnreviewedListings(),
          repository.fetchNewListingsLast24h(nowMs)
        ]);
        let reconciledState = {
          ...state,
          unreviewed,
          newLast24h,
          loading: false,
          error: null,
          lastLoadedAtMs: nowMs
        };
        if (typeof repository.reconcileStaleDuplicateFlags === 'function') {
          try {
            const reconciled = await repository.reconcileStaleDuplicateFlags(unreviewed);
            if (Array.isArray(reconciled?.clearedListings) && reconciled.clearedListings.length > 0) {
              reconciledState = applyPossibleDuplicateFlagsCleared(
                reconciledState,
                reconciled.clearedListings,
                nowMs
              );
            }
          } catch {
            // Best-effort stale duplicate cleanup; never block /admin workspace load
          }
        }
        return commit(reconciledState);
      } catch {
        return commit({
          ...state,
          loading: false,
          error: 'Unable to load listings right now. Please try refreshing.'
        });
      }
    },

    selectView(view) {
      return commit(setActiveView(state, view));
    },

    selectEntityFilter(entityFilter) {
      return commit(setEntityFilter(state, entityFilter));
    },

    selectReasonFilter(reasonFilter) {
      return commit(setReasonFilter(state, reasonFilter));
    },

    async approve(entityType, docId) {
      const key = `${entityType}:${docId}`;
      if (state.approvingKeys.has(key) || state.deletingKeys.has(key)) return state;

      commit({ ...markApproving(state, key, true), actionError: null });
      try {
        await repository.approveListing(entityType, docId);
        return commit(applyListingApproved(state, entityType, docId, now()));
      } catch {
        return commit({
          ...markApproving(state, key, false),
          actionError: 'Unable to approve this listing right now. Please try again.'
        });
      }
    },

    async requestDelete(entityType, docId) {
      if (isEditDrawerFor(state.editDrawer, entityType, docId) && state.editDrawer.status === 'saving') {
        return state;
      }
      const key = `${entityType}:${docId}`;
      const listing =
        state.unreviewed.find((item) => item.key === key) ||
        state.newLast24h.find((item) => item.key === key) ||
        getEditDrawerListingSummary(state.editDrawer, entityType, docId) ||
        { entityType, docId, id: docId, name: docId };

      const target = {
        entityType,
        docId,
        entityId: listing.id || docId,
        name: listing.name || docId
      };

      if (!requiresLinkedActivityCheck(entityType)) {
        return commit(openDeleteDialog(state, target, 'confirm'));
      }

      const isActiveDialogForTarget = () =>
        state.deleteDialog &&
        state.deleteDialog.entityType === entityType &&
        state.deleteDialog.docId === docId;

      commit(openDeleteDialog(state, target, 'checking'));
      try {
        const linkedActivities = await repository.findLinkedActivities(entityType, target.entityId);
        if (!isActiveDialogForTarget()) return state;
        if (linkedActivities.length > 0) {
          return commit(
            setDeleteDialogState(state, {
              status: 'blocked',
              linkedActivities,
              error: null
            })
          );
        }
        return commit(
          setDeleteDialogState(state, {
            status: 'confirm',
            linkedActivities: [],
            error: null
          })
        );
      } catch {
        if (!isActiveDialogForTarget()) return state;
        return commit(
          setDeleteDialogState(state, {
            status: 'error',
            error: 'Unable to check linked Activities right now. Please try again.'
          })
        );
      }
    },

    cancelDelete() {
      return commit(closeDeleteDialog(state));
    },

    async confirmDelete() {
      const dialog = state.deleteDialog;
      if (!dialog || dialog.status !== 'confirm') return state;

      const key = `${dialog.entityType}:${dialog.docId}`;
      commit(
        setDeleteDialogState(markDeleting(state, key, true), {
          status: 'deleting',
          error: null
        })
      );

      try {
        const result = await repository.deleteListing(dialog.entityType, dialog.docId, {
          entityId: dialog.entityId
        });
        if (result?.blocked) {
          return commit(
            setDeleteDialogState(markDeleting(state, key, false), {
              status: 'blocked',
              linkedActivities: result.linkedActivities || [],
              error: null
            })
          );
        }
        const hadDrawerForDeleted = isEditDrawerFor(state.editDrawer, dialog.entityType, dialog.docId);
        const nextState = commit(
          applyListingDeleted(
            state,
            dialog.entityType,
            dialog.docId,
            result?.clearedDuplicates,
            now()
          )
        );
        if (hadDrawerForDeleted) {
          onClearDeepLink();
        }
        return nextState;
      } catch {
        return commit(
          setDeleteDialogState(markDeleting(state, key, false), {
            status: 'confirm',
            error: 'Unable to delete this listing right now. Please try again.'
          })
        );
      }
    },

    openEdit(entityType, docId) {
      const key = `${entityType}:${docId}`;
      const listing =
        state.unreviewed.find((item) => item.key === key) ||
        state.newLast24h.find((item) => item.key === key);
      if (!listing) return state;

      return openDrawerForListing(entityType, docId, listing);
    },

    async openEditByDeepLink(search) {
      const parsed = parseAdminEditDeepLink(search);
      if (!parsed.requested) return state;

      if (!parsed.valid) {
        return commit({
          ...state,
          actionError: parsed.error
        });
      }

      try {
        const listing = await repository.fetchListingById(parsed.entityType, parsed.docId);
        if (!listing) {
          return commit({
            ...state,
            actionError: `Listing "${parsed.entityType}:${parsed.docId}" was not found or has been deleted.`
          });
        }

        return openDrawerForListing(parsed.entityType, parsed.docId, listing);
      } catch {
        return commit({
          ...state,
          actionError: 'Unable to load the requested listing right now. Please try again.'
        });
      }
    },

    selectCanonicalVenue(venueId, currentFormValues) {
      const drawer = state.editDrawer;
      if (!drawer || drawer.entityType !== 'activities') return state;
      const venue = (state.canonicalVenues || []).find(
        (item) => item.id === venueId || item.docId === venueId
      );
      if (!venue) return state;

      const baseValues = currentFormValues && typeof currentFormValues === 'object'
        ? currentFormValues
        : drawer.values;
      const snapshot = buildVenueSnapshot(venue);
      return commit(
        applyCanonicalSelectionToDrawer(state, {
          values: applyCanonicalVenueToDraftValues(baseValues, venue),
          readOnly: { geohash: snapshot.geohash },
          clearErrorFields: ['venue_id', 'venue_name', 'lat', 'lng']
        })
      );
    },

    selectCanonicalOrganizer(organizerId, currentFormValues) {
      const drawer = state.editDrawer;
      if (!drawer || drawer.entityType !== 'activities') return state;
      const organizer = (state.canonicalOrganizers || []).find(
        (item) => item.id === organizerId || item.docId === organizerId
      );
      if (!organizer) return state;

      const baseValues = currentFormValues && typeof currentFormValues === 'object'
        ? currentFormValues
        : drawer.values;
      return commit(
        applyCanonicalSelectionToDrawer(state, {
          values: applyCanonicalOrganizerToDraftValues(baseValues, organizer),
          clearErrorFields: ['organizer_id', 'organizer_name']
        })
      );
    },

    closeEdit() {
      const hadDrawer = Boolean(state.editDrawer);
      const nextState = commit(closeEditDrawer(state));
      if (hadDrawer) {
        onClearDeepLink();
      }
      return nextState;
    },

    async saveEdit(formValues) {
      const drawer = state.editDrawer;
      if (!drawer || drawer.status === 'saving') return state;

      const parsed = parseEditFormValues(drawer.entityType, formValues);
      if (Object.keys(parsed.errors).length > 0) {
        return commit(
          setEditDrawerState(state, {
            status: 'editing',
            values: formValues,
            fieldErrors: parsed.errors,
            error: 'Please fix the highlighted fields.'
          })
        );
      }

      const key = `${drawer.entityType}:${drawer.docId}`;
      commit(
        setEditDrawerState(markSaving(state, key, true), {
          status: 'saving',
          values: formValues,
          fieldErrors: {},
          error: null
        })
      );

      try {
        const result = await repository.saveListing(
          drawer.entityType,
          drawer.docId,
          drawer.originalDoc,
          parsed.values
        );
        const updatedListing = normalizeListingDoc(
          drawer.entityType,
          drawer.docId,
          result.nextRawDoc
        );
        const nextState = commit(
          applyListingSaved(state, drawer.entityType, drawer.docId, updatedListing)
        );
        onClearDeepLink();
        return nextState;
      } catch {
        return commit(
          setEditDrawerState(markSaving(state, key, false), {
            status: 'editing',
            values: formValues,
            fieldErrors: {},
            error: 'Unable to save this listing right now. Please try again.'
          })
        );
      }
    },

    async openDuplicateReview(docId) {
      const key = `activities:${docId}`;
      const flagged =
        state.unreviewed.find((item) => item.key === key) ||
        state.newLast24h.find((item) => item.key === key);
      if (!flagged) return state;

      commit(openDuplicateReview(state, flagged));

      const isActiveForFlagged = () =>
        state.duplicateReview &&
        state.duplicateReview.flagged?.docId === docId;

      const handleMissingCandidate = async () => {
        if (typeof repository.clearStalePossibleDuplicates === 'function') {
          try {
            const cleared = await repository.clearStalePossibleDuplicates([flagged]);
            if (!isActiveForFlagged()) return state;
            return commit(
              closeDuplicateReview(
                applyPossibleDuplicateFlagsCleared(state, cleared, now())
              )
            );
          } catch {
            if (!isActiveForFlagged()) return state;
            return commit(
              setDuplicateReviewState(state, {
                status: 'error',
                error: 'Unable to clear stale duplicate flag right now. Please try again.'
              })
            );
          }
        }
        return commit(
          setDuplicateReviewState(state, {
            status: 'missing_candidate',
            candidate: null,
            error: null
          })
        );
      };

      const candidateId = flagged.duplicateCandidateId;
      if (!candidateId) {
        return handleMissingCandidate();
      }

      try {
        const candidate = await repository.fetchListingById('activities', candidateId);
        if (!isActiveForFlagged()) return state;
        if (!candidate) {
          return handleMissingCandidate();
        }
        return commit(
          setDuplicateReviewState(state, {
            status: 'ready',
            candidate,
            error: null
          })
        );
      } catch {
        if (!isActiveForFlagged()) return state;
        return commit(
          setDuplicateReviewState(state, {
            status: 'error',
            error: 'Unable to load candidate Activity right now. Please try again.'
          })
        );
      }
    },

    closeDuplicateReview() {
      return commit(closeDuplicateReview(state));
    },

    async dismissDuplicateFlag() {
      const review = state.duplicateReview;
      if (!review || !review.flagged || review.status === 'dismissing' || review.status === 'deleting') {
        return state;
      }

      const fallbackStatus = review.candidate ? 'ready' : 'missing_candidate';
      commit(setDuplicateReviewState(state, { status: 'dismissing', error: null }));

      try {
        if (typeof repository.dismissDuplicate === 'function') {
          const result = await repository.dismissDuplicate(review.flagged, review.candidate);
          return commit(
            closeDuplicateReview(
              applyDuplicateDismissed(
                state,
                review.flagged.docId,
                review.candidate?.docId || null,
                result,
                now()
              )
            )
          );
        }
        await repository.approveListing('activities', review.flagged.docId);
        return commit(
          closeDuplicateReview(
            applyListingApproved(state, 'activities', review.flagged.docId, now())
          )
        );
      } catch {
        return commit(
          setDuplicateReviewState(state, {
            status: fallbackStatus,
            error: 'Unable to dismiss duplicate flag right now. Please try again.'
          })
        );
      }
    },

    promptDuplicateDelete(target) {
      const review = state.duplicateReview;
      if (!review || review.status === 'dismissing' || review.status === 'deleting') {
        return state;
      }
      if (target === 'candidate' && !review.candidate) return state;
      return commit(
        setDuplicateReviewState(state, {
          status: 'confirm_delete',
          confirmDeleteTarget: target === 'candidate' ? 'candidate' : 'flagged',
          error: null
        })
      );
    },

    cancelDuplicateDelete() {
      const review = state.duplicateReview;
      if (!review || review.status !== 'confirm_delete') return state;
      return commit(
        setDuplicateReviewState(state, {
          status: review.candidate ? 'ready' : 'missing_candidate',
          confirmDeleteTarget: null,
          error: null
        })
      );
    },

    async confirmDuplicateDelete() {
      const review = state.duplicateReview;
      if (!review || review.status !== 'confirm_delete') return state;

      const targetRole = review.confirmDeleteTarget === 'candidate' ? 'candidate' : 'flagged';
      const targetListing = targetRole === 'candidate' ? review.candidate : review.flagged;
      const survivor = targetRole === 'candidate' ? review.flagged : review.candidate;
      if (!targetListing) return state;

      commit(
        setDuplicateReviewState(markDeleting(state, targetListing.key, true), {
          status: 'deleting',
          error: null
        })
      );

      let deleteResult;
      try {
        deleteResult = await repository.deleteListing('activities', targetListing.docId, {
          entityId: targetListing.id || targetListing.docId
        });
      } catch {
        return commit(
          setDuplicateReviewState(markDeleting(state, targetListing.key, false), {
            status: 'confirm_delete',
            error: 'Unable to delete this Activity right now. Please try again.'
          })
        );
      }

      let nextState = applyListingDeleted(
        state,
        'activities',
        targetListing.docId,
        deleteResult?.clearedDuplicates,
        now()
      );
      const cascadeHandled = Array.isArray(deleteResult?.clearedDuplicates);
      if (!cascadeHandled && shouldClearSurvivorDuplicateFlag(targetRole, targetListing, survivor)) {
        try {
          if (typeof repository.clearStalePossibleDuplicates === 'function') {
            const cleared = await repository.clearStalePossibleDuplicates([survivor]);
            nextState = applyPossibleDuplicateFlagsCleared(nextState, cleared, now());
          } else {
            await repository.approveListing('activities', survivor.docId);
            nextState = applyListingApproved(nextState, 'activities', survivor.docId, now());
          }
        } catch {
          return commit({
            ...closeDuplicateReview(nextState),
            actionError: 'Deleted duplicate Activity, but unable to clear the duplicate flag on the surviving Activity.'
          });
        }
      }

      return commit(closeDuplicateReview(nextState));
    }
  };
}

function readFormValues(formEl) {
  const values = {};
  for (const el of formEl.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') {
      values[el.name] = Boolean(el.checked);
    } else {
      values[el.name] = el.value;
    }
  }
  return values;
}

export function bindWorkspaceEvents({ curationEl, deleteDialogEl, editDialogEl, duplicateDialogEl, controller }) {
  curationEl.addEventListener('click', (event) => {
    const target = event.target?.closest?.('[data-action]');
    if (!target) return;

    const action = target.dataset.action;
    if (action === 'switch-view') {
      controller.selectView(target.dataset.view);
    } else if (action === 'filter-entity') {
      controller.selectEntityFilter(target.dataset.entityFilter);
    } else if (action === 'refresh') {
      controller.loadAll();
    } else if (action === 'approve') {
      controller.approve(target.dataset.entityType, target.dataset.docId);
    } else if (action === 'delete') {
      controller.requestDelete(target.dataset.entityType, target.dataset.docId);
    } else if (action === 'edit') {
      controller.openEdit(target.dataset.entityType, target.dataset.docId);
    } else if (action === 'review-duplicate') {
      controller.openDuplicateReview(target.dataset.docId);
    }
  });

  curationEl.addEventListener('change', (event) => {
    const target = event.target;
    if (target?.dataset?.action === 'filter-reason') {
      controller.selectReasonFilter(target.value);
    }
  });

  if (deleteDialogEl) {
    deleteDialogEl.addEventListener('click', (event) => {
      const target = event.target?.closest?.('[data-action]');
      if (!target) return;

      const action = target.dataset.action;
      if (action === 'cancel-delete') {
        controller.cancelDelete();
      } else if (action === 'confirm-delete') {
        controller.confirmDelete();
      }
    });

    deleteDialogEl.addEventListener('close', () => {
      deleteDialogEl.returnValue = '';
      if (controller.getState().deleteDialog) {
        controller.cancelDelete();
      }
    });
  }

  if (editDialogEl) {
    editDialogEl.addEventListener('click', (event) => {
      const target = event.target?.closest?.('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'close-edit') {
        controller.closeEdit();
      } else if (action === 'delete-from-edit') {
        const drawer = controller.getState().editDrawer;
        if (drawer && drawer.status !== 'saving') {
          controller.requestDelete(drawer.entityType, drawer.docId);
        }
      } else if (action === 'select-canonical-venue') {
        const formEl = editDialogEl.querySelector('#admin-edit-form');
        const currentValues = formEl ? readFormValues(formEl) : undefined;
        controller.selectCanonicalVenue(target.dataset.entityId, currentValues);
      } else if (action === 'select-canonical-organizer') {
        const formEl = editDialogEl.querySelector('#admin-edit-form');
        const currentValues = formEl ? readFormValues(formEl) : undefined;
        controller.selectCanonicalOrganizer(target.dataset.entityId, currentValues);
      }
    });

    editDialogEl.addEventListener('input', (event) => {
      const target = event.target;
      const role = target?.dataset?.role;
      if (role === 'source-url') {
        const verifiedEl = editDialogEl.querySelector('[data-role="verified-toggle"]');
        if (!verifiedEl) return;
        const validUrl = isValidHttpUrl(target.value);
        verifiedEl.disabled = !validUrl;
        if (!validUrl) {
          verifiedEl.checked = false;
        }
      } else if (role === 'picker-search') {
        updatePickerResultsDom(editDialogEl, target.dataset.pickerType, controller.getState(), target.value);
      }
    });

    editDialogEl.addEventListener('submit', (event) => {
      const formEl = event.target;
      if (formEl?.id !== 'admin-edit-form') return;
      event.preventDefault();
      controller.saveEdit(readFormValues(formEl));
    });

    editDialogEl.addEventListener('close', () => {
      editDialogEl.returnValue = '';
      if (controller.getState().editDrawer) {
        controller.closeEdit();
      }
    });
  }

  if (duplicateDialogEl) {
    duplicateDialogEl.addEventListener('click', (event) => {
      const target = event.target?.closest?.('[data-action]');
      if (!target) return;

      const action = target.dataset.action;
      if (action === 'close-duplicate') {
        controller.closeDuplicateReview();
      } else if (action === 'dismiss-duplicate') {
        controller.dismissDuplicateFlag();
      } else if (action === 'prompt-delete-duplicate') {
        controller.promptDuplicateDelete(target.dataset.target);
      } else if (action === 'cancel-delete-duplicate') {
        controller.cancelDuplicateDelete();
      } else if (action === 'confirm-delete-duplicate') {
        controller.confirmDuplicateDelete();
      }
    });

    duplicateDialogEl.addEventListener('close', () => {
      duplicateDialogEl.returnValue = '';
      if (controller.getState().duplicateReview) {
        controller.closeDuplicateReview();
      }
    });
  }
}

function resetDialogElement(dialogEl) {
  if (!dialogEl) return;
  if (dialogEl.open && typeof dialogEl.close === 'function') {
    dialogEl.close();
  }
  dialogEl.innerHTML = '';
}

function syncDialogElement(dialogEl, htmlContent) {
  if (!dialogEl) return;
  if (htmlContent) {
    dialogEl.innerHTML = htmlContent;
    if (!dialogEl.open && typeof dialogEl.showModal === 'function') {
      dialogEl.showModal();
    }
  } else {
    resetDialogElement(dialogEl);
  }
}

function updatePickerResultsDom(editDialogEl, pickerType, state, queryOverride) {
  if (!editDialogEl) return;
  const resultsEl = editDialogEl.querySelector(
    `[data-role="picker-results"][data-picker-type="${pickerType}"]`
  );
  if (!resultsEl) return;
  const searchInput = editDialogEl.querySelector(
    `[data-role="picker-search"][data-picker-type="${pickerType}"]`
  );
  const query = typeof queryOverride === 'string' ? queryOverride : (searchInput?.value || '');
  const entities = pickerType === 'venue' ? state.canonicalVenues : state.canonicalOrganizers;
  const selectedId = pickerType === 'venue'
    ? (editDialogEl.querySelector('input[name="venue_id"]')?.value || state.editDrawer?.values?.venue_id || '')
    : (editDialogEl.querySelector('input[name="organizer_id"]')?.value || state.editDrawer?.values?.organizer_id || '');
  resultsEl.innerHTML = renderCanonicalPickerResultsHtml(
    pickerType,
    entities,
    query,
    selectedId,
    {
      loading: state.canonicalEntitiesLoading,
      error: state.canonicalEntitiesError
    }
  );
}

function refreshActivityPickerResultsInPlace(editDialogEl, state) {
  updatePickerResultsDom(editDialogEl, 'venue', state);
  updatePickerResultsDom(editDialogEl, 'organizer', state);
}

/**
 * Initializes the /admin page in the browser.
 *
 * @param {object} [options={}]
 * @returns {Promise<{ status: string, email?: string, handleSignOut?: () => Promise<void>, error?: unknown }>}
 */
export async function initAdminPage(options = {}) {
  const doc = typeof document !== 'undefined' ? document : null;
  const statusEl = options.statusEl ?? doc?.getElementById('admin-status') ?? null;
  const workspaceEl = options.workspaceEl ?? doc?.getElementById('admin-workspace') ?? null;
  const emailEl = options.emailEl ?? doc?.getElementById('admin-email') ?? null;
  const signOutBtn = options.signOutBtn ?? doc?.getElementById('sign-out-btn') ?? null;
  const curationEl = options.curationEl ?? doc?.getElementById('admin-curation') ?? null;
  const deleteDialogEl = options.deleteDialogEl ?? doc?.getElementById('admin-delete-dialog') ?? null;
  const editDialogEl = options.editDialogEl ?? doc?.getElementById('admin-edit-dialog') ?? null;
  const duplicateDialogEl = options.duplicateDialogEl ?? doc?.getElementById('admin-duplicate-dialog') ?? null;

  const setStatus = options.setStatus ?? ((message) => {
    if (statusEl) {
      statusEl.textContent = message;
      statusEl.hidden = message.length === 0;
    }
  });
  const loadClient = options.loadClient ?? loadFirebaseAuthClient;
  const loadFirestore = options.loadFirestoreClient ?? loadFirebaseFirestoreClient;

  try {
    const { authSdk, auth } = await loadClient();

    const result = await runAdminController({
      auth,
      browserLocalPersistence: authSdk.browserLocalPersistence,
      setPersistence: authSdk.setPersistence,
      signOut: authSdk.signOut,
      onAuthStateChanged: authSdk.onAuthStateChanged,
      navigate: options.navigate,
      setStatus,
      onAuthorized: ({ email }) => {
        if (emailEl) emailEl.textContent = email;
        if (workspaceEl) workspaceEl.hidden = false;
      },
      onSignedOut: () => {
        if (workspaceEl) workspaceEl.hidden = true;
        if (emailEl) emailEl.textContent = '';
        if (curationEl) curationEl.innerHTML = '';
        resetDialogElement(deleteDialogEl);
        resetDialogElement(editDialogEl);
        resetDialogElement(duplicateDialogEl);
      }
    });

    if (result.status === 'authorized') {
      if (signOutBtn && typeof result.handleSignOut === 'function') {
        signOutBtn.addEventListener('click', async () => {
          signOutBtn.disabled = true;
          await result.handleSignOut();
          signOutBtn.disabled = false;
        });
      }

      if (curationEl) {
        const { firestoreSdk, db } = await loadFirestore();
        const repository = createAdminFirestoreRepository({ db, firestoreSdk });
        let lastRenderedDrawerKey = null;
        let lastRenderedDrawerRevision = null;
        let lastRenderedDrawerStatus = null;
        const controller = createAdminWorkspaceController({
          repository,
          onClearDeepLink: options.onClearDeepLink ?? (() => {
            if (typeof window !== 'undefined' && window.location && window.history?.replaceState) {
              const cleanUrl = stripEditQueryParam(window.location);
              if (cleanUrl) {
                window.history.replaceState(null, '', cleanUrl);
              }
            }
          }),
          onStateChange: (nextState) => {
            curationEl.innerHTML = renderWorkspaceHtml(nextState);
            syncDialogElement(
              deleteDialogEl,
              nextState.deleteDialog ? renderDeleteDialogHtml(nextState.deleteDialog) : ''
            );

            const drawer = nextState.editDrawer;
            if (!drawer) {
              lastRenderedDrawerKey = null;
              lastRenderedDrawerRevision = null;
              lastRenderedDrawerStatus = null;
              syncDialogElement(editDialogEl, '');
            } else {
              const drawerKey = `${drawer.entityType}:${drawer.docId}`;
              const drawerRevision = drawer.revision || 0;
              const sameMountedDrawer =
                editDialogEl?.open &&
                lastRenderedDrawerKey === drawerKey &&
                lastRenderedDrawerRevision === drawerRevision &&
                lastRenderedDrawerStatus === drawer.status;

              if (sameMountedDrawer && drawer.entityType === 'activities') {
                refreshActivityPickerResultsInPlace(editDialogEl, nextState);
              } else {
                lastRenderedDrawerKey = drawerKey;
                lastRenderedDrawerRevision = drawerRevision;
                lastRenderedDrawerStatus = drawer.status;
                syncDialogElement(
                  editDialogEl,
                  renderEditDrawerHtml(drawer, {
                    canonicalVenues: nextState.canonicalVenues,
                    canonicalOrganizers: nextState.canonicalOrganizers,
                    loading: nextState.canonicalEntitiesLoading,
                    error: nextState.canonicalEntitiesError
                  })
                );
              }
            }

            syncDialogElement(
              duplicateDialogEl,
              nextState.duplicateReview ? renderDuplicateReviewDialogHtml(nextState.duplicateReview) : ''
            );
          }
        });
        bindWorkspaceEvents({ curationEl, deleteDialogEl, editDialogEl, duplicateDialogEl, controller });
        await controller.loadAll();
        const search = options.search ?? (typeof window !== 'undefined' && window.location ? window.location.search : '');
        await controller.openEditByDeepLink(search);
      }
    }

    return result;
  } catch (error) {
    setStatus('Unable to verify admin session right now. Please try again.');
    return { status: 'error', error };
  }
}

if (isBrowserEnvironment()) {
  onDomReady(() => initAdminPage());
}
