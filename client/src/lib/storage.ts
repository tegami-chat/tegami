// Local storage on this device. Messages and contacts never leave the device
// except as encrypted gift wraps sent through the relay.
// TODO(native): use expo-secure-store for the key and a database for messages.
//
// One browser can hold several accounts (lib/accounts.ts). Everything an account keeps
// is stored under its own names: the first account keeps the names it always had
// ("tegami.vault", "tegami.messages" …), so nothing is moved or copied; an account added
// later uses "tegami@<id>.vault" and so on. Only device-wide choices use fixed names.

import { hideSealed, isSealedKey, removeSealed, saveAlone, saveSealed, sealedRaw } from './at-rest';
import { FIRST_ACCOUNT, isScopeClosed, keyFor, ScopeClosed } from './store-names';

export { FIRST_ACCOUNT, isScopeClosed, keyFor, ScopeClosed };

// Names that hold a person's words (messages, friends, groups …) are kept encrypted, not in
// localStorage (lib/at-rest.ts): load/save/remove send them there. Before the account is
// open they read as empty and a save is dropped.

let account = FIRST_ACCOUNT;
let generation = 0;

/** Which account the account-scoped names point at. Set before the account's screens mount. */
export function setStorageAccount(id: string) {
  account = id;
  generation++;
  for (const l of switched) l();
}
const switched = new Set<() => void>();
/** Calls `l` at every switch of account: for what one account left on the screen. */
export function onAccountSwitch(l: () => void) {
  switched.add(l);
}
export function storageAccount() {
  return account;
}

/** The storage name of `name` for the current account. */
export function k(name: string) {
  return keyFor(account, name);
}

/** The stored text of a name, to tell whether it changed (null when none). */
export function rawOf(key: string): string | null {
  if (isSealedKey(key)) return sealedRaw(key);
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function load<T>(key: string, fallback: T): T {
  if (isSealedKey(key)) {
    try {
      const raw = sealedRaw(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  }
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown) {
  if (isSealedKey(key)) {
    try {
      saveSealed(key, JSON.stringify(value));
    } catch {
      // A value that cannot be written as JSON is not kept.
    }
    return;
  }
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable (private mode). The app keeps working in memory.
  }
}

export function remove(key: string) {
  if (isSealedKey(key)) {
    removeSealed(key);
    return;
  }
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Storage unavailable: nothing to remove.
  }
}

// ---------- work that waits ----------
// k() names the account that is open at the moment of the call. Work that waits (a passkey, the
// network, an upload) can come back after the app moved to another account, and would then write
// into that one. Such work takes a scope when it starts and uses it for everything after.

export type Scope = {
  /** The account that was open when the scope was made. */
  readonly id: string;
  k(name: string): string;
  /** save() and remove() that do nothing once the scope is closed. */
  save(key: string, value: unknown): void;
  remove(key: string): void;
  /** False from the first switch of account on, also after switching back. */
  alive(): boolean;
  /** Throws ScopeClosed when not alive. Call it after each await. */
  check(): void;
};

export function openScope(): Scope {
  const id = account;
  const made = generation;
  const alive = () => generation === made;
  return {
    id,
    k: (name) => keyFor(id, name),
    save: (key, value) => {
      if (alive()) save(key, value);
    },
    remove: (key) => {
      if (alive()) remove(key);
    },
    alive,
    check: () => {
      if (!alive()) throw new ScopeClosed();
    },
  };
}

/**
 * Remembers where an account's secret key is kept, as the first screen found it. Before a new
 * key is written there, check() refuses when something else (another tab) wrote in between.
 * A record that was already there and cannot be opened does not block making a new one.
 */
export function watchKeySlot(scope: Scope) {
  const read = () => JSON.stringify(['vault', 'device', 'account'].map((n) => rawOf(scope.k(n))));
  let seen = read();
  return {
    check() {
      scope.check();
      if (read() !== seen) throw new Error('the account on this device changed while waiting');
    },
    /** After this screen wrote there itself. */
    refresh() {
      if (scope.alive()) seen = read();
    },
  };
}

/**
 * What a new account finds under its own names (kept from before encryption) is someone else's: it is put
 * away under one encrypted name. Nothing shows it, and it goes when the account is removed. A record is
 * removed only once it is stored there; what there is no room for stays under its own name, not read while
 * this opening lasts and read again after the next one.
 */
export async function setAside(scope: Scope, names: string[]) {
  const found = names.flatMap((name) => {
    const raw = rawOf(scope.k(name));
    return raw === null ? [] : [{ name, raw }];
  });
  let aside = load<Record<string, unknown>>(scope.k('aside'), {});
  // Before the first wait: nothing may read them meanwhile, and what the new account writes can be told apart.
  for (const { name } of found) hideSealed(scope.k(name));
  // The smallest first, so that one too large for what room there is does not keep the others from fitting.
  for (const { name, raw } of found.sort((a, b) => a.raw.length - b.raw.length)) {
    let next: Record<string, unknown>;
    try {
      next = { ...aside, [name in aside ? `${name}@${Date.now()}` : name]: JSON.parse(raw) };
    } catch {
      continue;
    }
    const kept = await saveAlone(scope.k('aside'), JSON.stringify(next));
    scope.check();
    if (!kept) continue;
    aside = next;
    // Written to since: that is the new account's.
    if (rawOf(scope.k(name)) === null) scope.remove(scope.k(name));
  }
}
