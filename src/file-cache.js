/**
 * JSON file-backed checkpoint cache store with gzip-compressed sidecar files
 * for large (> 8 KB) string payloads and batched/explicit index flushing.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const LARGE_CACHE_BODY_THRESHOLD = 8192;
const SIDECAR_FIELDS = [
  { field: 'body', fileField: 'bodyFile', ext: '.body.gz' },
  { field: 'markdown', fileField: 'markdownFile', ext: '.markdown.gz' },
  { field: 'html', fileField: 'htmlFile', ext: '.html.gz' }
];
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

function hashCacheKey(key, ext = '.body.gz') {
  return `${createHash('sha256').update(String(key)).digest('hex')}${ext}`;
}

function isLargeString(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') > LARGE_CACHE_BODY_THRESHOLD;
}

function hasLargeSidecarField(val) {
  if (!val || typeof val !== 'object') return false;
  return SIDECAR_FIELDS.some(({ field }) => isLargeString(val[field]));
}

function getEntrySidecarFiles(entry) {
  const files = new Set();
  if (!entry || typeof entry !== 'object') return files;
  for (const { fileField } of SIDECAR_FIELDS) {
    if (entry[fileField]) {
      files.add(entry[fileField]);
    }
  }
  return files;
}

async function writeSidecarBody(sidecarDir, bodyFile, body) {
  await fs.mkdir(sidecarDir, { recursive: true });
  const payload = bodyFile.endsWith('.gz')
    ? await gzipAsync(Buffer.from(body, 'utf8'))
    : body;
  await fs.writeFile(path.join(sidecarDir, bodyFile), payload);
}

async function readSidecarBody(sidecarDir, bodyFile) {
  const filePath = path.join(sidecarDir, bodyFile);
  if (bodyFile.endsWith('.gz')) {
    const compressed = await fs.readFile(filePath);
    const decompressed = await gunzipAsync(compressed);
    return decompressed.toString('utf8');
  }
  return fs.readFile(filePath, 'utf8');
}

async function removeSidecarFile(sidecarDir, bodyFile) {
  if (!bodyFile) return;
  await fs.rm(path.join(sidecarDir, bodyFile), { force: true });
}

async function listSidecarFiles(sidecarDir) {
  try {
    return new Set(await fs.readdir(sidecarDir));
  } catch (err) {
    if (err.code === 'ENOENT') return new Set();
    throw err;
  }
}

async function sweepOrphanedSidecars(sidecarDir, index) {
  const referencedSidecars = new Set();
  for (const entry of Object.values(index)) {
    for (const file of getEntrySidecarFiles(entry)) {
      referencedSidecars.add(file);
    }
  }
  const sidecarFiles = await listSidecarFiles(sidecarDir);
  let removedOrphanedSidecars = 0;
  for (const file of sidecarFiles) {
    if (!referencedSidecars.has(file)) {
      await removeSidecarFile(sidecarDir, file);
      removedOrphanedSidecars += 1;
    }
  }
  return removedOrphanedSidecars;
}

async function stripEntryPayloads(sidecarDir, entry) {
  if (!entry || typeof entry !== 'object') return false;
  let changed = false;
  for (const { field, fileField } of SIDECAR_FIELDS) {
    if (fileField in entry) {
      await removeSidecarFile(sidecarDir, entry[fileField]);
      delete entry[fileField];
      changed = true;
    }
    if (field in entry) {
      delete entry[field];
      changed = true;
    }
  }
  return changed;
}

/**
 * Compacts a JSON file-backed cache store by removing entries matching `shouldRemove`
 * (plus orphaned sidecar files) and compressing any remaining uncompressed sidecar files
 * (`.body`, `.markdown`, `.html`) to `.gz`.
 *
 * @param {string} cachePath
 * @param {(ctx: { key: string, entry: object, body: string|null }) => boolean | Promise<boolean>} [shouldRemove]
 * @param {{ loadBody?: boolean }} [options={}]
 * @returns {Promise<{ total: number, removed: number, compressedSidecars: number, removedOrphanedSidecars: number, remaining: number }>}
 */
export async function compactFileCache(cachePath, shouldRemove, { loadBody = true } = {}) {
  let index;
  try {
    index = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { total: 0, removed: 0, compressedSidecars: 0, removedOrphanedSidecars: 0, remaining: 0 };
    }
    throw err;
  }

  const sidecarDir = `${cachePath}.d`;
  const existingSidecars = loadBody ? null : await listSidecarFiles(sidecarDir);
  const total = Object.keys(index).length;
  let removed = 0;
  let compressedSidecars = 0;

  for (const [key, entry] of Object.entries(index)) {
    let body = typeof entry?.body === 'string' ? entry.body : null;
    if (body === null && entry?.bodyFile) {
      if (loadBody) {
        try {
          body = await readSidecarBody(sidecarDir, entry.bodyFile);
        } catch {
          delete index[key];
          for (const file of getEntrySidecarFiles(entry)) {
            await removeSidecarFile(sidecarDir, file);
          }
          removed += 1;
          continue;
        }
      } else if (!existingSidecars.has(entry.bodyFile)) {
        delete index[key];
        for (const file of getEntrySidecarFiles(entry)) {
          await removeSidecarFile(sidecarDir, file);
        }
        removed += 1;
        continue;
      }
    }

    if (shouldRemove && await shouldRemove({ key, entry, body })) {
      delete index[key];
      for (const file of getEntrySidecarFiles(entry)) {
        await removeSidecarFile(sidecarDir, file);
      }
      removed += 1;
      continue;
    }

    for (const { fileField } of SIDECAR_FIELDS) {
      const sidecarFile = entry?.[fileField];
      if (!sidecarFile) continue;
      if (!sidecarFile.endsWith('.gz')) {
        try {
          const content = fileField === 'bodyFile' && typeof body === 'string'
            ? body
            : await readSidecarBody(sidecarDir, sidecarFile);
          const gzFile = `${sidecarFile}.gz`;
          await writeSidecarBody(sidecarDir, gzFile, content);
          await removeSidecarFile(sidecarDir, sidecarFile);
          entry[fileField] = gzFile;
          compressedSidecars += 1;
        } catch {
          delete entry[fileField];
          continue;
        }
      }
    }
  }

  const removedOrphanedSidecars = await sweepOrphanedSidecars(sidecarDir, index);

  await fs.writeFile(cachePath, JSON.stringify(index), 'utf8');
  return { total, removed, compressedSidecars, removedOrphanedSidecars, remaining: Object.keys(index).length };
}

/**
 * Creates a JSON file-backed checkpoint cache store keyed by suburb name or URL.
 * Large string `body`, `markdown`, and `html` payloads (> 8 KB) are stored as
 * gzip-compressed `.gz` sidecar files under `${cachePath}.d/` so the main JSON index stays compact.
 *
 * @param {string} [cachePath='.scratch/places-sync-cache.json']
 * @param {{ autoFlush?: boolean, flushEvery?: number }} [options={}]
 * @returns {{ readMeta: (key: string) => Promise<object|null>, read: (key: string) => Promise<object|null>, write: (key: string, val: object) => Promise<void>, delete: (key: string) => Promise<void>, prune: (predicate: (ctx: { key: string, entry: object }) => boolean|'delete'|'strip', options?: { sweepOrphans?: boolean }) => Promise<{ removed: number, stripped: number, removedOrphanedSidecars: number }>, flush: () => Promise<void> }}
 */
export function createFileCacheStore(
  cachePath = path.resolve(process.cwd(), '.scratch/places-sync-cache.json'),
  { autoFlush = true, flushEvery = 1 } = {}
) {
  let memoryCache = null;
  let dirty = false;
  let pendingWrites = 0;
  const sidecarDir = `${cachePath}.d`;
  const effectiveFlushEvery = Number.isFinite(flushEvery) && flushEvery >= 1 ? Math.floor(flushEvery) : 1;

  async function externalizeLargeFields(key, entry) {
    const next = { ...entry };
    for (const { field, fileField, ext } of SIDECAR_FIELDS) {
      if (isLargeString(next[field])) {
        const fileName = hashCacheKey(key, ext);
        await writeSidecarBody(sidecarDir, fileName, next[field]);
        delete next[field];
        next[fileField] = fileName;
      }
    }
    return next;
  }

  async function flushIndex() {
    if (!dirty || !memoryCache) return;
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(memoryCache), 'utf8');
    dirty = false;
    pendingWrites = 0;
  }

  async function markDirtyAndMaybeFlush() {
    dirty = true;
    pendingWrites += 1;
    if (autoFlush && pendingWrites >= effectiveFlushEvery) {
      await flushIndex();
    }
  }

  async function loadAll() {
    if (memoryCache) return memoryCache;
    try {
      const raw = await fs.readFile(cachePath, 'utf8');
      memoryCache = JSON.parse(raw);
    } catch {
      memoryCache = {};
    }

    let migrated = false;
    for (const [key, entry] of Object.entries(memoryCache)) {
      if (hasLargeSidecarField(entry)) {
        memoryCache[key] = await externalizeLargeFields(key, entry);
        migrated = true;
      }
    }

    if (migrated) {
      dirty = true;
      await flushIndex();
    }

    return memoryCache;
  }

  return {
    async readMeta(key) {
      const data = await loadAll();
      const entry = data[key];
      return entry && typeof entry === 'object' ? { ...entry } : null;
    },
    async read(key) {
      const data = await loadAll();
      const entry = data[key];
      if (!entry) return null;
      if (typeof entry !== 'object') return entry;

      let hydrated = null;
      for (const { field, fileField } of SIDECAR_FIELDS) {
        if (entry[fileField] && entry[field] === undefined) {
          try {
            const content = await readSidecarBody(sidecarDir, entry[fileField]);
            if (!hydrated) hydrated = { ...entry };
            hydrated[field] = content;
          } catch {
            return null;
          }
        }
      }
      return hydrated || entry;
    },
    async write(key, val) {
      const data = await loadAll();
      const prevSidecars = getEntrySidecarFiles(data[key]);

      if (hasLargeSidecarField(val)) {
        data[key] = await externalizeLargeFields(key, val);
      } else {
        data[key] = val;
      }

      const nextSidecars = getEntrySidecarFiles(data[key]);
      for (const prevFile of prevSidecars) {
        if (!nextSidecars.has(prevFile)) {
          await removeSidecarFile(sidecarDir, prevFile);
        }
      }

      await markDirtyAndMaybeFlush();
    },
    async delete(key) {
      const data = await loadAll();
      if (!(key in data)) return;
      const prevSidecars = getEntrySidecarFiles(data[key]);
      delete data[key];
      for (const file of prevSidecars) {
        await removeSidecarFile(sidecarDir, file);
      }
      await markDirtyAndMaybeFlush();
    },
    async prune(predicate, { sweepOrphans = false } = {}) {
      if (typeof predicate !== 'function' || !memoryCache) {
        return { removed: 0, stripped: 0, removedOrphanedSidecars: 0 };
      }

      const keysToDelete = [];
      const keysToStrip = [];
      for (const [key, entry] of Object.entries(memoryCache)) {
        const action = predicate({ key, entry });
        if (action === 'strip') {
          keysToStrip.push(key);
        } else if (action === true || action === 'delete') {
          keysToDelete.push(key);
        }
      }

      let removed = 0;
      for (const key of keysToDelete) {
        const prevSidecars = getEntrySidecarFiles(memoryCache[key]);
        delete memoryCache[key];
        for (const file of prevSidecars) {
          await removeSidecarFile(sidecarDir, file);
        }
        removed += 1;
      }

      let stripped = 0;
      for (const key of keysToStrip) {
        if (await stripEntryPayloads(sidecarDir, memoryCache[key])) {
          stripped += 1;
        }
      }

      if (removed > 0 || stripped > 0) {
        dirty = true;
      }

      const removedOrphanedSidecars = sweepOrphans
        ? await sweepOrphanedSidecars(sidecarDir, memoryCache)
        : 0;

      return { removed, stripped, removedOrphanedSidecars };
    },
    async flush() {
      await flushIndex();
    }
  };
}
