export const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Creates a lazy, in-memory TTL cache for Firestore collections.
 * Deduplicates concurrent in-flight loads per collection name.
 *
 * @param {object} options
 * @param {(collectionName: string) => Promise<Array<object>>} options.loadCollection
 * @param {number} [options.ttlMs=600000]
 * @param {() => number} [options.now=Date.now]
 */
export function createCollectionCache({ loadCollection, ttlMs = DEFAULT_TTL_MS, now = Date.now }) {
  if (typeof loadCollection !== 'function') {
    throw new TypeError('loadCollection must be a function');
  }

  const entries = new Map();
  const inFlight = new Map();

  async function get(collectionName) {
    const existing = entries.get(collectionName);
    const currentTime = now();

    if (existing && currentTime < existing.expiresAt) {
      return existing.data;
    }

    if (inFlight.has(collectionName)) {
      return inFlight.get(collectionName);
    }

    const loadPromise = (async () => loadCollection(collectionName))()
      .then((data) => {
        entries.set(collectionName, {
          data,
          expiresAt: now() + ttlMs
        });
        return data;
      })
      .finally(() => {
        inFlight.delete(collectionName);
      });

    inFlight.set(collectionName, loadPromise);
    return loadPromise;
  }

  return { get };
}
