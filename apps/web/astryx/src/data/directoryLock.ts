let memoryOnly = false;
let localQueue: Promise<void> = Promise.resolve();

function indexedDatabase() {
  try { return globalThis.indexedDB; }
  catch { return undefined; }
}

export function directoryLockMemoryOnly() {
  return memoryOnly || typeof window === 'undefined' || (!navigator.locks && !indexedDatabase());
}

function openLockDatabase(factory: IDBFactory, key: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open('astryx-directory-lock:' + key, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('lock');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function withIndexedLock<T>(db: IDBDatabase, fn: () => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('lock', 'readwrite');
    const store = tx.objectStore('lock');
    let work: Promise<T> | undefined;
    let finished = false;
    tx.oncomplete = () => {
      if (work) resolve(work);
      else reject(new Error('未能取得目录写入锁。'));
    };
    tx.onabort = () => {
      // If this tab loses the lock, even a callback awaiting Web Crypto must
      // never write its stale snapshot back to shared storage.
      memoryOnly = true;
      if (!work) {
        resolve(fn());
        return;
      }
      const aborted = () => reject(new Error('共享存储已中断，请重新读取本次操作结果。'));
      work.then(aborted, aborted);
    };

    function holdLock() {
      // IndexedDB serializes readwrite transactions across same-origin tabs.
      // Keep one request pending until the entire directory callback settles.
      const request = store.get(0);
      request.onsuccess = () => {
        if (!work) {
          work = Promise.resolve().then(fn);
          work.then(() => { finished = true; }, () => { finished = true; });
        }
        if (!finished) holdLock();
      };
    }
    holdLock();
  });
}

export async function withDirectoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (!directoryLockMemoryOnly() && navigator.locks) return await navigator.locks.request(key, fn);

  // This queue also keeps callbacks ordered if IndexedDB becomes unavailable
  // partway through the tab's lifetime and the repository switches to memory.
  async function run() {
    if (directoryLockMemoryOnly()) return fn();
    let db: IDBDatabase;
    try {
      db = await openLockDatabase(indexedDatabase()!, key);
    } catch {
      memoryOnly = true;
      return fn();
    }
    try { return await withIndexedLock(db, fn); }
    finally { db.close(); }
  }

  const result = localQueue.then(run);
  localQueue = result.then(() => {}, () => {});
  return result;
}
