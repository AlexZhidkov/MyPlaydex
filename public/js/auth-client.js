/**
 * Shared Firebase Authentication client helpers for /login and /admin.
 * Pure Vanilla JS ES2022 module (zero-build, CDN modular ESM).
 * Uses same-origin authDomain (myplaydex.web.app) and browserLocalPersistence.
 */

import {
  FIREBASE_SDK_VERSION,
  FIREBASE_APP_CDN_URL,
  FIREBASE_WEB_CONFIG
} from './analytics.js';

export const FIREBASE_AUTH_CDN_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`;
export const LOGIN_ROUTE = '/login';
export const ADMIN_ROUTE = '/admin';
const DUMMY_ORIGIN = 'https://myplaydex.invalid';

/**
 * Validates that a candidate redirect target is a relative, same-origin /admin path,
 * preventing open redirects. Falls back to '/admin' for any invalid or external input.
 *
 * @param {unknown} candidate
 * @returns {string}
 */
export function resolveSafeAdminRedirectTarget(candidate) {
  if (typeof candidate !== 'string') return ADMIN_ROUTE;
  const trimmed = candidate.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return ADMIN_ROUTE;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return ADMIN_ROUTE;
  }

  try {
    const parsed = new URL(trimmed, DUMMY_ORIGIN);
    if (parsed.origin !== DUMMY_ORIGIN) {
      return ADMIN_ROUTE;
    }
    if (parsed.pathname !== ADMIN_ROUTE && parsed.pathname !== `${ADMIN_ROUTE}.html`) {
      return ADMIN_ROUTE;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return ADMIN_ROUTE;
  }
}

/**
 * Builds the /login redirect URL, preserving a validated /admin deep-link target
 * via ?redirect=... when query or hash state is present.
 *
 * @param {unknown} targetPath
 * @returns {string}
 */
export function buildLoginRedirectUrl(targetPath) {
  const safeTarget = resolveSafeAdminRedirectTarget(targetPath);
  if (safeTarget === ADMIN_ROUTE) {
    return LOGIN_ROUTE;
  }
  return `${LOGIN_ROUTE}?redirect=${encodeURIComponent(safeTarget)}`;
}

/**
 * Removes the `edit` query parameter from a location-like object, returning the
 * updated relative URL or `null` if `edit` was not present.
 *
 * @param {{ pathname?: string, search?: string, hash?: string } | null | undefined} locationLike
 * @returns {string | null}
 */
export function stripEditQueryParam(locationLike) {
  if (!locationLike || typeof locationLike !== 'object') return null;
  const pathname = typeof locationLike.pathname === 'string' && locationLike.pathname
    ? locationLike.pathname
    : ADMIN_ROUTE;
  const search = typeof locationLike.search === 'string' ? locationLike.search : '';
  const hash = typeof locationLike.hash === 'string' ? locationLike.hash : '';

  const params = new URLSearchParams(search);
  if (!params.has('edit')) return null;

  params.delete('edit');
  const nextSearch = params.toString();
  return `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`;
}

export const FIREBASE_AUTH_CONFIG = Object.freeze({
  ...FIREBASE_WEB_CONFIG,
  authDomain: 'myplaydex.web.app'
});

/**
 * Resolves the currently signed-in Firebase Auth user, waiting for initial
 * auth state hydration when available.
 *
 * @param {object} auth
 * @param {Function} [onAuthStateChanged]
 * @returns {Promise<object | null>}
 */
export async function resolveCurrentUser(auth, onAuthStateChanged) {
  if (!auth) return null;

  if (typeof auth.authStateReady === 'function') {
    await auth.authStateReady();
    return auth.currentUser ?? null;
  }

  if (auth.currentUser) {
    return auth.currentUser;
  }

  if (typeof onAuthStateChanged === 'function') {
    return new Promise((resolve) => {
      const unsubscribe = onAuthStateChanged(auth, (user) => {
        if (typeof unsubscribe === 'function') unsubscribe();
        resolve(user ?? null);
      });
    });
  }

  return null;
}

/**
 * Loads Firebase App and Auth modular SDKs from the official CDN and
 * returns the initialized Auth instance.
 *
 * @returns {Promise<{ appSdk: object, authSdk: object, auth: object }>}
 */
export async function loadFirebaseAuthClient() {
  const [appSdk, authSdk] = await Promise.all([
    import(FIREBASE_APP_CDN_URL),
    import(FIREBASE_AUTH_CDN_URL)
  ]);
  const existingApps = typeof appSdk.getApps === 'function' ? appSdk.getApps() : [];
  const app = existingApps.length > 0 ? existingApps[0] : appSdk.initializeApp(FIREBASE_AUTH_CONFIG);
  const auth = authSdk.getAuth(app);
  return { appSdk, authSdk, auth };
}

/**
 * Default browser navigation helper using location.replace so redirects
 * do not pollute history.
 *
 * @param {string} url
 */
export function defaultNavigate(url) {
  if (typeof window !== 'undefined' && window.location) {
    window.location.replace(url);
  }
}

/**
 * Schedules a callback to run once the DOM is ready.
 *
 * @param {() => void} callback
 */
export function onDomReady(callback) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', callback);
  } else {
    callback();
  }
}
