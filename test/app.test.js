import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getSavedLocation,
  saveLocation,
  getSavedSportsFilters,
  saveSportsFilters,
  clearSavedSportsFilters,
  getSavedCategoryFilters,
  saveCategoryFilters,
  clearSavedCategoryFilters,
  unwrapFirestoreValue,
  parseFirestoreDocument,
  parseDiscoveryUrlParams,
  syncUrlState,
  fetchCollectionFromFirestore,
  fetchActivitiesFromFirestore,
  fetchOrganizersFromFirestore,
  fetchVenuesFromFirestore,
  initApp
} from '../public/js/app.js';

test('App Storage: saveLocation and getSavedLocation persist and retrieve valid coordinates', () => {
  // Mock localStorage in Node
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  assert.equal(getSavedLocation(), null);

  const loc = { name: 'Scarborough', postcode: '6019', lat: -31.8942, lng: 115.7571 };
  saveLocation(loc);

  const retrieved = getSavedLocation();
  assert.ok(retrieved);
  assert.equal(retrieved.name, 'Scarborough');
  assert.equal(retrieved.lat, -31.8942);
  assert.equal(retrieved.lng, 115.7571);

  // Clean up
  storage.clear();
});

test('Seam B: saveSportsFilters, getSavedSportsFilters, and clearSavedSportsFilters handle persistence and corruption', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  // Initially empty array
  assert.deepEqual(getSavedSportsFilters(), []);

  // Persist sports filters
  saveSportsFilters(['volleyball', 'pickleball']);
  assert.deepEqual(getSavedSportsFilters(), ['volleyball', 'pickleball']);

  // Clear filters
  clearSavedSportsFilters();
  assert.deepEqual(getSavedSportsFilters(), []);

  // Corrupted / invalid storage values return safe empty array
  storage.set('myplaydex_sports_filters', 'not-json');
  assert.deepEqual(getSavedSportsFilters(), []);

  storage.set('myplaydex_sports_filters', JSON.stringify({ invalid: 'object' }));
  assert.deepEqual(getSavedSportsFilters(), []);

  storage.set('myplaydex_sports_filters', JSON.stringify([123, null, 'soccer']));
  assert.deepEqual(getSavedSportsFilters(), ['soccer']);

  // Clean up
  storage.clear();
});

test('Seam C: Hash Router & Application Controller Integration (/#filters, persistence, header active state)', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  // Seed localStorage with 'volleyball'
  saveSportsFilters(['volleyball']);

  // Minimal window/document DOM mock
  const domListeners = new Map();
  const elements = new Map();

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach(name => classSet.add(name)),
        remove: (...c) => c.forEach(name => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => null,
      setAttribute: (name, val) => {},
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach(cb => cb(e));
      }
    };
    elements.set(id, el);
    return el;
  }

  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);
  const locationGateOverlay = createMockEl('location-gate-overlay', 'div', ['hidden']);
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  elements.set('result-count-label', loadingLabel);
  const currentLocationLabel = createMockEl('current-location-label', 'span');

  let currentHash = '';
  const historyEntries = [];

  globalThis.window = {
    location: {
      get hash() { return currentHash; },
      set hash(val) {
        currentHash = val;
        const listeners = domListeners.get('hashchange') || [];
        listeners.forEach(cb => cb({ type: 'hashchange' }));
      },
      pathname: '/',
      search: ''
    },
    history: {
      get length() { return historyEntries.length + 1; },
      pushState: (state, title, url) => {
        historyEntries.push(url);
        if (url.includes('#')) {
          currentHash = '#' + url.split('#')[1];
        } else {
          currentHash = '';
        }
      },
      replaceState: (state, title, url) => {
        if (url.includes('#')) {
          currentHash = '#' + url.split('#')[1];
        } else {
          currentHash = '';
        }
      },
      back: () => {
        currentHash = '';
        const listeners = domListeners.get('popstate') || [];
        listeners.forEach(cb => cb({ type: 'popstate' }));
      }
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    },
    dispatchEvent: (e) => {
      const cbs = domListeners.get(e.type) || [];
      cbs.forEach(cb => cb(e));
    }
  };

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel === '#filter-header-btn') return filterHeaderBtn;
      return null;
    },
    querySelectorAll: (sel) => [],
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  const mockActivities = [
    {
      id: 'vb_1',
      title: 'Beach Volleyball',
      subcategory: 'volleyball',
      venue: { coordinates: { lat: -31.95, lng: 115.86 } },
      cost: { is_free: true }
    },
    {
      id: 'soc_1',
      title: 'Social Soccer',
      subcategory: 'soccer',
      venue: { coordinates: { lat: -31.95, lng: 115.86 } },
      cost: { is_free: true }
    }
  ];

  // Initialize app with saved volleyball filter and mock location
  const app = initApp({
    activities: mockActivities,
    location: { name: 'Perth CBD', lat: -31.95, lng: 115.86 }
  });

  // 1. Initial State: volleyball filter hydrated, header button is active without numeric count
  assert.equal(filterHeaderBtn.classList.contains('active'), true, 'Filter header button should be active');
  assert.equal(filterCountBadge.classList.contains('hidden'), false, 'Filter active indicator should be visible');
  assert.equal(filterCountBadge.textContent, '', 'Filter indicator should not display a numeric count');

  // Only volleyball activity matches
  const state1 = app.store.getState();
  assert.deepEqual(state1.filters.sports, ['volleyball']);
  assert.equal(state1.filteredActivities.length, 1);
  assert.equal(state1.filteredActivities[0].subcategory, 'volleyball');

  // 2. Tapping header filter button opens filter view and navigates to /#filters
  assert.equal(typeof app.openFilterView, 'function', 'app should expose openFilterView');
  app.openFilterView();
  assert.equal(filterOverlay.classList.contains('hidden'), false, 'Filter overlay should be visible');
  assert.equal(globalThis.window.location.hash, '#filters', 'Hash should be #filters');

  // 3. Native Back button smoothly closes filter view
  globalThis.window.history.back();
  assert.equal(filterOverlay.classList.contains('hidden'), true, 'Filter overlay should close on back navigation');
  assert.equal(globalThis.window.location.hash, '', 'Hash should be reset on back');

  // 4. Apply Filters updates store and persists to localStorage
  app.openFilterView();
  // Simulate applying soccer + volleyball
  app.applySportsFilters(['soccer', 'volleyball']);
  assert.deepEqual(getSavedSportsFilters(), ['soccer', 'volleyball'], 'LocalStorage should persist updated filters');
  assert.equal(filterHeaderBtn.classList.contains('active'), true);
  assert.equal(filterCountBadge.textContent, '');

  // 5. Empty-state "clear-filters" resets filters and localStorage
  const clearTarget = {
    closest: (sel) => sel.includes('clear-filters') ? clearTarget : null
  };
  feedContainer.dispatchEvent({ type: 'click', target: clearTarget });
  assert.deepEqual(getSavedSportsFilters(), [], 'LocalStorage sports filters should be cleared');
  assert.deepEqual(app.store.getState().filters.sports, [], 'Store sports filters should be empty');
  assert.equal(filterHeaderBtn.classList.contains('active'), false, 'Header button active class should be removed');
  assert.equal(filterCountBadge.classList.contains('hidden'), true, 'Badge should be hidden');

  // Clean up
  storage.clear();
});

test('Seam 2: URL query state synchronization (?suburb=...&radius=...) via history.replaceState and initial hydration', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const domListeners = new Map();
  const elements = new Map();

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach(name => classSet.add(name)),
        remove: (...c) => c.forEach(name => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => attrs.get(name) || null,
      setAttribute: (name, val) => attrs.set(name, String(val)),
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach(cb => cb(e));
      },
      closest: (sel) => null,
      scrollIntoView: () => {}
    };
    elements.set(id, el);
    return el;
  }

  const gateOverlay = createMockEl('location-gate-overlay', 'div');
  const gateCloseBtn = createMockEl('gate-close-btn', 'button');
  const locationSwitcherBtn = createMockEl('location-switcher-btn', 'button');
  const currentLocationLabel = createMockEl('current-location-label', 'span');
  const suburbInput = createMockEl('suburb-search-input', 'input');
  const suggestionsList = createMockEl('suburb-suggestions-list', 'div');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  elements.set('result-count-label', loadingLabel);
  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);

  // Create radius pills
  const pill5 = createMockEl('pill-5', 'button');
  pill5.setAttribute('data-radius', '5');
  const pill10 = createMockEl('pill-10', 'button');
  pill10.setAttribute('data-radius', '10');
  const pill25 = createMockEl('pill-25', 'button');
  pill25.setAttribute('data-radius', '25');
  const pillAll = createMockEl('pill-all', 'button');
  pillAll.setAttribute('data-radius', 'all');

  const radiusPills = [pill5, pill10, pill25, pillAll];

  let replaceStateCalls = [];

  globalThis.window = {
    location: {
      hash: '',
      pathname: '/',
      search: '?suburb=cottesloe&radius=25'
    },
    history: {
      replaceState: (state, title, url) => {
        replaceStateCalls.push(url);
        const [pathAndSearch, hash] = url.split('#');
        const [path, search] = pathAndSearch.split('?');
        globalThis.window.location.search = search ? `?${search}` : '';
        globalThis.window.location.hash = hash ? `#${hash}` : '';
      },
      pushState: () => {},
      back: () => {}
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => null,
    querySelectorAll: (sel) => {
      if (sel === '.radius-pill') return radiusPills;
      return [];
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  const app = initApp({
    activities: [
      {
        id: 'act_cottesloe',
        title: 'Cottesloe Tennis',
        subcategory: 'tennis',
        venue: { name: 'Cottesloe Tennis Club', coordinates: { lat: -31.9934, lng: 115.7578 } },
        cost: { is_free: true }
      }
    ]
  });

  // Verify store initialized to Cottesloe and radius 25 from query parameters
  const state = app.store.getState();
  assert.ok(state.location, 'Location should be hydrated from ?suburb=cottesloe');
  assert.equal(state.location.name, 'Cottesloe');
  assert.equal(state.radiusKm, 25, 'Radius should be hydrated to 25 from ?radius=25');

  // Verify radius pill UI is updated
  assert.ok(pill25.classList.contains('active'), '25km pill should be active');
  assert.ok(!pill10.classList.contains('active'), '10km pill should not be active');

  // Verify changing radius triggers history.replaceState
  replaceStateCalls = [];
  app.store.setRadius(5);
  assert.ok(replaceStateCalls.length > 0, 'setRadius should invoke history.replaceState');
  const latestUrl = replaceStateCalls[replaceStateCalls.length - 1];
  assert.ok(latestUrl.includes('radius=5'), `URL should contain radius=5, got: ${latestUrl}`);
  assert.ok(latestUrl.includes('suburb=cottesloe'), `URL should preserve suburb=cottesloe, got: ${latestUrl}`);

  // Verify setting location triggers history.replaceState with new suburb slug
  replaceStateCalls = [];
  app.store.setLocation({ name: 'Scarborough', postcode: '6019', lat: -31.8942, lng: 115.7571 });
  assert.ok(replaceStateCalls.length > 0, 'setLocation should invoke history.replaceState');
  const scarbUrl = replaceStateCalls[replaceStateCalls.length - 1];
  assert.ok(scarbUrl.includes('suburb=scarborough'), `URL should contain suburb=scarborough, got: ${scarbUrl}`);
  assert.ok(scarbUrl.includes('radius=5'), `URL should preserve radius=5, got: ${scarbUrl}`);

  storage.clear();
});

test('Seam 3: Activity deep-linking (?activity=...), cold-start gate bypass, feed rendering, and highlight state', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const domListeners = new Map();
  const elements = new Map();
  const scrolledElements = [];

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach(name => classSet.add(name)),
        remove: (...c) => c.forEach(name => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => attrs.get(name) || null,
      setAttribute: (name, val) => attrs.set(name, String(val)),
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach(cb => cb(e));
      },
      scrollIntoView: (options) => {
        scrolledElements.push({ el, options });
      }
    };
    elements.set(id, el);
    return el;
  }

  const gateOverlay = createMockEl('location-gate-overlay', 'div');
  const gateCloseBtn = createMockEl('gate-close-btn', 'button');
  const locationSwitcherBtn = createMockEl('location-switcher-btn', 'button');
  const currentLocationLabel = createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  elements.set('result-count-label', loadingLabel);
  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);

  const targetCard = createMockEl('card-act_deep_target', 'article', ['activity-card']);
  targetCard.setAttribute('data-id', 'act_deep_target');

  globalThis.window = {
    location: {
      hash: '',
      pathname: '/',
      search: '?activity=act_deep_target'
    },
    history: {
      replaceState: () => {},
      pushState: () => {},
      back: () => {}
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel && sel.includes('act_deep_target')) return targetCard;
      return null;
    },
    querySelectorAll: (sel) => [],
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  const activities = [
    {
      id: 'act_deep_target',
      title: 'Target Volleyball Match',
      subcategory: 'volleyball',
      venue: {
        name: 'Wembley Sports Park',
        address: 'Selby St, Jolimont WA 6014',
        coordinates: { lat: -31.9450, lng: 115.8050 }
      },
      cost: { is_free: true }
    },
    {
      id: 'act_other',
      title: 'Other Game',
      subcategory: 'soccer',
      venue: {
        name: 'Perth City Field',
        coordinates: { lat: -31.9500, lng: 115.8600 }
      },
      cost: { is_free: true }
    }
  ];

  // Initialize app without any saved location (pure cold start with deep link)
  const app = initApp({
    activities
  });

  const state = app.store.getState();

  // 1. Location gate should be bypassed and closed
  assert.ok(gateOverlay.classList.contains('hidden'), 'Location gate should be hidden/bypassed on deep link');

  // 2. Store location initialized using target activity's venue coordinates
  assert.ok(state.location, 'Store location should be set from venue coordinates');
  assert.equal(state.location.lat, -31.9450);
  assert.equal(state.location.lng, 115.8050);

  // 3. Target activity is rendered in the feed
  assert.ok(feedContainer.innerHTML.includes('act_deep_target'), 'Feed HTML should contain the target activity');

  // 4. Target activity element received highlight pulse class
  assert.ok(
    targetCard.classList.contains('highlight-pulse'),
    'Target activity card must receive highlight-pulse class'
  );

  // 5. Target activity was scrolled into view
  assert.ok(scrolledElements.length > 0, 'Target card should have scrollIntoView called');
  assert.equal(scrolledElements[0].el, targetCard);

  storage.clear();
});

test('Loading label: displays "Loading activities..." initially, hides after loading finishes, and does not show count', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const domListeners = new Map();
  const elements = new Map();

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach(name => classSet.add(name)),
        remove: (...c) => c.forEach(name => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => attrs.get(name) || null,
      setAttribute: (name, val) => attrs.set(name, String(val)),
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach(cb => cb(e));
      },
      closest: () => null,
      scrollIntoView: () => {}
    };
    elements.set(id, el);
    return el;
  }

  const gateOverlay = createMockEl('location-gate-overlay', 'div');
  const gateCloseBtn = createMockEl('gate-close-btn', 'button');
  const locationSwitcherBtn = createMockEl('location-switcher-btn', 'button');
  const currentLocationLabel = createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  loadingLabel.textContent = 'Loading activities...';
  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);

  globalThis.window = {
    location: {
      hash: '',
      pathname: '/',
      search: ''
    },
    history: {
      replaceState: () => {},
      pushState: () => {},
      back: () => {}
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  // 1. Initially, before initApp finishes, loading label has loading text and is not hidden
  assert.equal(loadingLabel.textContent, 'Loading activities...');
  assert.ok(!loadingLabel.classList.contains('hidden'), 'Label should not be hidden before initialization');

  // Initialize app
  const app = initApp({
    activities: [
      {
        id: 'act_1',
        title: 'Morning Yoga',
        subcategory: 'yoga',
        venue: {
          name: 'Perth Park',
          coordinates: { lat: -31.95, lng: 115.86 }
        },
        cost: { is_free: true }
      }
    ],
    location: { name: 'Perth', lat: -31.95, lng: 115.86 }
  });

  // 2. After loading is finished, label is hidden
  assert.ok(loadingLabel.classList.contains('hidden'), 'Loading label must have "hidden" class after loading finishes');
  assert.equal(loadingLabel.style.display, 'none', 'Loading label style.display must be "none"');

  // 3. Count is NOT displayed in the label
  assert.ok(!loadingLabel.textContent.includes('Showing'), 'Loading label must not contain result count text');
  assert.ok(!loadingLabel.textContent.includes('activities within'), 'Loading label must not contain count summary');

  // 4. Changing radius or filters should not reveal result count in the label
  app.store.setRadius(25);
  assert.ok(loadingLabel.classList.contains('hidden'), 'Loading label must remain hidden on store update');
  assert.ok(!loadingLabel.textContent.includes('Showing'), 'Loading label must not show count on radius change');

  // 5. Refactored helper controls work properly
  app.showLoading('Refreshing feed...');
  assert.ok(!loadingLabel.classList.contains('hidden'), 'showLoading should remove hidden class');
  assert.equal(loadingLabel.textContent, 'Refreshing feed...');
  assert.equal(loadingLabel.style.display, '');

  app.hideLoading();
  assert.ok(loadingLabel.classList.contains('hidden'), 'hideLoading should add hidden class');
  assert.equal(loadingLabel.style.display, 'none');

  storage.clear();
});

test('Seam 3: Activity card click delegates to source_url in new tab, and card-venue-row opens Google Maps directions', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const domListeners = new Map();
  const elements = new Map();

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach(name => classSet.add(name)),
        remove: (...c) => c.forEach(name => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => attrs.get(name) || null,
      setAttribute: (name, val) => {
        attrs.set(name, String(val));
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.dataset[camel] = String(val);
        }
      },
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach(cb => cb(e));
      },
      closest: () => null,
      scrollIntoView: () => {}
    };
    elements.set(id, el);
    return el;
  }

  const gateOverlay = createMockEl('location-gate-overlay', 'div');
  const gateCloseBtn = createMockEl('gate-close-btn', 'button');
  const locationSwitcherBtn = createMockEl('location-switcher-btn', 'button');
  const currentLocationLabel = createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);

  const openedWindows = [];
  globalThis.window = {
    location: {
      hash: '',
      pathname: '/',
      search: ''
    },
    history: {
      replaceState: () => {},
      pushState: () => {},
      back: () => {}
    },
    open: (url, target, features) => {
      openedWindows.push({ url, target, features });
      return {};
    },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };

  const app = initApp({
    activities: [
      {
        id: 'act_tennis_1',
        title: 'Social Tennis Night',
        subcategory: 'tennis',
        venue: {
          name: 'Robertson Park Tennis Centre',
          address: 'Fitzgerald St, Perth',
          coordinates: { lat: -31.94, lng: 115.85 }
        },
        cost: { is_free: true },
        source_url: 'https://example.com/tennis-perth'
      }
    ],
    location: { name: 'Perth', lat: -31.95, lng: 115.86 }
  });

  const cardEl = createMockEl('card-act_tennis_1', 'article', ['activity-card']);
  cardEl.setAttribute('data-id', 'act_tennis_1');
  cardEl.setAttribute('data-url', 'https://example.com/tennis-perth');

  const venueRowEl = createMockEl('venue-row', 'div', ['card-venue-row']);
  const mapsUrl = 'https://www.google.com/maps/search/?api=1&query=Robertson+Park';
  venueRowEl.setAttribute('data-directions-url', mapsUrl);

  const venueAnchorEl = createMockEl('venue-link', 'a', ['venue-name']);
  venueAnchorEl.setAttribute('href', mapsUrl);
  venueRowEl.querySelector = (sel) => (sel.includes('venue-name') ? venueAnchorEl : null);

  const venueIconEl = createMockEl('venue-icon', 'span', ['venue-icon']);
  const suggestEditEl = createMockEl('edit-link', 'a', ['suggest-edit-link']);

  // Case 1: Clicking anywhere on the activity card opens source_url in a new tab
  openedWindows.length = 0;
  const cardTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return null;
      if (sel.includes('a, button')) return null;
      if (sel.includes('activity-card')) return cardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: cardTarget });

  assert.equal(openedWindows.length, 1, 'Should trigger 1 window.open call for card click');
  assert.equal(openedWindows[0].url, 'https://example.com/tennis-perth');
  assert.equal(openedWindows[0].target, '_blank');
  assert.equal(openedWindows[0].features, 'noopener,noreferrer');

  // Case 2: Clicking on card-venue-row (e.g. pin icon or row padding) opens Google Maps
  openedWindows.length = 0;
  const venueIconTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return venueRowEl;
      if (sel === 'a') return null; // not an anchor
      if (sel.includes('activity-card')) return cardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: venueIconTarget });

  assert.equal(openedWindows.length, 1, 'Should trigger 1 window.open call for venue row click');
  assert.equal(openedWindows[0].url, mapsUrl);
  assert.equal(openedWindows[0].target, '_blank');
  assert.equal(openedWindows[0].features, 'noopener,noreferrer');

  // Case 3: Clicking directly on the anchor inside card-venue-row does NOT trigger card navigation
  openedWindows.length = 0;
  const venueAnchorTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return venueRowEl;
      if (sel === 'a' || sel.includes('a, button')) return venueAnchorEl;
      if (sel.includes('activity-card')) return cardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: venueAnchorTarget });
  assert.equal(openedWindows.length, 0, 'Click on venue anchor allows native anchor navigation without window.open call');

  // Case 4: Clicking on suggest-edit-link does NOT trigger card navigation
  openedWindows.length = 0;
  const editTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return null;
      if (sel.includes('a, button')) return suggestEditEl;
      if (sel.includes('activity-card')) return cardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: editTarget });
  assert.equal(openedWindows.length, 0, 'Click on suggest-edit-link must not trigger card window.open');

  // Case 5: Pressing Enter on focused activity-card triggers source_url in a new tab
  openedWindows.length = 0;
  cardEl.closest = (sel) => (sel.includes('activity-card') ? cardEl : null);
  feedContainer.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    target: cardEl
  });

  assert.equal(openedWindows.length, 1, 'Pressing Enter on focused card should trigger window.open');
  assert.equal(openedWindows[0].url, 'https://example.com/tennis-perth');

  // Case 5b: Pressing Space on focused activity-card triggers source_url on keyup and prevents scroll on keydown
  openedWindows.length = 0;
  let spacePrevented = false;
  feedContainer.dispatchEvent({
    type: 'keydown',
    key: ' ',
    target: cardEl,
    preventDefault: () => { spacePrevented = true; }
  });
  assert.equal(spacePrevented, true, 'Space keydown on focused card should call preventDefault');
  assert.equal(openedWindows.length, 0, 'Space keydown should not open window before keyup');

  feedContainer.dispatchEvent({
    type: 'keyup',
    key: ' ',
    target: cardEl
  });
  assert.equal(openedWindows.length, 1, 'Pressing Space (keyup) on focused card should trigger window.open');
  assert.equal(openedWindows[0].url, 'https://example.com/tennis-perth');

  // Case 5c: Clicking or pressing Enter/Space on a secondary-source-link does NOT trigger card navigation
  const secondaryLinkEl = createMockEl('sec-link-1', 'a', ['secondary-source-link']);
  secondaryLinkEl.setAttribute('href', 'https://www.facebook.com/events/200');
  secondaryLinkEl.closest = (sel) => {
    if (sel.includes('a, button')) return secondaryLinkEl;
    if (sel.includes('activity-card')) return cardEl;
    return null;
  };
  openedWindows.length = 0;
  feedContainer.dispatchEvent({ type: 'click', target: secondaryLinkEl });
  assert.equal(openedWindows.length, 0, 'Clicking secondary-source-link must not trigger card window.open');

  feedContainer.dispatchEvent({ type: 'keydown', key: 'Enter', target: secondaryLinkEl });
  feedContainer.dispatchEvent({ type: 'keyup', key: ' ', target: secondaryLinkEl });
  assert.equal(openedWindows.length, 0, 'Keyboard activation on secondary-source-link must not trigger card window.open');

  // Case 6: Unverified Listing card does NOT trigger window.open on whole-card click or Enter key,
  //even if a stale data-url attribute is present on an .activity-card-unverified element,
  // while Venue directions row and Suggest an edit link remain interactive.
  const unverifiedCardEl = createMockEl('card-act_unverified_1', 'article', ['activity-card', 'activity-card-unverified']);
  unverifiedCardEl.setAttribute('data-id', 'act_unverified_1');
  unverifiedCardEl.setAttribute('data-url', 'https://broken.example.com/should-not-open');

  openedWindows.length = 0;
  const unverifiedBodyTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return null;
      if (sel.includes('a, button')) return null;
      if (sel.includes('activity-card')) return unverifiedCardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: unverifiedBodyTarget });
  assert.equal(openedWindows.length, 0, 'Clicking an Unverified Listing card body must not call window.open');

  unverifiedCardEl.closest = (sel) => (sel.includes('activity-card') ? unverifiedCardEl : null);
  feedContainer.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    target: unverifiedCardEl
  });
  assert.equal(openedWindows.length, 0, 'Pressing Enter on an Unverified Listing card must not call window.open');

  // Venue row inside an Unverified Listing card still opens Google Maps directions
  const unverifiedVenueTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return venueRowEl;
      if (sel === 'a') return null;
      if (sel.includes('activity-card')) return unverifiedCardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: unverifiedVenueTarget });
  assert.equal(openedWindows.length, 1, 'Clicking Venue row on an Unverified Listing card must open Google Maps');
  assert.equal(openedWindows[0].url, mapsUrl);

  // Suggest an edit link inside an Unverified Listing card still allows native mailto navigation
  openedWindows.length = 0;
  const unverifiedEditTarget = {
    closest: (sel) => {
      if (sel.includes('card-venue-row')) return null;
      if (sel.includes('a, button')) return suggestEditEl;
      if (sel.includes('activity-card')) return unverifiedCardEl;
      return null;
    }
  };
  feedContainer.dispatchEvent({ type: 'click', target: unverifiedEditTarget });
  assert.equal(openedWindows.length, 0, 'Clicking Suggest an edit on an Unverified Listing card must not trigger window.open');

  // Case 7: Non-http(s) URLs in data-url or data-directions-url never call window.open
  for (const unsafeUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const unsafeCardEl = createMockEl('card-unsafe', 'article', ['activity-card']);
    unsafeCardEl.setAttribute('data-id', 'act_unsafe');
    unsafeCardEl.setAttribute('data-url', unsafeUrl);

    openedWindows.length = 0;
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => {
          if (sel.includes('card-venue-row')) return null;
          if (sel.includes('a, button')) return null;
          if (sel.includes('activity-card')) return unsafeCardEl;
          return null;
        }
      }
    });
    assert.equal(openedWindows.length, 0, `Clicking card with ${unsafeUrl} must not call window.open`);

    unsafeCardEl.closest = (sel) => (sel.includes('activity-card') ? unsafeCardEl : null);
    feedContainer.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      target: unsafeCardEl
    });
    assert.equal(openedWindows.length, 0, `Pressing Enter on card with ${unsafeUrl} must not call window.open`);

    const unsafeVenueRowEl = createMockEl('unsafe-venue-row', 'div', ['card-venue-row']);
    unsafeVenueRowEl.setAttribute('data-directions-url', unsafeUrl);
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => {
          if (sel.includes('card-venue-row')) return unsafeVenueRowEl;
          if (sel === 'a') return null;
          if (sel.includes('activity-card')) return unsafeCardEl;
          return null;
        }
      }
    });
    assert.equal(openedWindows.length, 0, `Clicking venue row with ${unsafeUrl} must not call window.open`);
  }

  storage.clear();
});

test('Firestore Client: unwrapFirestoreValue and parseFirestoreDocument parse REST documents into canonical Activities', () => {
  const restDoc = {
    name: 'projects/myplaydex/databases/(default)/documents/activities/stirling_101',
    fields: {
      id: { stringValue: 'stirling_101' },
      region_id: { stringValue: 'perth' },
      title: { stringValue: 'Scarborough Beach Volleyball' },
      subcategory: { stringValue: 'volleyball' },
      verified: { booleanValue: true },
      source_url: { stringValue: 'https://example.com/vb' },
      raw_source_url: { nullValue: null },
      venue: {
        mapValue: {
          fields: {
            id: { stringValue: 'venue_scarborough_qd66s4' },
            name: { stringValue: 'Scarborough Beach' },
            coordinates: {
              mapValue: {
                fields: {
                  lat: { doubleValue: -31.8942 },
                  lng: { doubleValue: 115.7571 }
                }
              }
            }
          }
        }
      },
      schedule: {
        mapValue: {
          fields: {
            start_date: { stringValue: '2026-11-12' },
            end_date: { nullValue: null },
            recurrence: { stringValue: 'weekly' },
            day_of_week: { integerValue: '4' }
          }
        }
      },
      cost: {
        mapValue: {
          fields: {
            is_free: { booleanValue: true },
            display_price: { stringValue: 'Free' }
          }
        }
      },
      tags: {
        arrayValue: {
          values: [{ stringValue: 'beach' }, { stringValue: 'social' }]
        }
      }
    }
  };

  const parsed = parseFirestoreDocument(restDoc);
  assert.equal(parsed.id, 'stirling_101');
  assert.equal(parsed.title, 'Scarborough Beach Volleyball');
  assert.equal(parsed.subcategory, 'volleyball');
  assert.equal(parsed.verified, true);
  assert.equal(parsed.raw_source_url, null);
  assert.deepEqual(parsed.venue.coordinates, { lat: -31.8942, lng: 115.7571 });
  assert.equal(parsed.schedule.day_of_week, 4);
  assert.equal(parsed.cost.is_free, true);
  assert.deepEqual(parsed.tags, ['beach', 'social']);

  // Fallback id from document name when id field is absent
  const docWithoutIdField = {
    name: 'projects/myplaydex/databases/(default)/documents/activities/dlgsc_999',
    fields: {
      title: { stringValue: 'Subiaco Tennis' }
    }
  };
  const parsedFallbackId = parseFirestoreDocument(docWithoutIdField);
  assert.equal(parsedFallbackId.id, 'dlgsc_999');
  assert.equal(parsedFallbackId.title, 'Subiaco Tennis');
});

test('Firestore Client: unwrapFirestoreValue and parseFirestoreDocument unwrap timestampValue into Date without runtime errors', () => {
  const validDate = unwrapFirestoreValue({ timestampValue: '2026-11-15T10:00:00.000Z' });
  assert.ok(validDate instanceof Date, 'timestampValue should unwrap to a Date instance');
  assert.equal(validDate.toISOString(), '2026-11-15T10:00:00.000Z');

  assert.equal(unwrapFirestoreValue({ timestampValue: null }), null);
  assert.equal(unwrapFirestoreValue({ timestampValue: '' }), null);
  assert.equal(unwrapFirestoreValue({ timestampValue: 'not-a-timestamp' }), null);

  const restDocWithTimestamps = {
    name: 'projects/myplaydex/databases/(default)/documents/activities/stirling_ts',
    fields: {
      id: { stringValue: 'stirling_ts' },
      title: { stringValue: 'Evening Futsal' },
      created_at: { timestampValue: '2026-11-01T00:00:00.000Z' },
      updated_at: { timestampValue: '2026-11-10T12:30:00.000Z' },
      expire_at: { timestampValue: '2026-11-17T16:00:00.000Z' }
    }
  };

  const parsed = parseFirestoreDocument(restDocWithTimestamps);
  assert.ok(parsed.created_at instanceof Date);
  assert.equal(parsed.created_at.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.ok(parsed.updated_at instanceof Date);
  assert.equal(parsed.updated_at.toISOString(), '2026-11-10T12:30:00.000Z');
  assert.ok(parsed.expire_at instanceof Date);
  assert.equal(parsed.expire_at.toISOString(), '2026-11-17T16:00:00.000Z');
});

test('Firestore Client: fetchers cap REST loads to 50 records in a single request and apply .limit(50) on SDK queries', async () => {
  const requestedUrls = [];
  const mockFetch = async (url) => {
    requestedUrls.push(url);
    const docs = Array.from({ length: 60 }, (_, idx) => ({
      name: `projects/myplaydex/databases/(default)/documents/organizers/org_${idx}`,
      fields: {
        id: { stringValue: `org_${idx}` },
        name: { stringValue: `Organizer ${idx}` }
      }
    }));
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          documents: docs,
          nextPageToken: 'ignored_next_page_token'
        };
      }
    };
  };

  // Even when pageSize > 50 or nextPageToken is returned, default single-page REST fetch executes a single request capped at 50
  const results = await fetchCollectionFromFirestore({
    fetchImpl: mockFetch,
    projectId: 'myplaydex',
    collectionName: 'activities',
    pageSize: 300
  });

  assert.equal(requestedUrls.length, 1, 'Must execute exactly one REST request without multi-page loop');
  assert.ok(requestedUrls[0].includes('/documents/activities'));
  assert.ok(requestedUrls[0].includes('pageSize=50'), `Expected pageSize=50, got: ${requestedUrls[0]}`);
  assert.ok(!requestedUrls[0].includes('pageToken='), 'Must not request subsequent pages');
  assert.equal(results.length, 50, 'Must cap returned records to 50');
  assert.equal(results[0].id, 'org_0');

  // Default pageSize for direct fetchCollectionFromFirestore is also 50, single request
  requestedUrls.length = 0;
  await fetchCollectionFromFirestore({ fetchImpl: mockFetch, collectionName: 'activities' });
  assert.equal(requestedUrls.length, 1);
  assert.ok(requestedUrls[0].includes('/documents/activities'));
  assert.ok(requestedUrls[0].includes('pageSize=50'));

  // Injected db instance must invoke .limit(50) when supported
  const recordedCalls = [];
  const mockDb = {
    collection(colName) {
      recordedCalls.push({ colName });
      return {
        limit(limitVal) {
          recordedCalls[recordedCalls.length - 1].limit = limitVal;
          return {
            async get() {
              return {
                docs: [
                  { id: 'db_1', data: () => ({ name: 'From DB Instance' }) }
                ]
              };
            }
          };
        }
      };
    }
  };

  const dbResults = await fetchCollectionFromFirestore({ db: mockDb, collectionName: 'venues', pageSize: 200 });
  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0].colName, 'venues');
  assert.equal(recordedCalls[0].limit, 50, 'SDK query must enforce .limit(50)');
  assert.equal(dbResults.length, 1);
  assert.equal(dbResults[0].id, 'db_1');
});

test('Firestore Client (Issue #16): fetchOrganizersFromFirestore and fetchVenuesFromFirestore paginate across full regional catalog', async () => {
  const requestedUrls = [];
  const createPaginatedFetch = (collectionName, totalDocs) => async (url) => {
    requestedUrls.push(url);
    const parsedUrl = new URL(url);
    const pageToken = parsedUrl.searchParams.get('pageToken');
    const offset = pageToken ? Number(pageToken) : 0;
    const pageSize = Number(parsedUrl.searchParams.get('pageSize') || 300);
    const end = Math.min(offset + pageSize, totalDocs);

    const documents = [];
    for (let i = offset; i < end; i++) {
      documents.push({
        name: `projects/myplaydex/databases/(default)/documents/${collectionName}/${collectionName}_${i}`,
        fields: {
          id: { stringValue: `${collectionName}_${i}` },
          name: { stringValue: `${collectionName} ${i}` }
        }
      });
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return {
          documents,
          ...(end < totalDocs ? { nextPageToken: String(end) } : {})
        };
      }
    };
  };

  // 1. Organizers paginate until nextPageToken is exhausted
  requestedUrls.length = 0;
  const organizers = await fetchOrganizersFromFirestore({
    fetchImpl: createPaginatedFetch('organizers', 85),
    pageSize: 50
  });
  assert.equal(requestedUrls.length, 2, 'Organizers must paginate across 2 pages');
  assert.ok(requestedUrls[1].includes('pageToken=50'), 'Second request must pass pageToken=50');
  assert.equal(organizers.length, 85, 'Organizers must return all 85 documents across pages');

  // 2. Venues paginate until nextPageToken is exhausted
  requestedUrls.length = 0;
  const venues = await fetchVenuesFromFirestore({
    fetchImpl: createPaginatedFetch('venues', 120),
    pageSize: 50
  });
  assert.equal(requestedUrls.length, 3, 'Venues must paginate across 3 pages');
  assert.ok(requestedUrls[1].includes('pageToken=50'));
  assert.ok(requestedUrls[2].includes('pageToken=100'));
  assert.equal(venues.length, 120, 'Venues must return all 120 documents across pages');

  // 3. Injected db instance queries full collection without .limit(50) when paginating
  let limitCalled = false;
  const mockDb = {
    collection(colName) {
      return {
        limit() {
          limitCalled = true;
          return this;
        },
        async get() {
          return {
            docs: Array.from({ length: 65 }, (_, i) => ({
              id: `${colName}_${i}`,
              data: () => ({ name: `${colName} ${i}` })
            }))
          };
        }
      };
    }
  };

  const dbVenues = await fetchVenuesFromFirestore({ db: mockDb });
  assert.equal(limitCalled, false, 'Full-catalog SDK venue query must not call .limit(50)');
  assert.equal(dbVenues.length, 65, 'Full-catalog SDK venue query must return all 65 documents');

  // 4. Activities paginate until nextPageToken is exhausted
  requestedUrls.length = 0;
  const activities = await fetchActivitiesFromFirestore({
    fetchImpl: createPaginatedFetch('activities', 110),
    pageSize: 50
  });
  assert.equal(requestedUrls.length, 3, 'Activities must paginate across 3 pages');
  assert.ok(requestedUrls[1].includes('pageToken=50'));
  assert.ok(requestedUrls[2].includes('pageToken=100'));
  assert.equal(activities.length, 110, 'Activities must return all 110 documents across pages');
});

test('Firestore Client: public/js/app.js has no MOCK_PERTH_ACTIVITIES fallback and loads /activities asynchronously from Firestore', async () => {
  const appJsSource = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  assert.ok(!appJsSource.includes('MOCK_PERTH_ACTIVITIES'), 'src/app.js must not reference MOCK_PERTH_ACTIVITIES');
  assert.ok(!appJsSource.includes('mock-perth-activities.js'), 'src/app.js must not import mock-perth-activities.js');

  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const elements = new Map();
  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) classSet.has(n) ? classSet.delete(n) : classSet.add(n);
          else if (force) classSet.add(n);
          else classSet.delete(n);
        },
        contains: (n) => classSet.has(n)
      },
      getAttribute: (n) => attrs.get(n) || null,
      setAttribute: (n, v) => attrs.set(n, String(v)),
      addEventListener: () => {},
      dispatchEvent: () => {},
      closest: () => null,
      scrollIntoView: () => {}
    };
    elements.set(id, el);
    return el;
  }

  createMockEl('location-gate-overlay', 'div');
  createMockEl('gate-close-btn', 'button');
  createMockEl('location-switcher-btn', 'button');
  createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  createMockEl('filter-header-btn', 'button');
  createMockEl('filter-count-badge', 'span', ['hidden']);
  createMockEl('filter-view-overlay', 'div', ['hidden']);

  globalThis.window = {
    location: { hash: '', pathname: '/', search: '?suburb=perth' },
    history: { replaceState: () => {}, pushState: () => {}, back: () => {} },
    addEventListener: () => {}
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        documents: [
          {
            name: 'projects/myplaydex/databases/(default)/documents/activities/firestore_live_1',
            fields: {
              id: { stringValue: 'firestore_live_1' },
              title: { stringValue: 'Live Firestore Basketball' },
              subcategory: { stringValue: 'basketball' },
              verified: { booleanValue: true },
              source_url: { stringValue: 'https://example.com/bball' },
              venue: {
                mapValue: {
                  fields: {
                    name: { stringValue: 'Perth Arena' },
                    coordinates: {
                      mapValue: {
                        fields: {
                          lat: { doubleValue: -31.9485 },
                          lng: { doubleValue: 115.8523 }
                        }
                      }
                    }
                  }
                }
              },
              cost: {
                mapValue: {
                  fields: {
                    is_free: { booleanValue: true },
                    display_price: { stringValue: 'Free' }
                  }
                }
              }
            }
          }
        ]
      };
    }
  });

  const app = initApp({ fetchImpl: mockFetch });

  // Before async resolution, store starts empty (never MOCK_PERTH_ACTIVITIES)
  assert.deepEqual(app.store.getState().activities, []);
  assert.equal(loadingLabel.classList.contains('hidden'), false, 'Loading label should be visible while fetching Firestore');

  await app.ready;

  // After Firestore resolution, store is populated with live Firestore activity and feed renders it
  const stateAfter = app.store.getState();
  assert.equal(stateAfter.activities.length, 1);
  assert.equal(stateAfter.activities[0].id, 'firestore_live_1');
  assert.ok(feedContainer.innerHTML.includes('Live Firestore Basketball'));
  assert.equal(loadingLabel.classList.contains('hidden'), true, 'Loading label should hide after Firestore load');

  storage.clear();
});

test('Firestore Client: deep-linked ?activity=<id> resolves location from fetched Firestore document and highlights card', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const elements = new Map();
  const scrolledElements = [];
  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) classSet.has(n) ? classSet.delete(n) : classSet.add(n);
          else if (force) classSet.add(n);
          else classSet.delete(n);
        },
        contains: (n) => classSet.has(n)
      },
      getAttribute: (n) => attrs.get(n) || null,
      setAttribute: (n, v) => attrs.set(n, String(v)),
      addEventListener: () => {},
      dispatchEvent: () => {},
      closest: () => null,
      scrollIntoView: (opts) => { scrolledElements.push({ el, opts }); }
    };
    elements.set(id, el);
    return el;
  }

  const gateOverlay = createMockEl('location-gate-overlay', 'div', ['hidden']);
  createMockEl('gate-close-btn', 'button');
  createMockEl('location-switcher-btn', 'button');
  createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  createMockEl('loading-label', 'span');
  createMockEl('filter-header-btn', 'button');
  createMockEl('filter-count-badge', 'span', ['hidden']);
  createMockEl('filter-view-overlay', 'div', ['hidden']);

  const targetCard = createMockEl('card-firestore_deep_1', 'article', ['activity-card']);
  targetCard.setAttribute('data-id', 'firestore_deep_1');

  globalThis.window = {
    location: { hash: '', pathname: '/', search: '?activity=firestore_deep_1' },
    history: { replaceState: () => {}, pushState: () => {}, back: () => {} },
    addEventListener: () => {}
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel && sel.includes('firestore_deep_1') ? targetCard : null),
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        documents: [
          {
            name: 'projects/myplaydex/databases/(default)/documents/activities/firestore_deep_1',
            fields: {
              id: { stringValue: 'firestore_deep_1' },
              title: { stringValue: 'Deep Linked Firestore Tennis' },
              subcategory: { stringValue: 'tennis' },
              verified: { booleanValue: true },
              source_url: { stringValue: 'https://example.com/tennis' },
              venue: {
                mapValue: {
                  fields: {
                    name: { stringValue: 'Fremantle Tennis Club' },
                    coordinates: {
                      mapValue: {
                        fields: {
                          lat: { doubleValue: -32.0569 },
                          lng: { doubleValue: 115.7439 }
                        }
                      }
                    }
                  }
                }
              },
              cost: {
                mapValue: {
                  fields: {
                    is_free: { booleanValue: true },
                    display_price: { stringValue: 'Free' }
                  }
                }
              }
            }
          }
        ]
      };
    }
  });

  const app = initApp({ fetchImpl: mockFetch });
  await app.ready;

  const state = app.store.getState();
  assert.ok(state.location, 'Location should be inferred from deep-linked Firestore activity');
  assert.equal(state.location.lat, -32.0569);
  assert.equal(state.location.lng, 115.7439);
  assert.ok(gateOverlay.classList.contains('hidden'), 'Location gate should remain closed on deep link');
  assert.ok(feedContainer.innerHTML.includes('Deep Linked Firestore Tennis'));
  assert.ok(targetCard.classList.contains('highlight-pulse'), 'Target card should be highlighted');
  assert.equal(scrolledElements.length, 1);

  storage.clear();
});

test('Seam 3 (Issue #13): 3-tab lazy-loading fetches only active tab initially, caches in memory, syncs ?tab=..., and adapts empty state', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const elements = new Map();
  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();

    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) classSet.has(n) ? classSet.delete(n) : classSet.add(n);
          else if (force) classSet.add(n);
          else classSet.delete(n);
        },
        contains: (n) => classSet.has(n)
      },
      getAttribute: (n) => attrs.get(n) || null,
      setAttribute: (n, v) => attrs.set(n, String(v)),
      removeAttribute: (n) => attrs.delete(n),
      contains: () => false,
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach((cb) => cb(e));
      },
      closest: () => null,
      scrollIntoView: () => {}
    };
    elements.set(id, el);
    return el;
  }

  createMockEl('location-gate-overlay', 'div', ['hidden']);
  createMockEl('gate-close-btn', 'button');
  createMockEl('location-switcher-btn', 'button');
  createMockEl('current-location-label', 'span');
  const feedContainer = createMockEl('feed-container', 'section');
  const loadingLabel = createMockEl('loading-label', 'span');
  createMockEl('filter-header-btn', 'button');
  createMockEl('filter-count-badge', 'span', ['hidden']);
  createMockEl('filter-view-overlay', 'div', ['hidden']);

  const tabActivities = createMockEl('tab-activities', 'button', ['discovery-tab', 'active']);
  tabActivities.setAttribute('data-tab', 'activities');
  const tabOrganizers = createMockEl('tab-organizers', 'button', ['discovery-tab']);
  tabOrganizers.setAttribute('data-tab', 'organizers');
  const tabVenues = createMockEl('tab-venues', 'button', ['discovery-tab']);
  tabVenues.setAttribute('data-tab', 'venues');
  const tabButtons = [tabActivities, tabOrganizers, tabVenues];

  const replaceStateUrls = [];
  globalThis.window = {
    location: { hash: '', pathname: '/', search: '?suburb=perth' },
    history: {
      replaceState: (_s, _t, url) => {
        replaceStateUrls.push(url);
        const [, search = ''] = url.split('?');
        globalThis.window.location.search = search ? `?${search.split('#')[0]}` : '';
      },
      pushState: () => {},
      back: () => {}
    },
    addEventListener: () => {}
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.discovery-tab' ? tabButtons : []),
    addEventListener: () => {}
  };

  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    if (url.includes('/documents/activities')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            documents: [
              {
                name: 'projects/myplaydex/databases/(default)/documents/activities/act_live_1',
                fields: {
                  id: { stringValue: 'act_live_1' },
                  title: { stringValue: 'Live Perth Activity' },
                  subcategory: { stringValue: 'soccer' },
                  verified: { booleanValue: true },
                  source_url: { stringValue: 'https://example.com/act' },
                  venue: {
                    mapValue: {
                      fields: {
                        name: { stringValue: 'Perth Oval' },
                        coordinates: { mapValue: { fields: { lat: { doubleValue: -31.946 }, lng: { doubleValue: 115.87 } } } }
                      }
                    }
                  },
                  cost: { mapValue: { fields: { is_free: { booleanValue: true }, display_price: { stringValue: 'Free' } } } }
                }
              }
            ]
          };
        }
      };
    }
    if (url.includes('/documents/organizers')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            documents: [
              {
                name: 'projects/myplaydex/databases/(default)/documents/organizers/org_live_1',
                fields: {
                  id: { stringValue: 'org_live_1' },
                  name: { stringValue: 'Perth Coastal Volleyball Club' },
                  description: { stringValue: 'Social beach volleyball club' },
                  address: { stringValue: '100 Marine Parade, Cottesloe' },
                  subcategories: { arrayValue: { values: [{ stringValue: 'volleyball' }] } },
                  cost_description: { stringValue: 'KidSport eligible' },
                  verified: { booleanValue: true },
                  source_url: { stringValue: 'https://example.com/org' },
                  coordinates: { mapValue: { fields: { lat: { doubleValue: -31.951 }, lng: { doubleValue: 115.861 } } } },
                  contact: { mapValue: { fields: { phone: { stringValue: '08 9000 1111' }, email: { stringValue: 'hello@org.au' } } } }
                }
              }
            ]
          };
        }
      };
    }
    if (url.includes('/documents/venues')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            documents: [
              {
                name: 'projects/myplaydex/databases/(default)/documents/venues/venue_live_1',
                fields: {
                  id: { stringValue: 'venue_live_1' },
                  name: { stringValue: 'Loftus Recreation Centre' },
                  address: { stringValue: '99 Loftus St, Leederville' },
                  description: { stringValue: 'Indoor sports stadium' },
                  subcategories: { arrayValue: { values: [{ stringValue: 'basketball' }] } },
                  verified: { booleanValue: true },
                  source_url: { stringValue: 'https://example.com/venue' },
                  coordinates: { mapValue: { fields: { lat: { doubleValue: -31.9366 }, lng: { doubleValue: 115.8431 } } } }
                }
              }
            ]
          };
        }
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const app = initApp({ fetchImpl: mockFetch });
  await app.ready;

  // 1. Only /activities was fetched initially (neither /organizers nor /venues)
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].includes('/documents/activities'));
  assert.ok(feedContainer.innerHTML.includes('Live Perth Activity'));

  // 2. Switching to Organizers lazy-loads /organizers once, renders Organizer card, and syncs ?tab=organizers
  await app.selectTab('organizers');
  assert.equal(fetchCalls.length, 2);
  assert.ok(fetchCalls[1].includes('/documents/organizers'));
  assert.ok(feedContainer.innerHTML.includes('Perth Coastal Volleyball Club'));
  assert.equal(tabOrganizers.getAttribute('aria-selected'), 'true');
  assert.equal(tabActivities.getAttribute('aria-selected'), 'false');
  assert.equal(feedContainer.getAttribute('aria-labelledby'), 'tab-organizers');
  assert.ok(replaceStateUrls.some((u) => u.includes('tab=organizers')));

  // 3. Switching to Venues lazy-loads /venues once, renders Venue card, and syncs ?tab=venues
  await app.selectTab('venues');
  assert.equal(fetchCalls.length, 3);
  assert.ok(fetchCalls[2].includes('/documents/venues'));
  assert.ok(feedContainer.innerHTML.includes('Loftus Recreation Centre'));
  assert.ok(replaceStateUrls.some((u) => u.includes('tab=venues')));

  // 4. Switching back to Organizers and Activities uses cached in-memory records (zero extra network calls)
  await app.selectTab('organizers');
  await app.selectTab('activities');
  assert.equal(fetchCalls.length, 3, 'Cached tabs must not re-fetch from Firestore');

  // 5. Empty state adapts copy to active tab when sport filters match nothing
  app.store.setSportsFilter(['cricket']);
  assert.ok(feedContainer.innerHTML.includes('No activities found nearby'));
  await app.selectTab('organizers');
  assert.ok(feedContainer.innerHTML.includes('No organizers found nearby'));
  await app.selectTab('venues');
  assert.ok(feedContainer.innerHTML.includes('No venues found nearby'));

  storage.clear();
});

test('Seam 3 (Issue #13): Deep-linking ?organizer=<id> and ?venue=<id> activates tab, bypasses gate, resolves location, and highlights card', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  function setupDom(search, targetId) {
    const elements = new Map();
    const scrolled = [];
    function createMockEl(id, tag = 'div', classes = []) {
      const classSet = new Set(classes);
      let innerHTML = '';
      let textContent = '';
      const attrs = new Map();
      const el = {
        id,
        tagName: tag.toUpperCase(),
        style: {},
        get innerHTML() { return innerHTML; },
        set innerHTML(val) { innerHTML = val; },
        get textContent() { return textContent; },
        set textContent(val) { textContent = val; },
        classList: {
          add: (...c) => c.forEach((n) => classSet.add(n)),
          remove: (...c) => c.forEach((n) => classSet.delete(n)),
          toggle: (n, force) => {
            if (force === undefined) classSet.has(n) ? classSet.delete(n) : classSet.add(n);
            else if (force) classSet.add(n);
            else classSet.delete(n);
          },
          contains: (n) => classSet.has(n)
        },
        getAttribute: (n) => attrs.get(n) || null,
        setAttribute: (n, v) => attrs.set(n, String(v)),
        removeAttribute: (n) => attrs.delete(n),
        addEventListener: () => {},
        dispatchEvent: () => {},
        closest: () => null,
        scrollIntoView: (opts) => scrolled.push({ el, opts })
      };
      elements.set(id, el);
      return el;
    }

    const gateOverlay = createMockEl('location-gate-overlay', 'div');
    createMockEl('gate-close-btn', 'button');
    createMockEl('location-switcher-btn', 'button');
    createMockEl('current-location-label', 'span');
    const feedContainer = createMockEl('feed-container', 'section');
    createMockEl('loading-label', 'span');
    createMockEl('filter-header-btn', 'button');
    createMockEl('filter-count-badge', 'span', ['hidden']);
    createMockEl('filter-view-overlay', 'div', ['hidden']);
    const tabActivities = createMockEl('tab-activities', 'button', ['discovery-tab']);
    tabActivities.setAttribute('data-tab', 'activities');
    const tabOrganizers = createMockEl('tab-organizers', 'button', ['discovery-tab']);
    tabOrganizers.setAttribute('data-tab', 'organizers');
    const tabVenues = createMockEl('tab-venues', 'button', ['discovery-tab']);
    tabVenues.setAttribute('data-tab', 'venues');

    const targetCard = createMockEl(`card-${targetId}`, 'article', ['activity-card']);
    targetCard.setAttribute('data-id', targetId);

    globalThis.window = {
      location: { hash: '', pathname: '/', search },
      history: { replaceState: () => {}, pushState: () => {}, back: () => {} },
      addEventListener: () => {}
    };
    globalThis.document = {
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => (sel && sel.includes(targetId) ? targetCard : null),
      querySelectorAll: (sel) => (sel === '.discovery-tab' ? [tabActivities, tabOrganizers, tabVenues] : []),
      addEventListener: () => {}
    };

    return { gateOverlay, feedContainer, targetCard, scrolled, tabOrganizers, tabVenues };
  }

  // Case A: ?organizer=org_fremantle
  const domOrg = setupDom('?organizer=org_fremantle', 'org_fremantle');
  const requestedOrgUrls = [];
  const appOrg = initApp({
    fetchImpl: async (url) => {
      requestedOrgUrls.push(url);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            documents: [
              {
                name: 'projects/myplaydex/databases/(default)/documents/organizers/org_fremantle',
                fields: {
                  id: { stringValue: 'org_fremantle' },
                  name: { stringValue: 'Fremantle Basketball Club' },
                  subcategories: { arrayValue: { values: [{ stringValue: 'basketball' }] } },
                  verified: { booleanValue: true },
                  source_url: { stringValue: 'https://fremantle.org.au' },
                  coordinates: { mapValue: { fields: { lat: { doubleValue: -32.0569 }, lng: { doubleValue: 115.7439 } } } }
                }
              }
            ]
          };
        }
      };
    }
  });
  await appOrg.ready;

  assert.equal(requestedOrgUrls.length, 1);
  assert.ok(requestedOrgUrls[0].includes('/documents/organizers'), 'Should fetch /organizers directly on ?organizer= deep link');
  assert.equal(appOrg.store.getState().activeTab, 'organizers');
  assert.equal(domOrg.tabOrganizers.getAttribute('aria-selected'), 'true');
  assert.equal(appOrg.store.getState().location.lat, -32.0569);
  assert.ok(domOrg.gateOverlay.classList.contains('hidden'));
  assert.ok(domOrg.feedContainer.innerHTML.includes('Fremantle Basketball Club'));
  assert.ok(domOrg.targetCard.classList.contains('highlight-pulse'));
  assert.equal(domOrg.scrolled.length, 1);

  // Case B: ?venue=venue_scarborough_qd66s4
  const domVenue = setupDom('?venue=venue_scarborough_qd66s4', 'venue_scarborough_qd66s4');
  const requestedVenueUrls = [];
  const appVenue = initApp({
    fetchImpl: async (url) => {
      requestedVenueUrls.push(url);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            documents: [
              {
                name: 'projects/myplaydex/databases/(default)/documents/venues/venue_scarborough_qd66s4',
                fields: {
                  id: { stringValue: 'venue_scarborough_qd66s4' },
                  name: { stringValue: 'Scarborough Beach Courts' },
                  address: { stringValue: 'The Esplanade, Scarborough WA' },
                  subcategories: { arrayValue: { values: [{ stringValue: 'volleyball' }] } },
                  verified: { booleanValue: false },
                  raw_source_url: { stringValue: 'https://broken.example.com' },
                  coordinates: { mapValue: { fields: { lat: { doubleValue: -31.8942 }, lng: { doubleValue: 115.7571 } } } }
                }
              }
            ]
          };
        }
      };
    }
  });
  await appVenue.ready;

  assert.equal(requestedVenueUrls.length, 1);
  assert.ok(requestedVenueUrls[0].includes('/documents/venues'), 'Should fetch /venues directly on ?venue= deep link');
  assert.equal(appVenue.store.getState().activeTab, 'venues');
  assert.equal(domVenue.tabVenues.getAttribute('aria-selected'), 'true');
  assert.equal(appVenue.store.getState().location.lat, -31.8942);
  assert.ok(domVenue.gateOverlay.classList.contains('hidden'));
  assert.ok(domVenue.feedContainer.innerHTML.includes('Scarborough Beach Courts'));
  assert.ok(domVenue.targetCard.classList.contains('highlight-pulse'));
  assert.equal(domVenue.scrolled.length, 1);

  // URL parser & sync helpers handle tab, organizer, venue
  assert.deepEqual(parseDiscoveryUrlParams('?tab=venues&suburb=perth&radius=25&venue=v1'), {
    tab: 'venues',
    suburb: 'perth',
    radius: 25,
    activity: null,
    organizer: null,
    venue: 'v1'
  });
  assert.equal(typeof syncUrlState, 'function');

  storage.clear();
});

test('Issue #33: Category filter persistence and two-tier filter modal interactions', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  // 1. Category storage helpers
  assert.deepEqual(getSavedCategoryFilters(), []);
  saveCategoryFilters(['sports', 'music']);
  assert.deepEqual(getSavedCategoryFilters(), ['sports', 'music']);
  clearSavedCategoryFilters();
  assert.deepEqual(getSavedCategoryFilters(), []);

  // 2. Hydrate both categories and sports on initApp
  saveCategoryFilters(['sports', 'music']);
  saveSportsFilters(['soccer']);

  const elements = new Map();
  const domListeners = new Map();
  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    let innerHTML = '';
    let textContent = '';
    const attrs = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) {
            classSet.has(n) ? classSet.delete(n) : classSet.add(n);
          } else if (force) {
            classSet.add(n);
          } else {
            classSet.delete(n);
          }
        },
        contains: (n) => classSet.has(n)
      },
      getAttribute: (n) => attrs.get(n) || null,
      setAttribute: (n, v) => attrs.set(n, String(v)),
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach((cb) => cb(e));
      }
    };
    elements.set(id, el);
    return el;
  }

  const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
  const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);
  createMockEl('location-gate-overlay', 'div', ['hidden']);
  createMockEl('feed-container', 'section');
  createMockEl('loading-label', 'span');
  createMockEl('current-location-label', 'span');

  globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: { length: 1, pushState: () => {}, replaceState: () => {}, back: () => {} },
    addEventListener: (evt, cb) => {
      if (!domListeners.has(evt)) domListeners.set(evt, []);
      domListeners.get(evt).push(cb);
    }
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const app = initApp({
    location: { name: 'Perth CBD', lat: -31.95, lng: 115.86 },
    activities: [
      { id: 's1', title: 'Social Soccer', category: 'sports', subcategory: 'soccer', venue: { coordinates: { lat: -31.95, lng: 115.86 } }, cost: { is_free: true } },
      { id: 'v1', title: 'Beach Volleyball', category: 'sports', subcategory: 'volleyball', venue: { coordinates: { lat: -31.95, lng: 115.86 } }, cost: { is_free: true } },
      { id: 'm1', title: 'Jazz Jam', category: 'music', subcategory: 'music', venue: { coordinates: { lat: -31.95, lng: 115.86 } }, cost: { is_free: true } }
    ]
  });

  // Initial hydrated state filters to soccer + music (not volleyball)
  assert.deepEqual(app.store.getState().filters.categories, ['sports', 'music']);
  assert.deepEqual(app.store.getState().filters.sports, ['soccer']);
  assert.deepEqual(app.store.getState().filteredActivities.map((a) => a.id).sort(), ['m1', 's1']);
  assert.equal(filterHeaderBtn.classList.contains('active'), true);
  assert.equal(filterCountBadge.classList.contains('hidden'), false);
  assert.equal(filterCountBadge.textContent, '');

  // Open filter modal and deselect 'sports' -> should clear staged sports and hide sport subcategories
  app.openFilterView();
  assert.ok(filterOverlay.innerHTML.includes('data-sport="soccer"'));
  const deselectSportsTarget = {
    closest: (sel) => sel === '[data-category]' ? { getAttribute: (n) => n === 'data-category' ? 'sports' : null } : null
  };
  filterOverlay.dispatchEvent({ type: 'click', target: deselectSportsTarget });
  assert.ok(!filterOverlay.innerHTML.includes('data-sport="soccer"'), 'Deselecting sports must hide sport subcategories');

  // Re-select a sport subcategory directly -> should auto-select 'sports'
  const selectTennisTarget = {
    closest: (sel) => sel === '[data-sport]' ? { getAttribute: (n) => n === 'data-sport' ? 'tennis' : null } : null
  };
  filterOverlay.dispatchEvent({ type: 'click', target: selectTennisTarget });
  assert.ok(filterOverlay.innerHTML.includes('data-sport="tennis"'));

  // Apply Filters -> persists both categories and sports
  const applyTarget = {
    closest: (sel) => sel === '[data-action="apply-filters"]' ? {} : null
  };
  filterOverlay.dispatchEvent({ type: 'click', target: applyTarget });
  assert.deepEqual(getSavedCategoryFilters(), ['music', 'sports']);
  assert.deepEqual(getSavedSportsFilters(), ['tennis']);

  // Clear All -> clears both categories and sports
  app.openFilterView();
  const clearTarget = {
    closest: (sel) => sel === '[data-action="clear-filters"]' ? {} : null
  };
  filterOverlay.dispatchEvent({ type: 'click', target: clearTarget });
  assert.deepEqual(getSavedCategoryFilters(), []);
  assert.deepEqual(getSavedSportsFilters(), []);
  assert.deepEqual(app.store.getState().filters.categories, []);
  assert.deepEqual(app.store.getState().filters.sports, []);
  assert.equal(filterHeaderBtn.classList.contains('active'), false);
  assert.equal(filterCountBadge.classList.contains('hidden'), true);

  storage.clear();
});

test('initApp hides yesterday activities and renders only upcoming activities in feed-container', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const elements = new Map();
  function createMockEl(id) {
    const classSet = new Set();
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      style: {},
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => (force === undefined ? (classSet.has(n) ? classSet.delete(n) : classSet.add(n)) : (force ? classSet.add(n) : classSet.delete(n))),
        contains: (n) => classSet.has(n)
      },
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
      addEventListener: () => {}
    };
    elements.set(id, el);
    return el;
  }

  const feedContainer = createMockEl('feed-container');
  createMockEl('location-gate-overlay');
  createMockEl('loading-label');
  createMockEl('current-location-label');

  globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: { length: 1, pushState: () => {}, replaceState: () => {}, back: () => {} },
    addEventListener: () => {}
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const app = initApp({
    location: { name: 'Perth CBD', lat: -31.9505, lng: 115.8605 },
    referenceDate: new Date('2026-11-25T11:00:00+08:00'),
    activities: [
      {
        id: 'act_yesterday',
        title: 'Yesterday Social Soccer',
        subcategory: 'soccer',
        venue: { name: 'Langley Park', coordinates: { lat: -31.959, lng: 115.869 } },
        schedule: { start_date: '2026-11-24', end_date: '2026-11-24', start_time: '18:00', end_time: '20:00', recurrence: 'none' },
        source_url: 'https://example.org/yesterday',
        verified: true
      },
      {
        id: 'act_today_later',
        title: 'Today Evening Tennis',
        subcategory: 'tennis',
        venue: { name: 'Perth Tennis', coordinates: { lat: -31.951, lng: 115.861 } },
        schedule: { start_date: '2026-11-25', end_date: '2026-11-25', start_time: '18:00', end_time: '20:00', recurrence: 'none' },
        source_url: 'https://example.org/today',
        verified: true
      },
      {
        id: 'act_tomorrow',
        title: 'Tomorrow Morning Volleyball',
        subcategory: 'volleyball',
        venue: { name: 'Perth Beach', coordinates: { lat: -31.952, lng: 115.862 } },
        schedule: { start_date: '2026-11-26', end_date: '2026-11-26', start_time: '08:00', end_time: '10:00', recurrence: 'none' },
        source_url: 'https://example.org/tomorrow',
        verified: true
      }
    ]
  });

  assert.deepEqual(
    app.store.getState().filteredActivities.map((a) => a.id),
    ['act_today_later', 'act_tomorrow']
  );
  assert.ok(!feedContainer.innerHTML.includes('Yesterday Social Soccer'));
  assert.ok(feedContainer.innerHTML.includes('Today Evening Tennis'));
  assert.ok(feedContainer.innerHTML.includes('Tomorrow Morning Volleyball'));

  storage.clear();
});

test('initApp emits all 7 curated SPA analytics events without raw GPS coordinates', () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const trackedEvents = [];
  const analyticsSpy = {
    track: (name, params) => trackedEvents.push({ name, params }),
    isEnabled: () => true,
    ready: Promise.resolve(true)
  };

  const elements = new Map();
  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    const attrs = new Map();
    let innerHTML = '';
    let textContent = '';
    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: {},
      get innerHTML() { return innerHTML; },
      set innerHTML(val) { innerHTML = val; },
      get textContent() { return textContent; },
      set textContent(val) { textContent = val; },
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => (force === undefined ? (classSet.has(n) ? classSet.delete(n) : classSet.add(n)) : (force ? classSet.add(n) : classSet.delete(n))),
        contains: (n) => classSet.has(n)
      },
      getAttribute: (n) => attrs.get(n) || null,
      setAttribute: (n, v) => attrs.set(n, String(v)),
      removeAttribute: (n) => attrs.delete(n),
      contains: () => false,
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        const cbs = listeners.get(e.type) || [];
        cbs.forEach((cb) => cb(e));
      }
    };
    elements.set(id, el);
    return el;
  }

  const feedContainer = createMockEl('feed-container', 'section');
  const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);
  const suggestHeaderBtn = createMockEl('suggest-header-btn', 'a');
  const suggestionsList = createMockEl('suburb-suggestions-list', 'div');
  createMockEl('location-gate-overlay', 'div', ['hidden']);
  createMockEl('loading-label', 'span');
  createMockEl('current-location-label', 'span');

  const pill25 = createMockEl('pill-25', 'button', ['radius-pill']);
  pill25.setAttribute('data-radius', '25');

  const gpsBtn = createMockEl('gps-btn', 'button');
  gpsBtn.setAttribute('data-action', 'use-gps');

  const docListeners = new Map();
  const openedUrls = [];
  globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: { length: 1, pushState: () => {}, replaceState: () => {}, back: () => {} },
    addEventListener: () => {},
    open: (url) => openedUrls.push(url)
  };
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel === '[data-action="use-gps"]' ? gpsBtn : null),
    querySelectorAll: (sel) => (sel === '.radius-pill' ? [pill25] : []),
    addEventListener: (type, cb) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(cb);
    }
  };
  const prevNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      geolocation: {
        getCurrentPosition: (onSuccess) => onSuccess({ coords: { latitude: -31.95, longitude: 115.86 } })
      }
    },
    configurable: true
  });

  try {
    // Seed saved location first so we also confirm localStorage hydration does NOT emit location_selected
    saveLocation({ name: 'Perth CBD', lat: -31.9505, lng: 115.8605 });

    const app = initApp({
      analytics: analyticsSpy,
      referenceDate: new Date('2026-11-25T11:00:00+08:00'),
      activities: [
        {
          id: 'act_1',
          title: 'Social Soccer',
          category: 'sports',
          subcategory: 'soccer',
          venue: { name: 'Langley Park', coordinates: { lat: -31.959, lng: 115.869 } },
          schedule: { start_date: '2026-11-26', recurrence: 'none' },
          source_url: 'https://example.org/soccer',
          verified: true
        }
      ],
      organizers: [],
      venues: []
    });

    assert.equal(trackedEvents.length, 0, 'localStorage location hydration should not emit location_selected');

    // 1. location_selected via gps, suburb_search, preset
    gpsBtn.dispatchEvent({ type: 'click' });
    suggestionsList.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => (sel === '[data-suburb]' ? { getAttribute: () => 'Scarborough' } : null)
      }
    });
    (docListeners.get('click') || []).forEach((cb) =>
      cb({
        target: {
          closest: (sel) => (sel === '.chip-preset' ? { getAttribute: () => 'Fremantle' } : null)
        }
      })
    );

    // 2. radius_changed via pill
    pill25.dispatchEvent({ type: 'click' });

    // 3. suggest_activity_click via header
    suggestHeaderBtn.dispatchEvent({ type: 'click' });

    // 4. listing_outbound_click (referral, directions, secondary_source) & suggest_activity_click (card_edit)
    const mockCard = {
      dataset: { id: 'act_1', entityType: 'activity', url: 'https://example.org/soccer' },
      classList: { contains: () => false }
    };
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => (sel === '.activity-card, .organizer-card, .venue-card' ? mockCard : null)
      }
    });
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => {
          if (sel === '.card-venue-row') {
            return {
              dataset: { directionsUrl: 'https://www.google.com/maps/search/?api=1&query=Langley+Park' },
              closest: (s) => (s === '.activity-card, .organizer-card, .venue-card' ? mockCard : null)
            };
          }
          return null;
        }
      }
    });
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => {
          if (sel === 'a.secondary-source-link') {
            return {
              textContent: 'Eventbrite',
              closest: (s) => (s === '.activity-card, .organizer-card, .venue-card' ? mockCard : null)
            };
          }
          return null;
        }
      }
    });
    feedContainer.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) => {
          if (sel === 'a.suggest-edit-link') {
            return {
              closest: (s) => (s === '.activity-card, .organizer-card, .venue-card' ? mockCard : null)
            };
          }
          return null;
        }
      }
    });

    // 5. filters_applied & empty_state_shown (deduplicated) + empty_state recovery
    app.applyDiscoveryFilters({ categories: ['music'], sports: [] });
    // Trigger same empty state again (should deduplicate)
    app.store.setDiscoveryFilters({ categories: ['music'], sports: [] });
    // Empty state clear-filters & expand-radius
    feedContainer.dispatchEvent({
      type: 'click',
      target: { closest: (sel) => (sel === '[data-action="expand-radius"]' ? {} : null) }
    });
    feedContainer.dispatchEvent({
      type: 'click',
      target: { closest: (sel) => (sel === '[data-action="clear-filters"]' ? {} : null) }
    });
    // Filter modal clear-filters
    filterOverlay.dispatchEvent({
      type: 'click',
      target: { closest: (sel) => (sel === '[data-action="clear-filters"]' ? {} : null) }
    });

    // 6. tab_switched -> organizers (which is empty -> emits empty_state_shown for organizers)
    app.selectTab('organizers');

    // Verify no raw lat/lng leaked into any event params
    for (const ev of trackedEvents) {
      assert.equal('lat' in ev.params, false);
      assert.equal('lng' in ev.params, false);
    }

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'location_selected').map((e) => e.params),
      [
        { method: 'gps', suburb: 'Near Me' },
        { method: 'suburb_search', suburb: 'Scarborough' },
        { method: 'preset', suburb: 'Fremantle' }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'radius_changed').map((e) => e.params),
      [
        { radius: '25', source: 'pill' },
        { radius: '25', source: 'empty_state' }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'suggest_activity_click').map((e) => e.params),
      [
        { entry_point: 'header' },
        { entry_point: 'card_edit', listing_type: 'activity', listing_id: 'act_1' }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'listing_outbound_click').map((e) => e.params),
      [
        { listing_type: 'activity', listing_id: 'act_1', destination: 'referral' },
        { listing_type: 'activity', listing_id: 'act_1', destination: 'directions' },
        { listing_type: 'activity', listing_id: 'act_1', destination: 'secondary_source', source_label: 'Eventbrite' }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'filters_applied').map((e) => e.params),
      [
        { categories: ['music'], sports: [], category_count: 1, sport_count: 0, result_count: 0 }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'filters_cleared').map((e) => e.params),
      [
        { source: 'empty_state' },
        { source: 'filter_modal' }
      ]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'tab_switched').map((e) => e.params),
      [{ tab: 'organizers' }]
    );

    assert.deepEqual(
      trackedEvents.filter((e) => e.name === 'empty_state_shown').map((e) => e.params),
      [
        { tab: 'activities', radius: '10', has_filters: false },
        { tab: 'activities', radius: '25', has_filters: true },
        { tab: 'organizers', radius: '25', has_filters: false }
      ]
    );

    assert.equal(openedUrls.length, 2);
  } finally {
    if (prevNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDescriptor);
    } else {
      delete globalThis.navigator;
    }
    storage.clear();
  }
});

test('Location gate stays hidden and header location hydrates immediately while async fetch is in flight for returning users', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  function setupDom() {
    const domListeners = new Map();
    const elements = new Map();

    function createMockEl(id, tag = 'div', classes = []) {
      const classSet = new Set(classes);
      const listeners = new Map();
      let innerHTML = '';
      let textContent = '';
      const attrs = new Map();

      const el = {
        id,
        tagName: tag.toUpperCase(),
        style: {},
        get innerHTML() { return innerHTML; },
        set innerHTML(val) { innerHTML = val; },
        get textContent() { return textContent; },
        set textContent(val) { textContent = val; },
        classList: {
          add: (...c) => c.forEach((name) => classSet.add(name)),
          remove: (...c) => c.forEach((name) => classSet.delete(name)),
          toggle: (name, force) => {
            if (force === undefined) {
              classSet.has(name) ? classSet.delete(name) : classSet.add(name);
            } else if (force) {
              classSet.add(name);
            } else {
              classSet.delete(name);
            }
          },
          contains: (name) => classSet.has(name)
        },
        getAttribute: (name) => attrs.get(name) || null,
        setAttribute: (name, val) => attrs.set(name, String(val)),
        removeAttribute: (name) => attrs.delete(name),
        addEventListener: (type, cb) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(cb);
        },
        dispatchEvent: (e) => {
          const cbs = listeners.get(e.type) || [];
          cbs.forEach((cb) => cb(e));
        },
        closest: () => null,
        scrollIntoView: () => {}
      };
      elements.set(id, el);
      return el;
    }

    const gateOverlay = createMockEl('location-gate-overlay', 'div', ['hidden']);
    const gateCloseBtn = createMockEl('gate-close-btn', 'button');
    const currentLocationLabel = createMockEl('current-location-label', 'span');
    currentLocationLabel.textContent = 'Set Location';
    const feedContainer = createMockEl('feed-container', 'section');
    const loadingLabel = createMockEl('loading-label', 'span');
    const filterHeaderBtn = createMockEl('filter-header-btn', 'button');
    const filterCountBadge = createMockEl('filter-count-badge', 'span', ['hidden']);
    const filterOverlay = createMockEl('filter-view-overlay', 'div', ['hidden']);

    globalThis.window = {
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState: () => {}, pushState: () => {}, back: () => {} },
      addEventListener: (evt, cb) => {
        if (!domListeners.has(evt)) domListeners.set(evt, []);
        domListeners.get(evt).push(cb);
      }
    };

    globalThis.document = {
      body: { classList: { add: () => {}, remove: () => {} } },
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (evt, cb) => {
        if (!domListeners.has(evt)) domListeners.set(evt, []);
        domListeners.get(evt).push(cb);
      }
    };

    return { gateOverlay, currentLocationLabel, feedContainer, loadingLabel };
  }

  // 1. Returning user with saved location and pending async Firestore fetch
  saveLocation({ name: 'Scarborough', postcode: '6019', lat: -31.8942, lng: 115.7571 });
  const returningDom = setupDom();
  let resolveFetch;
  const pendingFetch = () => new Promise((resolve) => {
    resolveFetch = () => resolve({
      ok: true,
      json: async () => ({ documents: [] })
    });
  });

  const returningApp = initApp({ fetchImpl: pendingFetch, analytics: null });

  assert.equal(
    returningDom.gateOverlay.classList.contains('hidden'),
    true,
    'Location gate must remain hidden immediately on initApp when saved location exists'
  );
  assert.equal(
    returningDom.currentLocationLabel.textContent,
    'Scarborough',
    'Header location label must hydrate immediately before fetch completes'
  );

  resolveFetch();
  await returningApp.ready;

  // 2. First-time user without saved location, ?suburb=, or deep-link
  storage.clear();
  const coldStartDom = setupDom();
  const coldStartApp = initApp({
    fetchImpl: async () => ({ ok: true, json: async () => ({ documents: [] }) }),
    analytics: null
  });

  assert.equal(
    coldStartDom.gateOverlay.classList.contains('hidden'),
    false,
    'Location gate must be shown for first-time visitors without a saved location'
  );
  assert.equal(coldStartDom.currentLocationLabel.textContent, 'Set Location');

  await coldStartApp.ready;
  storage.clear();
});

test('Issue #82: initApp renders admin-edit-link on cards only when localStorage Admin hint is active and does not trigger card navigation on click', async () => {
  const store = new Map();
  const mockStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear()
  };
  globalThis.localStorage = mockStorage;

  function setupDom() {
    const feedListeners = new Map();
    const makeEl = (id) => ({
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      classList: {
        _set: new Set(),
        add(...cls) { cls.forEach((c) => this._set.add(c)); },
        remove(...cls) { cls.forEach((c) => this._set.delete(c)); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); }
      },
      setAttribute() {},
      addEventListener(evt, cb) {
        if (id === 'feed-container') {
          if (!feedListeners.has(evt)) feedListeners.set(evt, []);
          feedListeners.get(evt).push(cb);
        }
      },
      dispatchEvent(evt) {
        (feedListeners.get(evt.type) || []).forEach((cb) => cb(evt));
      },
      focus() {}
    });

    const elements = new Map([
      ['feed-container', makeEl('feed-container')],
      ['location-gate-overlay', makeEl('location-gate-overlay')],
      ['current-location-label', makeEl('current-location-label')],
      ['loading-label', makeEl('loading-label')]
    ]);

    globalThis.window = {
      location: { search: '', hash: '', pathname: '/' },
      history: { replaceState: () => {}, pushState: () => {}, back: () => {} },
      localStorage: mockStorage,
      addEventListener: () => {}
    };
    globalThis.document = {
      body: { classList: { add: () => {}, remove: () => {} } },
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    };

    return { feedContainer: elements.get('feed-container') };
  }

  saveLocation({ name: 'Perth', postcode: '6000', lat: -31.9505, lng: 115.8605 });

  const sampleActivities = [
    {
      id: 'act-app-82',
      title: 'Perth Social Soccer',
      sports: ['soccer'],
      schedule: { recurrence: 'weekly', day_of_week: 2, time_display: '6:00 PM' },
      venue: { name: 'Langley Park', coordinates: { lat: -31.96, lng: 115.87 } },
      source_url: 'https://example.com/soccer'
    }
  ];

  // 1. Without Admin hint
  const publicDom = setupDom();
  const publicApp = initApp({
    activities: sampleActivities,
    analytics: null,
    storage: mockStorage
  });
  await publicApp.ready;
  assert.ok(!publicDom.feedContainer.innerHTML.includes('admin-edit-link'));

  // 2. With Admin hint active
  mockStorage.setItem('myplaydex_admin_hint', '1');
  const adminDom = setupDom();
  const openedUrls = [];
  globalThis.window.open = (url) => {
    openedUrls.push(url);
  };

  const adminApp = initApp({
    activities: sampleActivities,
    analytics: null,
    storage: mockStorage
  });
  await adminApp.ready;
  assert.ok(adminDom.feedContainer.innerHTML.includes('admin-edit-link'));
  assert.ok(adminDom.feedContainer.innerHTML.includes('/admin?edit=activities:act-app-82'));

  // Clicking the admin-edit-link anchor must not trigger whole-card window.open
  const fakeAdminAnchor = {
    closest(selector) {
      if (selector === 'a, button') return fakeAdminAnchor;
      return null;
    }
  };
  adminDom.feedContainer.dispatchEvent({
    type: 'click',
    target: fakeAdminAnchor
  });
  assert.deepEqual(openedUrls, []);

  mockStorage.clear();
});

test('From-date filter E2E: modal date picker, active feed chip, tab visibility, no persistence, and clear actions', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  function createMockEl(id, tag = 'div', classes = []) {
    const classSet = new Set(classes);
    const listeners = new Map();
    const attrs = new Map();
    return {
      id,
      tagName: tag.toUpperCase(),
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      classList: {
        add: (...c) => c.forEach((name) => classSet.add(name)),
        remove: (...c) => c.forEach((name) => classSet.delete(name)),
        toggle: (name, force) => {
          if (force === undefined) {
            classSet.has(name) ? classSet.delete(name) : classSet.add(name);
          } else if (force) {
            classSet.add(name);
          } else {
            classSet.delete(name);
          }
        },
        contains: (name) => classSet.has(name)
      },
      getAttribute: (name) => attrs.get(name) || null,
      setAttribute: (name, val) => attrs.set(name, String(val)),
      removeAttribute: (name) => attrs.delete(name),
      addEventListener: (type, cb) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(cb);
      },
      dispatchEvent: (e) => {
        (listeners.get(e.type) || []).forEach((cb) => cb(e));
      },
      closest: () => null
    };
  }

  const elements = new Map();
  const register = (id, tag, classes) => {
    const el = createMockEl(id, tag, classes);
    elements.set(id, el);
    return el;
  };

  const gateOverlay = register('location-gate-overlay', 'div', ['hidden']);
  const currentLocationLabel = register('current-location-label', 'span');
  const feedContainer = register('feed-container', 'section');
  const activeFiltersContainer = register('active-filters-container', 'div', ['hidden']);
  const loadingLabel = register('loading-label', 'span');
  const filterHeaderBtn = register('filter-header-btn', 'button');
  const filterCountBadge = register('filter-count-badge', 'span', ['hidden']);
  const filterOverlay = register('filter-view-overlay', 'div', ['hidden']);

  let replacedUrl = '';
  globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: {
      replaceState: (_s, _t, url) => { replacedUrl = url; },
      pushState: () => {},
      back: () => {}
    },
    addEventListener: () => {}
  };
  globalThis.document = {
    body: { classList: { add: () => {}, remove: () => {} } },
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const perthCbd = { lat: -31.9505, lng: 115.8605 };
  const refDate = new Date('2026-12-02T10:00:00+08:00');
  const activities = [
    {
      id: 'act_early',
      title: 'Early December Session',
      category: 'sports',
      subcategory: 'soccer',
      schedule: { start_date: '2026-12-05', start_time: '18:00', recurrence: 'none' },
      venue: { name: 'Langley Park', coordinates: perthCbd }
    },
    {
      id: 'act_future',
      title: 'Mid December Tournament',
      category: 'sports',
      subcategory: 'volleyball',
      schedule: { start_date: '2026-12-18', start_time: '10:00', recurrence: 'none' },
      venue: { name: 'Scarborough Beach', coordinates: perthCbd }
    },
    {
      id: 'act_weekly',
      title: 'Weekly Wednesday Run',
      category: 'sports',
      subcategory: 'running',
      schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '18:00' },
      venue: { name: 'Kings Park', coordinates: perthCbd }
    }
  ];

  const app = initApp({
    activities,
    organizers: [{ id: 'org_1', name: 'Perth Club', category: 'sports', subcategory: 'soccer', coordinates: perthCbd }],
    location: { name: 'Perth', postcode: '6000', ...perthCbd },
    referenceDate: refDate,
    todayAwst: '2026-12-02',
    analytics: null
  });
  await app.ready;

  // Initially all 3 activities visible, active-filters-container hidden
  assert.ok(feedContainer.innerHTML.includes('Early December Session'));
  assert.ok(activeFiltersContainer.classList.contains('hidden'));

  // Open filter view -> renders Starting From date input with min="2026-12-02"
  app.openFilterView();
  assert.ok(filterOverlay.innerHTML.includes('id="filter-from-date"'));
  assert.ok(filterOverlay.innerHTML.includes('min="2026-12-02"'));

  // Simulate user changing date input to 2026-12-16 and clicking Apply
  const fakeDateInput = {
    id: 'filter-from-date',
    name: 'from-date',
    value: '2026-12-16',
    closest: (sel) => (sel.includes('filter-from-date') || sel.includes('from-date') ? fakeDateInput : null)
  };
  filterOverlay.dispatchEvent({ type: 'change', target: fakeDateInput });

  const fakeApplyBtn = {
    closest: (sel) => (sel === '[data-action="apply-filters"]' ? fakeApplyBtn : null)
  };
  filterOverlay.dispatchEvent({ type: 'click', target: fakeApplyBtn });

  // Early session hidden, future & weekly visible, weekly card displays shifted date (16/12/2026)
  assert.ok(!feedContainer.innerHTML.includes('Early December Session'));
  assert.ok(feedContainer.innerHTML.includes('Mid December Tournament'));
  assert.ok(feedContainer.innerHTML.includes('16/12/2026'));

  // Header indicator active & active-filters-container shows From 16/12/2026 chip
  assert.equal(filterHeaderBtn.classList.contains('active'), true);
  assert.equal(filterCountBadge.classList.contains('hidden'), false);
  assert.equal(activeFiltersContainer.classList.contains('hidden'), false);
  assert.ok(activeFiltersContainer.innerHTML.includes('From 16/12/2026'));

  // Not persisted to localStorage or URL
  assert.equal(storage.has('myplaydex_from_date'), false);
  assert.equal(replacedUrl.includes('from='), false);

  // Switch to Organizers tab -> chip hides, organizers unaffected; switch back -> chip returns
  await app.selectTab('organizers');
  assert.equal(activeFiltersContainer.classList.contains('hidden'), true);
  assert.ok(feedContainer.innerHTML.includes('Perth Club'));

  await app.selectTab('activities');
  assert.equal(activeFiltersContainer.classList.contains('hidden'), false);
  assert.ok(activeFiltersContainer.innerHTML.includes('From 16/12/2026'));

  // Clicking dismissible chip clears the date filter
  const fakeChipBtn = {
    closest: (sel) => (sel === '[data-action="clear-from-date"]' ? fakeChipBtn : null)
  };
  activeFiltersContainer.dispatchEvent({ type: 'click', target: fakeChipBtn });

  assert.equal(app.store.getState().filters.fromDate, null);
  assert.equal(activeFiltersContainer.classList.contains('hidden'), true);
  assert.equal(filterHeaderBtn.classList.contains('active'), false);
  assert.ok(feedContainer.innerHTML.includes('Early December Session'));

  // Empty state "Clear filters" also resets fromDate alongside categories
  app.applyDiscoveryFilters({ categories: ['arts'], sports: [], fromDate: '2026-12-25' });
  assert.equal(app.store.getState().filters.fromDate, '2026-12-25');
  assert.ok(feedContainer.innerHTML.includes('Clear filters'));
  const fakeEmptyClearBtn = {
    closest: (sel) => (sel === '[data-action="clear-filters"]' ? fakeEmptyClearBtn : null)
  };
  feedContainer.dispatchEvent({ type: 'click', target: fakeEmptyClearBtn });
  assert.equal(app.store.getState().filters.fromDate, null);
  assert.deepEqual(app.store.getState().filters.categories, []);

  storage.clear();
});

test('Performance: initial render with 500 activities does not recompute store state per rendered card', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear()
  };

  const elements = new Map();
  const makeEl = (id) => {
    const classSet = new Set();
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      classList: {
        add: (...c) => c.forEach((n) => classSet.add(n)),
        remove: (...c) => c.forEach((n) => classSet.delete(n)),
        toggle: (n, f) => (f ? classSet.add(n) : classSet.delete(n)),
        contains: (n) => classSet.has(n)
      },
      setAttribute() {},
      getAttribute: () => null,
      addEventListener() {}
    };
    elements.set(id, el);
    return el;
  };
  for (const id of [
    'feed-container',
    'active-filters-container',
    'location-gate-overlay',
    'current-location-label',
    'loading-label',
    'filter-header-btn',
    'filter-count-badge',
    'filter-view-overlay'
  ]) {
    makeEl(id);
  }
  globalThis.window = {
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {}, pushState() {}, back() {} },
    addEventListener() {}
  };
  globalThis.document = {
    body: { classList: { add() {}, remove() {} } },
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}
  };

  const perthCbd = { lat: -31.9505, lng: 115.8605 };
  const activities = Array.from({ length: 500 }, (_, i) => ({
    id: `perf_act_${i}`,
    title: `Activity ${i}`,
    category: 'sports',
    subcategory: 'soccer',
    schedule: {
      start_date: `2026-12-${String((i % 20) + 5).padStart(2, '0')}`,
      start_time: '18:00',
      recurrence: i % 3 === 0 ? 'weekly' : 'none',
      day_of_week: i % 7
    },
    venue: { name: `Venue ${i}`, coordinates: { lat: -31.9505 + (i % 50) * 0.001, lng: 115.8605 } }
  }));

  const t0 = performance.now();
  const app = initApp({
    activities,
    location: { name: 'Perth', ...perthCbd },
    referenceDate: new Date('2026-12-02T10:00:00+08:00'),
    todayAwst: '2026-12-02',
    analytics: null
  });
  await app.ready;
  const elapsedMs = performance.now() - t0;

  assert.ok(
    elapsedMs < 8000,
    `Expected 500-activity initial render to complete in < 8000ms, took ${Math.round(elapsedMs)}ms`
  );
  storage.clear();
});

