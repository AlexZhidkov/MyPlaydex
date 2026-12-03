import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

/**
 * Creates a Firestore collection loader for the MCP server.
 * Uses Application Default Credentials in Cloud Run or local GOOGLE_APPLICATION_CREDENTIALS.
 *
 * @param {object} [options={}]
 * @param {string} [options.projectId]
 * @returns {(collectionName: string) => Promise<Array<object>>}
 */
export function createFirestoreCollectionLoader(options = {}) {
  let db = null;

  function getDb() {
    if (db) return db;
    const projectId = options.projectId || process.env.GOOGLE_CLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID;
    const app = getApps().length > 0
      ? getApps()[0]
      : initializeApp(projectId ? { projectId } : undefined);
    db = getFirestore(app);
    return db;
  }

  return async function loadCollection(collectionName) {
    const snapshot = await getDb().collection(collectionName).get();
    return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  };
}
