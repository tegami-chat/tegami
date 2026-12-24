// What the app keeps on this device, encrypted (design: 2026-11-19).
//
// Messages, friends, groups and the like are not kept as plain text in localStorage. They
// are encrypted with a key made from the account's Nostr secret key and kept in IndexedDB
// ("tegami-store", store "records", under the same name localStorage used). The key lives in
// memory only: it is made again each time the account is opened, from the secret key that the
// passkey (vault.ts) or the device key (device-vault.ts) gives back. It is not made from the
// passkey's PRF value, so an account restored from a recovery code reads its data again too.
//
// The app's code stays synchronous: openAtRest() reads and decrypts every name of the account
// into memory once, and load/save in storage.ts then work on that memory. save() changes the
// memory at once and writes the encrypted copy a moment later (one write per name, the last
// value). Before the account is open nothing here can be read, and a save is dropped (the app
// must not save before it has loaded; see the order in tegami.tsx).
//
// Data from before this (plain JSON in localStorage) is moved in by openAtRest(): encrypted,
// written, read back and compared, and only then is the plain copy removed.
//
// The iPhone and Android apps have no IndexedDB: the same encrypted records are kept in
// localStorage (expo-sqlite) under "tegami-store:<name>".
//
// callNetwork (the person's own TURN server and its password) and ai.permissions (which AI may do
// what) were plain until 2026-11-20 and are moved in the same way.
//
// What stays plain on purpose (it is needed before the account opens, or holds nothing of
// a person): the vault, the device vault, the account's name for the list, switches and
// stamps of time, the notification registration, and the service worker's store (sw-store.ts).

import { keyFor, ScopeClosed, StorageUnreadable, readRetried } from './store-names';
import { fromB64u, toB64u } from './vault';

/** The names (without the account prefix) that are kept encrypted. */
export const SEALED_NAMES: readonly string[] = [
  'messages',
  'contacts',
  'strangerCards',
  'groups',
  'outbox',
  'blocked',
  'deleted',
  'readAt',
  'cleared',
  'sync',
  'syncSent',
  'ai.log',
  'ai.proposals',
  'ai.holds',
  'ai.peerNames',
  'ai.groups',
  'ai.ownerCards',
  'ai.permissions',
  'ai.mark',
  'ai.marked',
  'callNetwork',
  'ai.sent',
  'ai.apiKeys',
  'ai.phoneSent',
  'ai.phoneChat',
  'noaiChats',
  'stamps',
  'stampsUsed',
  'avatar',
  'historyPending',
  'opened',
  // These name friends and AI friends by their public keys.
  'moves',
  'ai.allowSent',
  'ai.stopTold',
  // What a new account found under its own names (storage.ts setAside).
  'aside',
];
const SEALED = new Set(SEALED_NAMES);

const KEY_NAME = /^tegami(?:@[^.]+)?\.(.+)$/;
/** Whether a storage name (as k() makes it) is one that is kept encrypted. */
export function isSealedKey(key: string) {
  const m = KEY_NAME.exec(key);
  return !!m && SEALED.has(m[1]);
}

const INFO = new TextEncoder().encode('tegami/at-rest/v1');
const DB = 'tegami-store';
const STORE = 'records';
const LS_PREFIX = 'tegami-store:';

export type SealedRecord = { v: 1; iv: Uint8Array; ct: Uint8Array };

// ---------- the place the encrypted records are kept ----------

const hasIdb = () => typeof indexedDB !== 'undefined';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await idb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = d.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req ? (req.result as T) : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    d.close();
  }
}

async function getRecord(key: string): Promise<SealedRecord | undefined> {
  if (hasIdb()) return (await withStore<SealedRecord>('readonly', (s) => s.get(key) as IDBRequest<SealedRecord>)) ?? undefined;
  const raw = globalThis.localStorage?.getItem(LS_PREFIX + key);
  if (!raw) return undefined;
  try {
    const o = JSON.parse(raw) as { v: number; iv: string; ct: string };
    return { v: 1, iv: fromB64u(o.iv), ct: fromB64u(o.ct) };
  } catch {
    // Read but damaged: a record that cannot be decrypted, not a failed read.
    return { v: 1, iv: new Uint8Array(0), ct: new Uint8Array(0) };
  }
}

async function writeRecords(entries: [string, SealedRecord | null][]) {
  if (!entries.length) return;
  if (hasIdb()) {
    await withStore('readwrite', (s) => {
      for (const [key, rec] of entries) {
        if (rec) s.put(rec, key);
        else s.delete(key);
      }
    });
    return;
  }
  const ls = globalThis.localStorage;
  if (!ls) throw new Error('no storage');
  for (const [key, rec] of entries) {
    if (rec) ls.setItem(LS_PREFIX + key, JSON.stringify({ v: 1, iv: toB64u(rec.iv), ct: toB64u(rec.ct) }));
    else ls.removeItem(LS_PREFIX + key);
  }
}

// ---------- the key and the cipher ----------

async function deriveKey(secret: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', secret as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: INFO },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const enc = new TextEncoder();
const dec = new TextDecoder();

async function encryptWith(key: CryptoKey, aad: string, data: Uint8Array<ArrayBuffer>): Promise<SealedRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, data);
  return { v: 1, iv, ct: new Uint8Array(ct) };
}

async function decryptWith(key: CryptoKey, aad: string, rec: SealedRecord): Promise<Uint8Array> {
  if (!rec || rec.v !== 1 || !(rec.iv instanceof Uint8Array) || !(rec.ct instanceof Uint8Array)) throw new Error('bad record');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: rec.iv as Uint8Array<ArrayBuffer>, additionalData: enc.encode(aad) },
    key,
    rec.ct as Uint8Array<ArrayBuffer>,
  );
  return new Uint8Array(pt);
}

// ---------- the open account ----------

type Session = {
  account: string;
  fingerprint: string;
  own: boolean;
  key: CryptoKey;
  /** The JSON text of each name of this account, as localStorage would hold it (null: none). */
  cache: Map<string, string | null>;
  dirty: Set<string>;
  /** Names whose last write failed. */
  failed: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
  chain: Promise<void>;
  /** How often the account's records had been removed when it was opened (see gone()). */
  born: number;
  /** A key of the account has been seen on this device. */
  keyed: boolean;
};

/** The names a key of an account is kept under. All of them gone: the account was removed from this device. */
export const KEY_NAMES = ['vault', 'device', 'account'];

/**
 * Whether another tab or view removed the account from this device: a key was seen and now none is there.
 * False when that cannot be read, and for an account whose key is not saved yet.
 */
function keysRemoved(s: Session) {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return false;
    if (KEY_NAMES.some((n) => ls.getItem(keyFor(s.account, n)) != null)) {
      s.keyed = true;
      return false;
    }
    return s.keyed;
  } catch {
    return false;
  }
}

const RECORDS_WAIT_MS = 5000;

/**
 * Runs `work` under the lock that keeps a write and a removal of an account's records apart, across tabs.
 * Writes share it. Without Web Locks, or when it is not granted in time, `work` runs all the same.
 */
async function underRecords<T>(account: string, mode: 'shared' | 'exclusive', work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  let ran: Promise<T> | undefined;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), RECORDS_WAIT_MS);
  try {
    await locks.request(`tegami-records:${account}`, { mode, signal: stop.signal }, async () => {
      clearTimeout(timer);
      ran = work();
      await ran;
    });
  } catch {
    // Not granted; an error of `work` itself is passed on below.
  } finally {
    clearTimeout(timer);
  }
  return ran ?? work();
}

let cur: Session | null = null;
let opening: { account: string; fingerprint: string; promise: Promise<void> } | null = null;

function fingerprintOf(secret: Uint8Array) {
  // Only to tell "the same secret key again" from another one; never stored.
  let h = 0;
  for (const b of secret) h = (h * 31 + b) >>> 0;
  return `${secret.length}:${h}`;
}

/** Whether an account is open (its names can be read and saved). */
export function atRestOpen(account?: string) {
  return !!cur && (account === undefined || cur.account === account);
}

/** The text kept for a name (null when none, or the account is not open). Used to notice changes. */
export function sealedRaw(key: string): string | null {
  return cur?.cache.get(key) ?? null;
}

/** Whether `key` belongs to the open account (so a read or a save can work). */
function mine(key: string) {
  return !!cur && cur.cache.has(key);
}

/** Keeps a name's JSON text. Dropped when the account is not open (a save from an empty screen would erase data). */
export function saveSealed(key: string, json: string | undefined) {
  if (!cur || !mine(key)) {
    if (process.env.EXPO_PUBLIC_TEGAMI_TEST_HOOKS === '1') console.error(`[at-rest] save before open dropped: ${key}`);
    return;
  }
  cur.cache.set(key, json === undefined ? null : json);
  touch(cur, key);
  announce(key, json === undefined ? null : json);
}

/** Removes a name. Works without the key (removing an account that is not open). */
export function removeSealed(key: string) {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Storage unavailable.
  }
  if (cur && mine(key)) {
    cur.cache.set(key, null);
    touch(cur, key);
    announce(key, null);
    return;
  }
  void writeRecords([[key, null]]).catch(() => {});
}

/** A name of the open account reads as empty from now on. What is stored under it stays as it is. */
export function hideSealed(key: string) {
  if (!cur || !mine(key)) return;
  cur.cache.set(key, null);
  cur.dirty.delete(key);
}

/**
 * Writes one value in a write of its own, and says whether it is stored. Unlike a save, one that cannot be
 * written is dropped: a value the device has no room for would otherwise take every later write with it.
 */
export async function saveAlone(key: string, json: string): Promise<boolean> {
  const s = cur;
  if (!s || !s.cache.has(key)) return false;
  await flush(s);
  let ok = false;
  s.chain = s.chain.then(async () => {
    try {
      await underRecords(s.account, 'shared', async () => {
        if (keysRemoved(s)) return;
        await writeRecords([[key, await encryptWith(s.key, key, enc.encode(json))]]);
        ok = true;
      });
    } catch {
      // Storage full or unavailable.
    }
  });
  await s.chain;
  if (ok) s.cache.set(key, json);
  return ok && cur === s;
}

// ---------- other tabs of the same browser ----------
// Sealed names live only in each tab's memory, so a switch turned off in one tab would not
// reach another open tab until it reloads. The names below (settings that gate what an AI or a
// call may do) are therefore passed to the other tabs over a BroadcastChannel (same origin,
// in memory only, never stored). A receiving tab updates its memory and does not write it back:
// the tab that changed it writes the encrypted copy. Where there is no BroadcastChannel (the
// phone apps) nothing happens.

const SHARED_NAMES = new Set(['ai.permissions', 'ai.mark', 'callNetwork']);
type Shared = { account: string; key: string; raw: string | null };
const changeListeners = new Set<() => void>();
/** Calls `l` when another tab changed a shared name (so a hook can read it again). Returns the way to stop. */
export function onSealedChange(l: () => void) {
  changeListeners.add(l);
  return () => {
    changeListeners.delete(l);
  };
}

const channel: BroadcastChannel | null = (() => {
  try {
    if (typeof BroadcastChannel !== 'function') return null;
    const c = new BroadcastChannel('tegami-at-rest');
    (c as unknown as { unref?: () => void }).unref?.();
    c.onmessage = (e: MessageEvent) => {
      const m = e.data as Shared | null;
      if (!m || typeof m.key !== 'string' || typeof m.account !== 'string' || !(typeof m.raw === 'string' || m.raw === null)) return;
      if (!cur || cur.account !== m.account || !mine(m.key) || !isShared(m.key)) return;
      cur.cache.set(m.key, m.raw);
      // The other tab writes it; writing it here too would only fight over the same record.
      cur.dirty.delete(m.key);
      cur.failed.delete(m.key);
      for (const l of [...changeListeners]) l();
    };
    return c;
  } catch {
    return null;
  }
})();

function isShared(key: string) {
  const m = KEY_NAME.exec(key);
  return !!m && SHARED_NAMES.has(m[1]);
}

function announce(key: string, raw: string | null) {
  if (!channel || !cur || !isShared(key)) return;
  try {
    channel.postMessage({ account: cur.account, key, raw } satisfies Shared);
  } catch {
    // The channel is closed: the other tabs read it when they next open.
  }
}

function touch(s: Session, key: string) {
  s.dirty.add(key);
  // The AI switches are written at once: a page changed just after a press must not lose it.
  if (KEY_NAME.exec(key)?.[1] === 'ai.permissions') return void flush(s);
  if (s.timer === undefined) s.timer = setTimeout(() => void flush(s), 0);
}

function flush(s: Session): Promise<void> {
  if (s.timer !== undefined) {
    clearTimeout(s.timer);
    s.timer = undefined;
  }
  const names = [...s.dirty];
  s.dirty.clear();
  if (!names.length) return s.chain;
  // The values are taken now: a later save of the same name starts a new write.
  const values = names.map((n) => [n, s.cache.get(n) ?? null] as const);
  s.chain = s.chain.then(async () => {
    try {
      await underRecords(s.account, 'shared', async () => {
        // Removed by another tab: nothing is written back.
        if (keysRemoved(s)) {
          for (const [n] of values) s.failed.add(n);
          return;
        }
        const entries: [string, SealedRecord | null][] = [];
        for (const [n, v] of values) entries.push([n, v === null ? null : await encryptWith(s.key, n, enc.encode(v))]);
        await writeRecords(entries);
        for (const [n] of values) s.failed.delete(n);
      });
    } catch {
      // Storage full or unavailable: the next save of these names tries again.
      for (const [n] of values) (s.dirty.add(n), s.failed.add(n));
    }
  });
  return s.chain;
}

/** Writes everything not yet written. Resolves when the writes are done. */
export function flushAtRest(): Promise<void> {
  return cur ? flush(cur) : Promise.resolve();
}

/**
 * Writes what is waiting, and says whether these names of the open account are stored as they were at this
 * call. One saved again while that was written still counts: only a write that failed does not.
 */
export async function written(...keys: string[]): Promise<boolean> {
  const s = cur;
  if (!s) return false;
  await flush(s);
  return cur === s && keys.every((key) => !s.failed.has(key));
}

/** Like written(), but the answer stands when another account is opened meanwhile: only a failed write is a no. */
export async function writeOutcome(key: string): Promise<boolean> {
  const s = cur;
  if (!s) return false;
  await flush(s);
  return !s.failed.has(key);
}

/**
 * The text of a name of the open account as it is stored now: written first, then read back and decrypted
 * (not the copy in memory). Throws when it could not be written or cannot be read.
 */
export async function readStored(key: string): Promise<string | null> {
  const s = cur;
  if (!s || !s.cache.has(key)) throw new ScopeClosed();
  await flush(s);
  if (s.dirty.has(key)) throw new Error('not written');
  const record = await getRecord(key);
  return record ? dec.decode(await decryptWith(s.key, key, record)) : null;
}

/**
 * Like readStored, but nothing of this tab is written first: for a name another tab has just saved, which an
 * older copy here would cover. Throws when it cannot be read.
 */
export async function peekStored(key: string): Promise<string | null> {
  return (await peekStoredLater(key))();
}

/** The record as it is stored now, read at once and decrypted only when asked for. */
export async function peekStoredLater(key: string): Promise<() => Promise<string | null>> {
  const s = cur;
  if (!s || !s.cache.has(key)) throw new ScopeClosed();
  await s.chain;
  const record = await getRecord(key);
  return async () => (record ? dec.decode(await decryptWith(s.key, key, record)) : null);
}

/** Decrypts bytes sealed under another account's secret key (a move copies its files). Null when unreadable. */
export async function openBytesWith(secret: Uint8Array, aad: string, rec: unknown): Promise<Uint8Array | null> {
  try {
    return await decryptWith(await deriveKey(secret), aad, rec as SealedRecord);
  } catch {
    return null;
  }
}

// A page being hidden or closed may not run a timer again: start the writes at once, so a
// message just sent or received is not lost with the tab.
globalThis.addEventListener?.('pagehide', () => void flushAtRest());
globalThis.document?.addEventListener?.('visibilitychange', () => {
  if (globalThis.document?.visibilityState === 'hidden') void flushAtRest();
});

/**
 * Closes the open account: its unwritten changes are written (with `discard`, thrown away: the
 * account is being removed), and its key and memory are dropped.
 */
export function closeAtRest(discard = false) {
  const s = cur;
  cur = null;
  opening = null;
  // An opening still under way belongs to what is being closed: it must not come in later.
  latest++;
  if (!s) return;
  if (discard) {
    if (s.timer !== undefined) clearTimeout(s.timer);
    s.timer = undefined;
    s.dirty.clear();
  }
  // Discarding starts no write, but one already under way ends before the records are removed.
  const writes = discard ? s.chain : flush(s);
  closing.set(s.account, writes);
  void writes.then(() => {
    if (closing.get(s.account) === writes) closing.delete(s.account);
  });
}

// Counts the openings and closings: only the latest opening may become the open account.
let latest = 0;
// Writes still under way for accounts just closed: opening one again reads after them.
const closing = new Map<string, Promise<void>>();

/**
 * Opens an account: makes its key from the secret key, reads and decrypts each name into
 * memory, and moves data kept as plain text before this into the encrypted records.
 * Opening another account closes the open one. Opening the same one again does nothing.
 * Throws, having written nothing, when a record cannot be read from the device: taken as
 * "none", the next save would write an empty record over it. The caller may try again.
 */
export function openAtRest(account: string, secret: Uint8Array): Promise<void> {
  const fingerprint = fingerprintOf(secret);
  if (cur && cur.account === account && cur.fingerprint === fingerprint) return Promise.resolve();
  if (opening && opening.account === account && opening.fingerprint === fingerprint) return opening.promise;
  if (cur) closeAtRest();
  const promise: Promise<void> = readAll(account, fingerprint, secret, ++latest).finally(() => {
    if (opening?.promise === promise) opening = null;
  });
  opening = { account, fingerprint, promise };
  return promise;
}

/** Every record and plain copy of an account, as stored. Writes nothing. Throws StorageUnreadable. */
async function readStorage(account: string) {
  await closing.get(account);
  const records = new Map<string, SealedRecord | undefined>();
  const plains = new Map<string, string | null>();
  for (const name of SEALED_NAMES) {
    const k = keyFor(account, name);
    try {
      records.set(k, await readRetried(() => getRecord(k)));
      // No localStorage at all is "none"; a read of it that fails is not.
      plains.set(k, await readRetried(() => globalThis.localStorage?.getItem(k) ?? null));
    } catch (e) {
      throw new StorageUnreadable(e);
    }
  }
  return { records, plains };
}

/**
 * Whether everything kept for an account can be read now. Opens, moves and writes nothing: for work
 * that must not start (make a passkey) when opening would fail, and must not touch anything yet.
 */
export async function checkAtRest(account: string): Promise<void> {
  await readStorage(account);
}

// Records sealed here from plain text in this run: opening them again says nothing about whose they were.
const movedIn = new Set<string>();

/**
 * Whether the open account found records on this device that were already sealed with its key: it
 * was here before. Plain records from before encryption may be anyone's, and do not count.
 */
export function openedOwnRecords() {
  return !!cur?.own;
}

async function readAll(account: string, fingerprint: string, secret: Uint8Array, mine: number) {
  // Every record and plain copy is read before anything is written (moveIn writes).
  const { records, plains } = await readStorage(account).catch((e) => {
    throw mine === latest ? e : new ScopeClosed();
  });
  const key = await deriveKey(secret);
  // Another account asked for, or this one removed, while this goes on: nothing more is written or removed.
  const current = () => mine === latest;
  const still = () => {
    if (!current()) throw new ScopeClosed();
  };
  const cache = new Map<string, string | null>();
  const unwritten: string[] = [];
  let own = false;
  for (const name of SEALED_NAMES) {
    const k = keyFor(account, name);
    const plain = plains.get(k) ?? null;
    const record = records.get(k);
    let stored: string | null = null;
    let readable = false;
    if (record) {
      try {
        stored = dec.decode(await decryptWith(key, k, record));
        readable = true;
      } catch {
        // Another key, another name, or damaged: it cannot be read, so it counts as not there.
        stored = null;
      }
    }
    if (readable) {
      // The encrypted record is the one that counts. A plain copy beside it is left over.
      cache.set(k, stored);
      if (!movedIn.has(k)) own = true;
      still();
      if (plain !== null) removePlain(k);
    } else if (plain !== null) {
      movedIn.add(k);
      cache.set(k, plain);
      const kept = await moveIn(key, k, plain, current);
      still();
      if (kept) removePlain(k);
      else unwritten.push(k);
    } else {
      cache.set(k, null);
    }
  }
  const expired = await readMarks(account, key, cache);
  const s: Session = { account, fingerprint, own, key, cache, dirty: new Set(), failed: new Set(), timer: undefined, chain: Promise.resolve(), born: forgets.get(account) ?? 0, keyed: false };
  keysRemoved(s); // notes whether a key is there now
  // What could not be written yet is tried again with the next write.
  for (const k of [...unwritten, ...expired]) s.dirty.add(k);
  if (mine !== latest) throw new ScopeClosed();
  cur = s;
  if (s.dirty.size) s.timer = setTimeout(() => void flush(s), 0);
}

function removePlain(k: string) {
  try {
    globalThis.localStorage?.removeItem(k);
  } catch {
    // Storage unavailable.
  }
}

/** Encrypts a plain value, writes it, reads it back and compares. True only when it is safely kept. */
async function moveIn(key: CryptoKey, k: string, plain: string, current: () => boolean): Promise<boolean> {
  try {
    const sealed = await encryptWith(key, k, enc.encode(plain));
    if (!current()) return false;
    await writeRecords([[k, sealed]]);
    const back = await getRecord(k);
    if (!back) return false;
    return dec.decode(await decryptWith(key, k, back)) === plain;
  } catch {
    return false;
  }
}

/** Removes every encrypted record of an account (it does not need to be open). */
export async function forgetAccountRecords(account: string, removeNames?: () => void) {
  // From here on nothing held from before is written for it; a write already under way ends first.
  forgets.set(account, (forgets.get(account) ?? 0) + 1);
  if (cur?.account === account || opening?.account === account) closeAtRest(true);
  await closing.get(account);
  // With the names, where given: no write of another tab can come between the two.
  await underRecords(account, 'exclusive', async () => {
    const prefix = keyFor(account, '');
    if (hasIdb()) {
      await withStore('readwrite', (s) => {
        s.delete(IDBKeyRange.bound(prefix, prefix + '￿'));
      }).catch(() => {});
    } else {
      try {
        for (const key of await markKeys(account)) globalThis.localStorage?.removeItem(LS_PREFIX + key);
      } catch {
        // Storage unavailable.
      }
      for (const name of SEALED_NAMES) {
        try {
          globalThis.localStorage?.removeItem(LS_PREFIX + keyFor(account, name));
        } catch {
          // Storage unavailable.
        }
      }
    }
    removeNames?.();
  });
}

// ---------- entries cancelled ----------
// One record for each cancelled outbox entry, `cancelled:<id>`, holding when. A tab that missed the word of
// it saves its older list; the mark tells every reader that the entry is not to come back. One record each,
// so that two tabs cancelling never write over each other's marks. They are written with the next flush, in
// the same transaction as the outbox saved beside them.

const MARK = 'cancelled:';
const MARK_TTL_MS = 30 * 24 * 3600_000;

function setMarks(ids: string[], value: string | null) {
  if (!cur) return;
  for (const id of ids) {
    const key = keyFor(cur.account, MARK + id);
    cur.cache.set(key, value);
    touch(cur, key);
  }
}

export const markCancelled = (ids: string[]) => setMarks(ids, JSON.stringify(Date.now()));
/** For one sent after all (asked for again, or the same words written again). */
export const unmarkCancelled = (ids: string[]) => setMarks(ids, null);

/** Whether an id was marked when the account was opened, or has been marked here since. */
export function cancelledHere(id: string) {
  return !!cur && !!cur.cache.get(keyFor(cur.account, MARK + id));
}

/** Which of these ids are marked, read from the device (another tab may have marked them). Throws when unreadable. */
export async function cancelledStored(ids: string[]): Promise<Set<string>> {
  const s = cur;
  if (!s) throw new ScopeClosed();
  // What this tab marked or unmarked is on its way there first.
  await flush(s);
  const found = new Set<string>();
  const ask: [string, string][] = [];
  for (const id of ids) {
    const key = keyFor(s.account, MARK + id);
    // Not written yet: what this tab says counts.
    if (!s.dirty.has(key)) ask.push([id, key]);
    else if (s.cache.get(key)) found.add(id);
  }
  if (!ask.length) return found;
  if (hasIdb()) {
    const hits: [string, IDBRequest][] = [];
    await withStore('readonly', (store) => {
      for (const [id, key] of ask) hits.push([id, store.getKey(key)]);
    });
    for (const [id, req] of hits) if (req.result !== undefined) found.add(id);
  } else {
    for (const [id, key] of ask) if (globalThis.localStorage?.getItem(LS_PREFIX + key)) found.add(id);
  }
  return found;
}

async function markKeys(account: string): Promise<string[]> {
  const prefix = keyFor(account, MARK);
  if (hasIdb()) {
    const keys = await withStore<IDBValidKey[]>('readonly', (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '￿')));
    return (keys ?? []).map(String);
  }
  const ls = globalThis.localStorage;
  const found: string[] = [];
  for (let i = 0; ls && i < ls.length; i++) {
    const name = ls.key(i);
    if (name?.startsWith(LS_PREFIX + prefix)) found.push(name.slice(LS_PREFIX.length));
  }
  return found;
}

/**
 * Reads the marks of an account into `cache` as it is opened. Answers those older than 30 days, to be removed.
 * One that cannot be read is left: it is asked for again before anything is sent.
 */
async function readMarks(account: string, key: CryptoKey, cache: Map<string, string | null>): Promise<string[]> {
  const expired: string[] = [];
  try {
    for (const name of await markKeys(account)) {
      const record = await getRecord(name);
      if (!record) continue;
      let at: string;
      try {
        at = dec.decode(await decryptWith(key, name, record));
      } catch {
        continue; // another key: not this account's to judge
      }
      const old = Date.now() - Number(at) > MARK_TTL_MS;
      cache.set(name, old ? null : at);
      if (old) expired.push(name);
    }
  } catch {
    // Storage unavailable just now.
  }
  return expired;
}

// ---------- work that outlives its account ----------
// A send that was under way when the person switched accounts still belongs to the account it
// began in. It holds that account's key from the start, and leaves what it has in that
// account's records, to be sent when the account is opened again.

/** The open account, as held by work that may end after it is closed. */
export type Held = Session;

// How often each account's records have been removed (on this run of the app).
const forgets = new Map<string, number>();

export function holdAtRest(account: string): Held | null {
  return cur && cur.account === account ? cur : null;
}

/** Whether the held account was removed here: nothing may be written for it any more. */
export function heldGone(s: Held) {
  return s.born !== (forgets.get(s.account) ?? 0) || keysRemoved(s);
}

/** The text a name had in the held account when it was last seen. */
export function heldText(s: Held, name: string): string | null {
  return s.cache.get(keyFor(s.account, name)) ?? null;
}

/** sealBytes with the held account's key. Null when the account was removed. */
export async function sealHeld(s: Held, aad: string, data: Uint8Array<ArrayBuffer>): Promise<SealedRecord | null> {
  return heldGone(s) ? null : encryptWith(s.key, aad, data);
}

/**
 * Changes records of a closed account: reads what is stored now (not the held memory, which
 * may be old) and writes the result, in the order given. 'open' when the account is open
 * again (or being opened): its own screen holds the values then and has to make the change.
 */
export function changeClosed(s: Held, changes: [name: string, change: (json: string | null) => string][]): Promise<'written' | 'open' | 'gone'> {
  if (heldGone(s)) return Promise.resolve('gone');
  if (cur?.account === s.account || opening?.account === s.account) return Promise.resolve('open');
  const work = (closing.get(s.account) ?? s.chain).then(async () => {
    const entries: [string, SealedRecord][] = [];
    for (const [name, change] of changes) {
      const key = keyFor(s.account, name);
      const record = await getRecord(key);
      // A record that cannot be read throws: it is never written over from nothing.
      const before = record ? dec.decode(await decryptWith(s.key, key, record)) : (globalThis.localStorage?.getItem(key) ?? null);
      entries.push([key, await encryptWith(s.key, key, enc.encode(change(before)))]);
    }
    return underRecords(s.account, 'shared', async () => {
      if (heldGone(s)) return 'gone' as const;
      await writeRecords(entries);
      return 'written' as const;
    });
  });
  // Opening the account again, or the next change, waits for this one.
  const done = work.then(
    () => {},
    () => {},
  );
  closing.set(s.account, done);
  void done.then(() => {
    if (closing.get(s.account) === done) closing.delete(s.account);
  });
  return work;
}

/**
 * changeClosed, also for an account that is open again: the change is then made to what it holds and written
 * at once, also while its screen is still loading. 'open' in that case. Throws when it could not be written.
 */
export async function changeLeft(s: Held, changes: [name: string, change: (json: string | null) => string][]): Promise<'written' | 'open' | 'gone'> {
  if (heldGone(s)) return 'gone';
  if (opening?.account === s.account) await opening.promise.catch(() => {});
  if (cur?.account !== s.account) {
    const result = await changeClosed(s, changes);
    if (result === 'open') throw new Error('opened meanwhile');
    return result;
  }
  const keys = changes.map(([name, change]) => {
    const key = keyFor(s.account, name);
    saveSealed(key, change(cur!.cache.get(key) ?? null));
    return key;
  });
  if (!(await written(...keys))) throw new Error('not written');
  return 'open';
}

// ---------- bytes for other stores (photos, lib/files.ts) ----------

/**
 * Encrypts bytes for another store, bound to `aad` (the place they are kept under). Null when no account is open,
 * or the open one is not `account`: the bytes of one account are never sealed with another's key.
 */
export async function sealBytes(aad: string, data: Uint8Array<ArrayBuffer>, account?: string): Promise<SealedRecord | null> {
  const s = cur;
  if (!s || (account !== undefined && s.account !== account)) return null;
  return encryptWith(s.key, aad, data);
}

/** Decrypts bytes sealed by sealBytes. Null when no account is open or they cannot be read. */
export async function openBytes(aad: string, rec: unknown): Promise<Uint8Array | null> {
  const s = cur;
  if (!s) return null;
  try {
    return await decryptWith(s.key, aad, rec as SealedRecord);
  } catch {
    return null;
  }
}

/** The open account's id, for keys of other stores. */
export function atRestAccount() {
  return cur?.account ?? null;
}

// ---------- for the tests (a build with EXPO_PUBLIC_TEGAMI_TEST_HOOKS=1) ----------

if (process.env.EXPO_PUBLIC_TEGAMI_TEST_HOOKS === '1') {
  (globalThis as unknown as { __tegamiStore: unknown }).__tegamiStore = {
    getItem: (k: string) => sealedRaw(k),
    setItem: (k: string, v: string) => saveSealed(k, v),
    removeItem: (k: string) => removeSealed(k),
    flush: () => flushAtRest(),
    open: () => atRestOpen(),
  };
}
