import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ADMIN_HINT_STORAGE_KEY,
  isAdminHintActive,
  setAdminHint,
  clearAdminHint,
  buildAdminEditUrl
} from '../public/js/admin-hint.js';

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    }
  };
}

test('admin hint lifecycle: setAdminHint, isAdminHintActive, and clearAdminHint', () => {
  const storage = createMemoryStorage();
  assert.equal(isAdminHintActive(storage), false);

  setAdminHint(true, storage);
  assert.equal(isAdminHintActive(storage), true);
  assert.equal(storage.getItem(ADMIN_HINT_STORAGE_KEY), '1');

  clearAdminHint(storage);
  assert.equal(isAdminHintActive(storage), false);
  assert.equal(storage.getItem(ADMIN_HINT_STORAGE_KEY), null);

  setAdminHint(true, storage);
  setAdminHint(false, storage);
  assert.equal(isAdminHintActive(storage), false);
});

test('admin hint helpers handle missing or throwing storage gracefully', () => {
  const throwingStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
    removeItem() {
      throw new Error('SecurityError');
    }
  };

  assert.equal(isAdminHintActive(null), false);
  assert.equal(isAdminHintActive(throwingStorage), false);
  assert.doesNotThrow(() => setAdminHint(true, throwingStorage));
  assert.doesNotThrow(() => clearAdminHint(throwingStorage));
});

test('buildAdminEditUrl generates /admin?edit=<collection>:<id> for valid Listings and rejects invalid inputs', () => {
  assert.equal(buildAdminEditUrl('activities', 'act-123'), '/admin?edit=activities:act-123');
  assert.equal(buildAdminEditUrl('organizers', 'org_456'), '/admin?edit=organizers:org_456');
  assert.equal(buildAdminEditUrl('venues', 'ChIJ123'), '/admin?edit=venues:ChIJ123');
  assert.equal(buildAdminEditUrl('activities', '  act-123  '), '/admin?edit=activities:act-123');
  assert.equal(buildAdminEditUrl('activities', 'id with spaces'), '/admin?edit=activities:id%20with%20spaces');

  assert.equal(buildAdminEditUrl('users', 'u1'), null);
  assert.equal(buildAdminEditUrl('activities', ''), null);
  assert.equal(buildAdminEditUrl('activities', '   '), null);
  assert.equal(buildAdminEditUrl('activities', 'bad/id'), null);
  assert.equal(buildAdminEditUrl('activities', '.'), null);
  assert.equal(buildAdminEditUrl('activities', '..'), null);
  assert.equal(buildAdminEditUrl('activities', null), null);
});
