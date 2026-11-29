/**
 * Lightweight localStorage Admin hint & deep-link URL builder.
 * Pure ES2022 module with zero Firebase SDK dependencies so public / can
 * check the hint without loading Firebase Auth or Firestore SDKs.
 */

export const ADMIN_HINT_STORAGE_KEY = 'myplaydex_admin_hint';
const ADMIN_HINT_ACTIVE_VALUE = '1';
const VALID_LISTING_COLLECTIONS = new Set(['activities', 'organizers', 'venues']);

function resolveDefaultStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Returns true when the localStorage Admin hint is active.
 *
 * @param {Storage | null} [storage]
 * @returns {boolean}
 */
export function isAdminHintActive(storage = resolveDefaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return false;
  try {
    return storage.getItem(ADMIN_HINT_STORAGE_KEY) === ADMIN_HINT_ACTIVE_VALUE;
  } catch {
    return false;
  }
}

/**
 * Sets or clears the lightweight localStorage Admin hint.
 *
 * @param {boolean} active
 * @param {Storage | null} [storage]
 */
export function setAdminHint(active, storage = resolveDefaultStorage()) {
  if (!storage) return;
  try {
    if (active) {
      if (typeof storage.setItem === 'function') {
        storage.setItem(ADMIN_HINT_STORAGE_KEY, ADMIN_HINT_ACTIVE_VALUE);
      }
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(ADMIN_HINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors (e.g. private browsing restrictions)
  }
}

/**
 * Clears the lightweight localStorage Admin hint.
 *
 * @param {Storage | null} [storage]
 */
export function clearAdminHint(storage = resolveDefaultStorage()) {
  setAdminHint(false, storage);
}

/**
 * Builds an `/admin?edit=<collection>:<id>` deep-link URL for a Listing,
 * or returns `null` if the collection or ID is invalid.
 *
 * @param {string} collection
 * @param {unknown} id
 * @returns {string | null}
 */
export function buildAdminEditUrl(collection, id) {
  if (!VALID_LISTING_COLLECTIONS.has(collection)) return null;
  if (typeof id !== 'string') return null;
  const trimmedId = id.trim();
  if (!trimmedId || trimmedId.includes('/') || trimmedId === '.' || trimmedId === '..') {
    return null;
  }
  return `/admin?edit=${collection}:${encodeURIComponent(trimmedId)}`;
}
