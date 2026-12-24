/**
 * Canonical in-memory Firestore adapter for tests.
 * Satisfies the full `createFirestoreAdapter` interface in `src/firestore-adapter.js`.
 */

function cloneRecord(record) {
  if (record === null || record === undefined || typeof record !== 'object') {
    return record;
  }
  if (record instanceof Date) {
    return new Date(record.getTime());
  }
  if (Array.isArray(record)) {
    return record.map(cloneRecord);
  }
  if (record instanceof Set) {
    return new Set(Array.from(record, cloneRecord));
  }
  if (record instanceof Map) {
    return new Map(Array.from(record.entries(), ([k, v]) => [cloneRecord(k), cloneRecord(v)]));
  }
  const copy = {};
  for (const [key, value] of Object.entries(record)) {
    copy[key] = typeof value === 'function' ? value : cloneRecord(value);
  }
  return copy;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date) && !(val instanceof Set) && !(val instanceof Map);
}

function mergeDocs(existing, incoming) {
  if (!isPlainObject(existing) || !isPlainObject(incoming)) {
    return cloneRecord(incoming);
  }
  const result = cloneRecord(existing);
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = mergeDocs(result[key], value);
    } else if ((value === null || value === '') && result[key] !== undefined && key === 'facebook') {
      continue;
    } else {
      result[key] = cloneRecord(value);
    }
  }
  return result;
}

function seedMap(items = []) {
  const map = new Map();
  for (const item of items) {
    if (item?.id) {
      map.set(item.id, cloneRecord(item));
    }
  }
  return map;
}

function scanMap(map, scanOptions = {}) {
  const { onlyUnverified = false, regionId = null } = scanOptions || {};
  const results = [];
  for (const doc of map.values()) {
    if (onlyUnverified && doc.verified === true) continue;
    if (regionId && doc.region_id !== regionId) continue;
    results.push(cloneRecord(doc));
  }
  return results;
}

function getFromMap(map, ids = []) {
  const result = new Map();
  for (const id of ids || []) {
    if (id && map.has(id)) {
      result.set(id, cloneRecord(map.get(id)));
    }
  }
  return result;
}

/**
 * Creates a canonical in-memory fake matching `createFirestoreAdapter`.
 *
 * @param {object} [options={}]
 * @param {Array<object>} [options.activities=[]]
 * @param {Array<object>} [options.organizers=[]]
 * @param {Array<object>} [options.venues=[]]
 * @param {Array<object>} [options.regions=[]]
 * @param {boolean} [options.dryRun=false]
 * @param {Record<string, Error | Function>} [options.failOn=null]
 * @returns {object}
 */
export function createMemoryFirestoreAdapter({
  activities = [],
  organizers = [],
  venues = [],
  regions = [],
  dryRun = false,
  failOn = null
} = {}) {
  const activitiesMap = seedMap(activities);
  const organizersMap = seedMap(organizers);
  const venuesMap = seedMap(venues);
  const regionsMap = seedMap(regions);
  const calls = [];

  function maybeThrow(method, args) {
    const failure = failOn?.[method];
    if (!failure) return;
    if (typeof failure === 'function') {
      failure(args);
      return;
    }
    throw failure;
  }

  function recordCall(method, args) {
    calls.push({ method, args: cloneRecord(args) });
    maybeThrow(method, args);
  }

  function upsertIntoMap(map, records = []) {
    const list = Array.isArray(records) ? records.filter(Boolean) : [];
    const total = list.length;
    if (total === 0) {
      return { total: 0, upserted: 0, failed: 0, batches: 0, errors: [], dryRun };
    }
    if (!dryRun) {
      for (const item of list) {
        if (item?.id) {
          const existing = map.get(item.id) || {};
          map.set(item.id, mergeDocs(existing, item));
        }
      }
    }
    return { total, upserted: total, failed: 0, batches: 1, errors: [], dryRun };
  }

  function targetMapForType(type) {
    if (type === 'organizer') return organizersMap;
    if (type === 'venue') return venuesMap;
    if (type === 'region') return regionsMap;
    return activitiesMap;
  }

  function updateUrlsInMap(map, updates = []) {
    const list = Array.isArray(updates) ? updates.filter(u => u?.id) : [];
    const total = list.length;
    if (total === 0) {
      return { total: 0, updated: 0, failed: 0, batches: 0, errors: [], dryRun };
    }
    if (!dryRun) {
      for (const update of list) {
        const existing = map.get(update.id) || { id: update.id };
        const patch = { ...update };
        delete patch.id;
        map.set(update.id, cloneRecord({ ...existing, ...patch }));
      }
    }
    return { total, updated: total, failed: 0, batches: 1, errors: [], dryRun };
  }

  return {
    activities: activitiesMap,
    organizers: organizersMap,
    venues: venuesMap,
    regions: regionsMap,
    calls,

    isDryRun() {
      return dryRun;
    },

    async getActivities(ids = []) {
      recordCall('getActivities', ids);
      return getFromMap(activitiesMap, ids);
    },

    async getOrganizers(ids = []) {
      recordCall('getOrganizers', ids);
      return getFromMap(organizersMap, ids);
    },

    async getVenues(ids = []) {
      recordCall('getVenues', ids);
      return getFromMap(venuesMap, ids);
    },

    async getListings(ids = []) {
      recordCall('getListings', ids);
      return getFromMap(activitiesMap, ids);
    },

    async scanActivities(scanOptions = {}) {
      recordCall('scanActivities', scanOptions);
      return scanMap(activitiesMap, scanOptions);
    },

    async scanOrganizers(scanOptions = {}) {
      recordCall('scanOrganizers', scanOptions);
      return scanMap(organizersMap, scanOptions);
    },

    async scanVenues(scanOptions = {}) {
      recordCall('scanVenues', scanOptions);
      return scanMap(venuesMap, scanOptions);
    },

    async batchUpdateActivityUrls(updates = []) {
      recordCall('batchUpdateActivityUrls', updates);
      return updateUrlsInMap(activitiesMap, updates);
    },

    async batchUpdateOrganizerUrls(updates = []) {
      recordCall('batchUpdateOrganizerUrls', updates);
      return updateUrlsInMap(organizersMap, updates);
    },

    async batchUpdateVenueUrls(updates = []) {
      recordCall('batchUpdateVenueUrls', updates);
      return updateUrlsInMap(venuesMap, updates);
    },

    async batchUpdateListingUrls(updates = []) {
      recordCall('batchUpdateListingUrls', updates);
      return updateUrlsInMap(activitiesMap, updates);
    },

    async batchClearOrganizerFacebook(organizerIds = []) {
      recordCall('batchClearOrganizerFacebook', organizerIds);
      const uniqueIds = Array.from(new Set((organizerIds || []).filter(Boolean)));
      const total = uniqueIds.length;
      if (total === 0) {
        return { total: 0, updated: 0, failed: 0, batches: 0, errors: [], dryRun };
      }
      if (!dryRun) {
        for (const id of uniqueIds) {
          const existing = organizersMap.get(id);
          if (existing?.contact && typeof existing.contact === 'object') {
            const nextContact = { ...existing.contact };
            delete nextContact.facebook;
            organizersMap.set(id, cloneRecord({ ...existing, contact: nextContact }));
          }
        }
      }
      return { total, updated: total, failed: 0, batches: 1, errors: [], dryRun };
    },

    async batchClearOrganizerWebsites(organizerIds = []) {
      recordCall('batchClearOrganizerWebsites', organizerIds);
      const uniqueIds = Array.from(new Set((organizerIds || []).filter(Boolean)));
      if (!dryRun) {
        for (const id of uniqueIds) {
          organizersMap.set(id, { ...organizersMap.get(id), website: null });
        }
      }
      return { total: uniqueIds.length, updated: uniqueIds.length, failed: 0, batches: 1, errors: [], dryRun };
    },

    async batchUpsertActivities(records = []) {
      recordCall('batchUpsertActivities', records);
      return upsertIntoMap(activitiesMap, records);
    },

    async batchUpsertOrganizers(records = []) {
      recordCall('batchUpsertOrganizers', records);
      return upsertIntoMap(organizersMap, records);
    },

    async batchUpsertVenues(records = []) {
      recordCall('batchUpsertVenues', records);
      return upsertIntoMap(venuesMap, records);
    },

    async batchUpsertRegions(records = []) {
      recordCall('batchUpsertRegions', records);
      return upsertIntoMap(regionsMap, records);
    },

    async batchUpsertListings(records = []) {
      recordCall('batchUpsertListings', records);
      const list = Array.isArray(records) ? records.filter(Boolean) : [];
      const total = list.length;
      if (total === 0) {
        return { total: 0, upserted: 0, failed: 0, batches: 0, errors: [], dryRun };
      }
      if (!dryRun) {
        for (const item of list) {
          if (!item?.id) continue;
          const targetMap = targetMapForType(item.type);
          const existing = targetMap.get(item.id) || {};
          targetMap.set(item.id, mergeDocs(existing, item));
        }
      }
      return { total, upserted: total, failed: 0, batches: 1, errors: [], dryRun };
    },

    async batchApplyActivityDeduplication({ updates = [], deleteIds = [] } = {}) {
      recordCall('batchApplyActivityDeduplication', { updates, deleteIds });
      const updateIds = new Set((updates || []).filter(u => u?.id).map(u => u.id));
      const safeDeleteIds = Array.from(new Set((deleteIds || []).filter(id => id && !updateIds.has(id))));
      const updated = (updates || []).filter(u => u?.id).length;
      const deleted = safeDeleteIds.length;
      if (updated === 0 && deleted === 0) {
        return { updated: 0, deleted: 0, failed: 0, batches: 0, errors: [], dryRun };
      }
      if (!dryRun) {
        for (const item of updates || []) {
          if (!item?.id) continue;
          const existing = activitiesMap.get(item.id) || {};
          activitiesMap.set(item.id, cloneRecord({ ...existing, ...item }));
        }
        for (const id of safeDeleteIds) {
          activitiesMap.delete(id);
        }
      }
      return { updated, deleted, failed: 0, batches: 1, errors: [], dryRun };
    },

    async batchDeleteActivities(activityIds = []) {
      recordCall('batchDeleteActivities', activityIds);
      const uniqueIds = Array.from(new Set((activityIds || []).filter(Boolean)));
      const total = uniqueIds.length;
      if (total === 0) {
        return { total: 0, deleted: 0, failed: 0, batches: 0, errors: [], dryRun };
      }
      if (!dryRun) {
        for (const id of uniqueIds) {
          activitiesMap.delete(id);
        }
      }
      return { total, deleted: total, failed: 0, batches: 1, errors: [], dryRun };
    }
  };
}
