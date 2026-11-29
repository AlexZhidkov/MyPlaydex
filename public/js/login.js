/**
 * Zero-click Google Sign-In Controller for MyPlaydex /login
 * Pure Vanilla JS ES2022 module (zero-build, CDN modular ESM).
 * Uses same-origin authDomain (myplaydex.web.app) and browserLocalPersistence.
 */

import { isBrowserEnvironment } from './analytics.js';
import {
  FIREBASE_AUTH_CDN_URL,
  FIREBASE_AUTH_CONFIG,
  ADMIN_ROUTE,
  resolveCurrentUser,
  loadFirebaseAuthClient,
  resolveSafeAdminRedirectTarget,
  defaultNavigate,
  onDomReady
} from './auth-client.js';
import { setAdminHint, clearAdminHint } from './admin-hint.js';

export { FIREBASE_AUTH_CDN_URL, FIREBASE_AUTH_CONFIG, ADMIN_ROUTE };

const ADMIN_REDIRECT_STORAGE_KEY = 'myplaydex_admin_redirect';

function readStoredRedirectTarget() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      return sessionStorage.getItem(ADMIN_REDIRECT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function writeStoredRedirectTarget(target) {
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (target && target !== ADMIN_ROUTE) {
        sessionStorage.setItem(ADMIN_REDIRECT_STORAGE_KEY, target);
      } else {
        sessionStorage.removeItem(ADMIN_REDIRECT_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Executes the zero-click /login authentication state machine.
 *
 * @param {object} deps
 * @returns {Promise<{ status: string, error?: unknown }>}
 */
export async function runLoginController(deps) {
  const {
    auth,
    provider,
    browserLocalPersistence,
    setPersistence,
    getRedirectResult,
    signInWithRedirect,
    signOut,
    onAuthStateChanged,
    redirectTarget,
    storage,
    navigate = defaultNavigate,
    setStatus = () => {}
  } = deps;

  const safeRedirectTarget = resolveSafeAdminRedirectTarget(redirectTarget);

  try {
    await setPersistence(auth, browserLocalPersistence);

    const redirectResult = await getRedirectResult(auth);
    const user = redirectResult?.user ?? await resolveCurrentUser(auth, onAuthStateChanged);

    if (user) {
      const tokenResult = await user.getIdTokenResult();
      if (tokenResult?.claims?.admin === true) {
        setAdminHint(true, storage);
        setStatus('Redirecting to admin...');
        navigate(safeRedirectTarget);
        return { status: 'redirected-admin' };
      }

      clearAdminHint(storage);
      await signOut(auth);
      setStatus('Access denied.');
      return { status: 'access-denied' };
    }

    setStatus('Redirecting to Google Sign-In...');
    await signInWithRedirect(auth, provider);
    return { status: 'redirecting-to-login' };
  } catch (error) {
    setStatus('Unable to sign in right now. Please try again.');
    return { status: 'error', error };
  }
}

export async function initLoginPage(options = {}) {
  const statusEl = options.statusEl ?? (typeof document !== 'undefined' ? document.getElementById('login-status') : null);
  const setStatus = options.setStatus ?? ((message) => {
    if (statusEl) {
      statusEl.textContent = message;
    }
  });
  const loadClient = options.loadClient ?? loadFirebaseAuthClient;

  try {
    const search = options.search ?? (typeof window !== 'undefined' && window.location ? window.location.search : '');
    const queryRedirect = new URLSearchParams(search).get('redirect');
    const candidateRedirect = queryRedirect || readStoredRedirectTarget();
    const safeRedirectTarget = resolveSafeAdminRedirectTarget(candidateRedirect);
    writeStoredRedirectTarget(safeRedirectTarget);

    const { authSdk, auth } = await loadClient();
    const provider = new authSdk.GoogleAuthProvider();

    const result = await runLoginController({
      auth,
      provider,
      browserLocalPersistence: authSdk.browserLocalPersistence,
      setPersistence: authSdk.setPersistence,
      getRedirectResult: authSdk.getRedirectResult,
      signInWithRedirect: authSdk.signInWithRedirect,
      signOut: authSdk.signOut,
      onAuthStateChanged: authSdk.onAuthStateChanged,
      redirectTarget: safeRedirectTarget,
      navigate: options.navigate,
      setStatus
    });

    if (result.status === 'redirected-admin' || result.status === 'access-denied') {
      writeStoredRedirectTarget(null);
    }
    return result;
  } catch (error) {
    setStatus('Unable to sign in right now. Please try again.');
    return { status: 'error', error };
  }
}

if (isBrowserEnvironment()) {
  onDomReady(() => initLoginPage());
}
