/**
 * Guest books in IndexedDB — the reason they survive closing the tab
 * and reopening the browser (sessionStorage died with the tab, so a
 * guest's books vanished on every close). One tiny key/value store:
 * the profile key (e.g. `ap-guest-company-v1`) → the books JSON.
 *
 * Every function rejects when IndexedDB is unavailable (private mode,
 * old browser, storage blocked) — callers fall back to sessionStorage,
 * which is the same shape and was the old guest store. Nothing here
 * ever touches a signed-in account's books: those live in localStorage
 * (`ap-*-v1`) and the cloud.
 */

const DB_NAME = "accounting-payroll";
const STORE = "guest-books";
const VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this browser."));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, VERSION);
    } catch (e) {
      reject(e instanceof Error ? e : new Error("Could not open IndexedDB."));
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Could not open IndexedDB."));
    req.onblocked = () => reject(new Error("IndexedDB is blocked — another tab is holding it open."));
  });
}

function withStore(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest): Promise<unknown> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        let tx: IDBTransaction;
        try {
          tx = db.transaction(STORE, mode);
        } catch (e) {
          db.close();
          reject(e instanceof Error ? e : new Error("Could not open the guest-books store."));
          return;
        }
        const req = fn(tx.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
        tx.oncomplete = () => db.close();
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("IndexedDB transaction failed."));
        };
      })
  );
}

/** Read one guest profile's books JSON, or null when nothing was saved. */
export async function idbGetGuest(key: string): Promise<string | null> {
  const value = await withStore("readonly", (store) => store.get(key));
  return typeof value === "string" ? value : null;
}

/** Save one guest profile's books JSON. */
export async function idbPutGuest(key: string, value: string): Promise<void> {
  await withStore("readwrite", (store) => store.put(value, key));
}

/** Delete one guest profile's books (used by "Clear all data"). */
export async function idbDeleteGuest(key: string): Promise<void> {
  await withStore("readwrite", (store) => store.delete(key));
}
