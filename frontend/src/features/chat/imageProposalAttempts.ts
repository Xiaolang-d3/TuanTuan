type ProposalRejection = "busy" | "modelUnavailable";
type AttemptRecord = { kind: "attempted" | ProposalRejection; revision: number } | "closed";

const databaseName = "tuantuan-chat-image-proposals";
const storeName = "attempts";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(databaseName, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Image proposal storage is blocked"));
    };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transact<T>(key: string, update: (record: unknown, write: (record: AttemptRecord) => void) => T): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      // The read and write must share one exclusive transaction across tabs. Wait
      // for its durable commit before allowing a POST to leave the browser.
      const transaction = database.transaction(storeName, "readwrite", { durability: "strict" });
      if (transaction.durability !== "strict") {
        transaction.abort();
        throw new Error("Durable image proposal storage is unavailable");
      }
      const store = transaction.objectStore(storeName);
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error ?? new Error("Image proposal storage was interrupted"));
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          result = update(request.result, (record) => { store.put(record, key); });
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
    });
  } finally {
    database.close();
  }
}

function hasLegacyReceipt(key: string) {
  return window.sessionStorage.getItem(key) !== null;
}

function availableRevision(key: string, record: unknown, write: (record: AttemptRecord) => void): number | null {
  if (hasLegacyReceipt(key)) {
    if (record !== "closed") write("closed");
    return null;
  }
  if (record === undefined) return 0;
  if (typeof record === "object" && record !== null && "kind" in record &&
      (record.kind === "busy" || record.kind === "modelUnavailable") &&
      "revision" in record && typeof record.revision === "number" && Number.isSafeInteger(record.revision) &&
      record.revision > 0 && record.revision < Number.MAX_SAFE_INTEGER) return record.revision;
  return null;
}

// Older builds only stored receipts in the tab that submitted. Migrate them
// even when the first GET fails for a reason other than a missing task.
export async function migrateLegacyProposalReceipt(key: string) {
  if (hasLegacyReceipt(key)) await recordProposalTask(key);
}

export function readProposalConfirmation(key: string) {
  return transact(key, (record, write) => availableRevision(key, record, write));
}

export function reserveProposalAttempt(key: string, revision: number) {
  return transact(key, (record, write) => {
    if (availableRevision(key, record, write) !== revision) return false;
    write({ kind: "attempted", revision: revision + 1 });
    return true;
  });
}

export function recordProposalRejection(key: string, revision: number, kind: ProposalRejection) {
  return transact(key, (record, write) => {
    if (typeof record === "object" && record !== null && "kind" in record && record.kind === "attempted" &&
        "revision" in record && record.revision === revision + 1) {
      write({ kind, revision: revision + 1 });
    }
  });
}

export function recordProposalTask(key: string) {
  return transact(key, (record, write) => {
    if (record !== "closed") write("closed");
  });
}
