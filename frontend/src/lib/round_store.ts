// The on-disk copy of the payout round payments, in IndexedDB.
//
// localStorage is what round_payment.ts works on, because it is synchronous,
// but Chromium writes it to disk seconds later. A browser that is killed in
// between loses the only copy of a claim secret. A strict IndexedDB transaction
// is on disk once it completes, so payments wait for one before the wallet is
// asked to sign.

import type { PaymentRecord } from "./round_payment";

export interface SavedRecord {
  sender: string;
  record: PaymentRecord;
}

export interface DurableStore {
  /** Every wallet's payments. Rejects when they cannot be read. */
  load(): Promise<SavedRecord[]>;
  /** Resolves once the records are on disk. Never replaces a newer revision. */
  save(sender: string, records: PaymentRecord[]): Promise<void>;
}

const STORE = "payments";
/** A blocked or broken database can stay silent forever. */
const TIMEOUT_MS = 10_000;

/** Run one transaction on its own connection. Resolves when it has completed:
 *  a request that succeeded can still be rolled back. */
function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => T, problem: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("bullet.round", 1);
    const fail = () => {
      clearTimeout(timer);
      reject();
    };
    const timer = setTimeout(fail, TIMEOUT_MS);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = fail;
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(STORE, mode, { durability: "strict" });
        const result = run(tx.objectStore(STORE));
        tx.oncomplete = () => {
          clearTimeout(timer);
          resolve(result);
        };
        tx.onabort = fail;
      } catch {
        fail();
      }
      // Takes effect once the transaction is done.
      db.close();
    };
  }).catch(() => {
    // Also covers indexedDB being missing or refusing to open at all.
    throw new Error(problem);
  });
}

export const roundStore: DurableStore = {
  load: async () =>
    (
      await transact(
        "readonly",
        (store) => store.getAll() as IDBRequest<SavedRecord[]>,
        "Saved payments in this browser could not be read. Nothing was sent. Reload, and do not use a private window."
      )
    ).result,
  save: (sender, records) =>
    transact(
      "readwrite",
      (store) => {
        for (const record of records) {
          const id = record.payload.secret;
          const current = store.get(id) as IDBRequest<SavedRecord | undefined>;
          current.onsuccess = () => {
            if ((current.result?.record.rev ?? 0) <= (record.rev ?? 0)) store.put({ sender, record }, id);
          };
        }
      },
      "This browser could not save the payment to disk, so it was not sent. Free up space, or leave the private window."
    ),
};
