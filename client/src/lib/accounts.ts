// Several accounts in one browser (philosophy #4: LINE allows only one).
//
// The list lives under "tegami.accounts". Each entry has a local id (it names the
// account's storage, lib/storage.ts), and the public key and name last seen while the
// account was open, so the list can show who is who without opening each account.
// Public keys and names are not secret; the keys themselves stay in each account's vault.
//
// In a browser only one account is open at a time: the app connects to the relay with that
// account's key, and switching remounts the whole app on the other account. Opening every
// account at once would mean asking for every passkey each time the app opens.
//
// The desktop app shows one view per account, all at once (desktop/main.js; each account opens with its
// own passkey, when the person opens it). Each view is one page of this same app on the same
// storage; it names its account with ?view=<id> and never writes "current" for the others. The
// views write the list at the same time, so a write merges with what is stored, and a view
// follows the other views' changes through the "storage" event. Switching asks the shell to show
// another view (window.tegamiDesktop.showAccount) instead of remounting. Only a move to a new account
// remounts there too (addAccount with `here`): its job, with both keys, stays in the memory of one page.
//
// Tabs of a browser follow each other's list the same way. A tab whose account was removed in
// another one closes it and reloads.

import { useEffect, useState, useSyncExternalStore } from 'react';

import { FIRST_ACCOUNT, keyFor, load, remove, save, setStorageAccount } from './storage';
import { closeAtRest, forgetAccountRecords, KEY_NAMES } from './at-rest';
import { forgetAccountFiles } from './files';
import { clearPendingMove, getPendingMove } from './move';
import { clearNewMark, newMarks, shareAccounts } from './sw-store';

export type AccountEntry = { id: string; pubkey?: string; name?: string };
type Index = { v: 1; current: string; list: AccountEntry[]; back?: string };

const INDEX = 'tegami.accounts';

type Shell = {
  desktop?: boolean;
  showAccount?: (id: string) => Promise<void>;
  reportAccounts?: (s: { current: string; ids: string[]; movingFrom?: string }) => Promise<void>;
  accountRemoved?: (id: string) => Promise<void>;
};

/** The desktop app's shell, when this page is one of its views. */
function shell(): Shell | null {
  const d = typeof window === 'undefined' ? undefined : (window as { tegamiDesktop?: Shell }).tegamiDesktop;
  return d?.desktop ? d : null;
}
const desktopView = shell() !== null;
let extraView = false; // this view was made by the shell for ?view=<id>

/** Account ids known to have been in the stored list (read or written by this page). Only these can be "removed by another view". */
const knownStored = new Set<string>();
/** Accounts this page has seen a key of. Only such an account can be "removed": one being added has none yet. */
const keySeen = new Set<string>();
const RECHECK_MS = 1000;
let removedElsewhere = false; // this page's account was removed elsewhere: it is on its way out
let checkingRemoval = false; // it looked removed: nothing is stored until the second look
/** What was written meanwhile: the list before the first write, and the "current" it asked to store. */
let waiting: { before: Index; current?: string } | null = null;

let index: Index = read();
// The desktop app used to keep an encrypted copy of every account's key for one passkey prompt. Each account opens with its own passkey now.
if (desktopView) {
  try {
    globalThis.localStorage?.removeItem('tegami.desktopBundle');
  } catch {
    // Storage unavailable.
  }
}
rebuildFromKeys();
openFromAddress();
// A desktop view names its own account. Only this page's memory says so: the stored "current" is the account
// the next launch shows, which the shell's switch writes (see switchAccount).
if (desktopView) takeViewFromAddress();
else watchOtherTabs();
setStorageAccount(index.current);
/** The Web Lock this page holds for the account it has open. */
let held: { id: string; release: () => void; done: Promise<unknown> } | null = null;
void holdOpen(index.current);
for (const a of index.list) noteKey(a.id);
const listeners = new Set<() => void>();

function read(): Index {
  const i = load<Index | null>(INDEX, null);
  if (i && i.v === 1 && Array.isArray(i.list) && i.list.some((a) => a.id === i.current)) {
    for (const a of i.list) knownStored.add(a.id);
    return i;
  }
  return { v: 1, current: FIRST_ACCOUNT, list: [{ id: FIRST_ACCOUNT }] };
}

/**
 * An account whose key is on this device but whose line is missing from the list (a list that lost an entry) is listed again.
 * Its name and public key are filled in when the account opens.
 */
function rebuildFromKeys() {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    const found = new Set<string>();
    for (let i = 0; i < ls.length; i++) {
      const m = /^tegami@([0-9a-z]{1,16})\.(vault|device|account)$/.exec(ls.key(i) ?? '');
      if (m && !index.list.some((a) => a.id === m[1])) found.add(m[1]);
    }
    if (!found.size) return;
    index = { ...index, list: [...index.list, ...[...found].sort().map((id) => ({ id }))] };
    save(INDEX, index);
    for (const a of index.list) knownStored.add(a.id);
  } catch {
    // Storage unavailable.
  }
}

function sameEntry(a: AccountEntry, b: AccountEntry) {
  return a.id === b.id && a.pubkey === b.pubkey && a.name === b.name;
}

/** The list as another view last stored it, or null. */
function readStored(): Index | null {
  const i = load<Index | null>(INDEX, null);
  const ok = i && i.v === 1 && Array.isArray(i.list) && i.list.length ? i : null;
  if (ok) for (const a of ok.list) knownStored.add(a.id);
  return ok;
}

/**
 * Puts what another view stored together with this view's change: an entry this change did not touch is taken
 * as stored (it may be newer), one another view added is kept, one another view removed stays removed.
 */
function mergeStored(next: Index, prev: Index, stored: Index | null): AccountEntry[] {
  if (!stored) return next.list;
  const storedById = new Map(stored.list.map((a) => [a.id, a]));
  const prevById = new Map(prev.list.map((a) => [a.id, a]));
  const list: AccountEntry[] = [];
  for (const a of next.list) {
    const s = storedById.get(a.id);
    const p = prevById.get(a.id);
    if (!s && p && sameEntry(a, p) && knownStored.has(a.id)) continue; // removed by another view (an entry that was never stored is not)
    list.push(s && p && sameEntry(a, p) ? s : a);
  }
  for (const s of stored.list) if (!next.list.some((a) => a.id === s.id) && !prevById.has(s.id)) list.push(s); // added by another view
  return list;
}

function write(next: Index, persistCurrent?: string) {
  if (removedElsewhere) return; // the list must not get the removed account back
  if (checkingRemoval) {
    // Kept in this page until the second look is over (see storeWaiting).
    waiting ??= { before: index };
    if (persistCurrent) waiting.current = persistCurrent;
    index = next;
    for (const fn of listeners) fn();
    return;
  }
  if (desktopView) {
    const stored = readStored();
    const list = mergeStored(next, index, stored);
    const keep = persistCurrent ?? stored?.current;
    // What is stored as "current" stays what the shell last showed, never this view's own account.
    const saved: Index = { ...next, list, current: keep && list.some((a) => a.id === keep) ? keep : (list[0]?.id ?? next.current) };
    index = { ...next, list };
    save(INDEX, saved);
    for (const a of saved.list) knownStored.add(a.id);
    reportToShell();
  } else {
    index = next;
    save(INDEX, next);
  }
  share();
  for (const fn of listeners) fn();
}

/**
 * Tells the shell which account this view shows and which accounts have a key here (it makes a view for each, but not
 * for the one this view is moving from: that one opens again only when the person asks).
 */
function reportToShell() {
  const d = shell();
  if (!d?.reportAccounts) return;
  void d.reportAccounts({ current: index.current, ids: index.list.filter((a) => hasKey(a.id) || a.pubkey).map((a) => a.id), movingFrom: getPendingMove(index.current)?.oldId });
}

/**
 * Stores what was written during the second look, together with what the other tabs stored since:
 * what they removed stays removed, and so does the account found to be `gone`.
 */
function storeWaiting(gone: string | null) {
  const held = waiting;
  waiting = null;
  const stored = held && readStored();
  if (!held || !stored) return;
  const list = mergeStored(index, held.before, stored).filter((a) => a.id !== gone);
  if (!list.length) return;
  const wanted = desktopView ? (held.current ?? stored.current) : index.current;
  const current = [wanted, stored.current].find((id) => list.some((a) => a.id === id)) ?? list[0].id;
  save(INDEX, { ...index, current, list });
  for (const a of list) knownStored.add(a.id);
  share();
  reportToShell();
}

/** A view of the desktop app: ?view=<id> is this view's account. The query is taken out of the address like the notification's. */
function takeViewFromAddress() {
  const id = typeof window !== 'undefined' && window.location ? new URLSearchParams(window.location.search).get('view') : null;
  if (id !== null) {
    extraView = true;
    if (index.list.some((x) => x.id === id)) index = { ...index, current: id };
    else if (/^[0-9a-z]{1,16}$/.test(id)) index = { ...index, current: id, list: [...index.list, { id }] }; // an account being added
    const strip = () => {
      if (new URLSearchParams(window.location.search).has('view')) {
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.hash);
      }
    };
    strip();
    for (const ms of [0, 50, 200, 500, 1000, 2000]) setTimeout(strip, ms);
  }
  // Another view changed the list: follow it (the account this view shows stays).
  window.addEventListener('storage', (e) => {
    if (!removedElsewhere && e.key === INDEX) followStored(false); // the shell closes this view: no reload
  });
}

/** Web Locks, where there are any (not in the phone apps or old browsers). */
function locks(): LockManager | undefined {
  return (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
}
function lockName(id: string) {
  return `tegami-open:${id}`;
}

/**
 * Says to the other tabs which account this page has open (null: none): a shared lock, held until
 * the next call. Resolves once the lock held before is let go.
 */
function holdOpen(id: string | null): Promise<unknown> {
  if (held && held.id === id) return Promise.resolve();
  const before = held;
  before?.release();
  held = null;
  const l = locks();
  if (l && id !== null) {
    let release = () => {};
    const until = new Promise<void>((r) => (release = r));
    const done = l.request(lockName(id), { mode: 'shared' }, () => until).catch(() => {});
    held = { id, release, done };
  }
  return before?.done ?? Promise.resolve();
}

/**
 * Deletes what is kept for an account this page does not have open: only while no tab has it open,
 * and only when its key still reads as not there.
 */
async function whenUnused(id: string, forget: () => Promise<unknown>) {
  const run = async () => {
    if (keyState(id) === false) await forget();
  };
  const l = locks();
  if (!l) return void (await run());
  await l.request(lockName(id), { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (lock) await run();
  });
}

/** Takes in the list another view or tab stored. The account this page shows stays, in the list too. */
function takeStored(stored: Index) {
  const mine = index.current;
  // Removed elsewhere while this page shows another account: what this page wrote for it since goes too.
  // Only for an account whose key this page saw (one being added elsewhere has none yet), after a second
  // look. Without Web Locks nothing can tell whether another tab has it open: it is left.
  for (const a of index.list) {
    const { id } = a;
    if (id === mine || stored.list.some((s) => s.id === id) || !keySeen.has(id) || keyState(id) !== false) continue;
    setTimeout(() => {
      if (locks() && readStored()) void whenUnused(id, () => forgetHere(id));
    }, RECHECK_MS);
  }
  for (const s of stored.list) noteKey(s.id);
  const list = stored.list.some((a) => a.id === mine) ? stored.list : [...stored.list, index.list.find((a) => a.id === mine) ?? { id: mine }];
  index = { ...stored, current: mine, list, back: index.back };
  share();
  for (const fn of listeners) fn();
  reportToShell();
}

/** A browser tab: follow the list as other tabs store it. */
function watchOtherTabs() {
  if (typeof window === 'undefined' || !window.addEventListener) return; // the phone apps have no tabs
  window.addEventListener('storage', (e) => {
    if (!removedElsewhere && e.key === INDEX) followStored(true);
  });
}

/** True or false, or null when storage cannot be read (which is not "no key"). */
function keyState(id: string): boolean | null {
  try {
    return KEY_NAMES.some((n) => globalThis.localStorage?.getItem(keyFor(id, n)) != null);
  } catch {
    return null;
  }
}

function noteKey(id: string) {
  if (keyState(id)) keySeen.add(id);
}

/** Whether the key this page saw is gone, in storage that can be read. */
function keyGone(id: string) {
  return keySeen.has(id) && readStored() !== null && keyState(id) === false;
}

/**
 * The stored list changed. When the open account's key is gone, it was removed elsewhere, whether or not
 * the list still has it (this page may have written it back). Looked at twice, a second apart.
 */
function followStored(reload: boolean) {
  if (checkingRemoval) return; // looked at again when the second look is over
  const stored = readStored();
  if (!stored) return;
  const mine = index.current;
  noteKey(mine);
  if (keyGone(mine)) {
    checkingRemoval = true;
    setTimeout(() => {
      checkingRemoval = false;
      const gone = keyGone(mine);
      storeWaiting(gone ? mine : null);
      // The same look again, for the account open by now (it may have been switched to meanwhile).
      if (gone) void leaveRemoved(mine, reload);
      else followStored(reload);
    }, RECHECK_MS);
    return;
  }
  takeStored(stored);
}

/** Removes what is kept here for an account. */
async function forgetHere(id: string) {
  await Promise.allSettled([
    forgetAccountRecords(id, () => {
      if (keyState(id) !== false) return; // a key was saved while the records were being removed
      for (const n of storageNames(id)) remove(n);
    }),
    forgetAccountFiles(id),
  ]);
}

/** Takes a removed account out of the stored list, where this page may have written it back. */
function unlist(id: string) {
  const stored = readStored();
  if (!stored?.list.some((a) => a.id === id)) return;
  const rest = stored.list.filter((a) => a.id !== id);
  const list = rest.length ? rest : [{ id: newAccountId() }];
  const current = list.some((a) => a.id === stored.current) ? stored.current : (list.find((a) => hasKey(a.id)) ?? list[0]).id;
  save(INDEX, { ...stored, current, list });
}

async function leaveRemoved(id: string, reload: boolean) {
  keySeen.delete(id);
  const open = index.current === id; // the person may have moved on during the second look
  if (open) {
    removedElsewhere = true;
    closeAtRest(true);
    setStorageAccount(id); // the same id: this closes every scope, so work under way stores nothing
  }
  // This tab may have written after the other one removed everything, and after the reload nothing
  // names this account any more: remove it here too.
  await forgetHere(id);
  unlist(id);
  if (!open) followStored(reload);
  else if (reload) window.location.reload();
}

/** Tells the service worker who is who, so a notification can carry the account's name. */
function share() {
  void shareAccounts(index.list.filter((a) => a.pubkey).map((a) => ({ pubkey: a.pubkey!, name: a.name ?? '' })));
}

/**
 * A notification tapped while the app was closed opens /?a=<public key>: start on that
 * account. The address is put back to / at once (the key is public, but it need not stay).
 */
function openFromAddress() {
  if (typeof window === 'undefined' || !window.location) return; // the apps have no address
  const a = new URLSearchParams(window.location.search).get('a');
  if (a === null) return;
  const entry = index.list.find((x) => x.pubkey === a);
  if (entry && entry.id !== index.current) index = { ...index, current: entry.id, back: undefined };
  save(INDEX, index);
  // The router remembered the address when it loaded and writes it back after the first
  // screen, so take the query out again a few times after that (as transfer.ts does).
  const strip = () => {
    if (new URLSearchParams(window.location.search).has('a')) {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.hash);
    }
  };
  strip();
  for (const ms of [0, 50, 200, 500, 1000, 2000]) setTimeout(strip, ms);
}

/** Whether an account has a key stored on this device (an account being added has none yet). */
export function hasKey(id: string) {
  try {
    return KEY_NAMES.some((n) => globalThis.localStorage?.getItem(keyFor(id, n)) != null);
  } catch {
    return false;
  }
}

/** Drops added accounts that never got a key (the app closed while adding one). */
function tidy() {
  // A desktop view must not drop an account another view is adding (it has no key yet).
  if (extraView) return;
  const keep = index.list.filter((a) => a.id === FIRST_ACCOUNT || a.id === index.current || keyState(a.id) !== false);
  if (keep.length !== index.list.length) {
    for (const a of index.list) if (!keep.includes(a)) void whenUnused(a.id, () => forgetStorage(a.id));
    write({ ...index, list: keep });
  }
}
tidy();
share();
reportToShell();

async function forgetStorage(id: string) {
  if (id === FIRST_ACCOUNT) return;
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    const prefix = keyFor(id, '');
    const names: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const n = ls.key(i);
      if (n?.startsWith(prefix)) names.push(n);
    }
    for (const n of names) remove(n);
    await forgetAccountRecords(id);
  } catch {
    // Storage unavailable.
  }
}

export function accounts() {
  return index;
}

export function useAccounts() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => index,
    () => index,
  );
}

/** Accounts with a key on this device (the one being added is left out). */
export function readyAccounts(i: Index = index) {
  return i.list.filter((a) => hasKey(a.id) || a.pubkey);
}

// Names under "tegami." that belong to the whole device, not to the first account.
const DEVICE_WIDE = new Set(['tegami.accounts', 'tegami.theme', 'tegami.crashReports', 'tegami.filesSealed', 'tegami.pushGone']);

/** Every storage name an account keeps. The first account's are "tegami.<name>" (not the device's). */
function storageNames(id: string) {
  const names: string[] = [];
  try {
    const ls = globalThis.localStorage;
    if (!ls) return names;
    const prefix = keyFor(id, '');
    for (let i = 0; i < ls.length; i++) {
      const n = ls.key(i);
      if (n?.startsWith(prefix) && !(id === FIRST_ACCOUNT && DEVICE_WIDE.has(n))) names.push(n);
    }
  } catch {
    // Storage unavailable.
  }
  return names;
}

/**
 * Removes an account from this device only: its storage, its files kept here, and its line in
 * the list. The account itself stays (on other devices, on the relay, in a recovery backup).
 * Removing the open one opens another account, or the first screen when none is left.
 * Notifications are the caller's part (they need the account's key).
 */
export async function removeAccountHere(id: string) {
  const entry = index.list.find((a) => a.id === id);
  if (!entry) return;
  if (getPendingMove(id)) clearPendingMove(); // the account a move was for goes: the old one stays, and opens as before
  // Each account keeps its own copies of files and its own encrypted records (lib/files.ts, lib/at-rest.ts).
  await forgetAccountFiles(id);
  await forgetAccountRecords(id, () => {
    for (const n of storageNames(id)) remove(n);
  });
  if (entry.pubkey) void clearNewMark(entry.pubkey);
  const rest = index.list.filter((a) => a.id !== id);
  if (id !== index.current) {
    // A desktop view that moved here from that account: the next launch starts on this one.
    write({ ...index, list: rest, back: index.back === id ? undefined : index.back }, desktopView && readStored()?.current === id ? index.current : undefined);
    void shell()?.accountRemoved?.(id); // the shell closes that account's view and forgets its key
    return;
  }
  const next = readyAccounts({ ...index, list: rest })[0]?.id;
  if (desktopView && next) {
    // The other accounts stay open in their views: show one of them, and the shell closes this one.
    write({ ...index, list: rest, back: undefined }, next);
    void shell()?.showAccount?.(next);
    void shell()?.accountRemoved?.(id);
    return;
  }
  if (desktopView) void shell()?.accountRemoved?.(id);
  // None left: a new empty account (a new id, so the app mounts again on empty storage).
  const target = next ?? Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
  setStorageAccount(target);
  void holdOpen(target);
  noteKey(target);
  write({ v: 1, current: target, list: next ? rest.filter((a) => a.id === target || keyState(a.id) !== false || a.pubkey) : [{ id: target }] });
}

/** Opens another account: the app remounts on it. */
export function switchAccount(id: string) {
  if (id === index.current || !index.list.some((a) => a.id === id)) return;
  const leaving = index.current;
  const d = shell();
  if (d?.showAccount) {
    // The desktop app: every account stays open in its own view; the shell shows the other one.
    write(index, id); // the next launch starts on it
    void d.showAccount(id);
    if (leaving !== FIRST_ACCOUNT && keyState(leaving) === false) {
      // This view is about to be closed: it lets go of its own lock first.
      void holdOpen(null).then(() => whenUnused(leaving, () => forgetStorage(leaving)));
      write({ ...index, list: index.list.filter((a) => a.id !== leaving) });
      void d.accountRemoved?.(leaving);
    }
    return;
  }
  closeAtRest(); // the open account's key and memory go; its unwritten changes are written first
  setStorageAccount(id);
  const letGo = holdOpen(id);
  noteKey(id); // another tab may remove it before anything else here looks at it
  write({ v: 1, current: id, list: index.list });
  // Leaving an account that was being added and never got a key: nothing to keep.
  if (leaving !== FIRST_ACCOUNT && keyState(leaving) === false) {
    void letGo.then(() => whenUnused(leaving, () => forgetStorage(leaving)));
    write({ ...index, list: index.list.filter((a) => a.id !== leaving) });
  }
}

export function newAccountId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Starts adding an account: the app remounts on an empty one, which shows the first screen. The desktop app opens a view of
 * its own for it, but with `here` (a move to a new account, lib/move.ts) it remounts this one, like a browser.
 */
export function addAccount(id = newAccountId(), { here = false } = {}) {
  const back = index.current;
  const d = shell();
  if (d?.showAccount && !here) {
    // The desktop app: a view of its own for the new account, which shows the first screen. The stored "current" stays.
    write({ ...index, list: [...index.list, { id }], back });
    void d.showAccount(id);
    return id;
  }
  closeAtRest();
  setStorageAccount(id);
  void holdOpen(id);
  write({ v: 1, current: id, list: [...index.list, { id }], back });
  void d?.showAccount?.(id); // another account's view may have been shown meanwhile
  return id;
}

/** The desktop app's views tell each other which account was opened. A move in one view stops when its old account opens in another. */
const openings = desktopView && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('tegami-opened') : null;
export function tellOpened(id: string) {
  openings?.postMessage(id);
}
export function onOpenedElsewhere(fn: (id: string) => void) {
  const heard = (e: MessageEvent) => fn(String(e.data));
  openings?.addEventListener('message', heard);
  return () => openings?.removeEventListener('message', heard);
}

/**
 * Gives up adding: back to the account that was open before, or to the one given (the rail's button for another account).
 * The desktop app closes the adding view (switchAccount tells the shell) and shows that account.
 */
export function cancelAdd(to?: string) {
  clearPendingMove();
  const back = to && index.list.some((a) => a.id === to) ? to : index.back && index.list.some((a) => a.id === index.back) ? index.back : readyAccounts()[0]?.id;
  if (back) switchAccount(back);
}

/** Whether the open account is one being added (so the first screen can offer to go back). */
export function adding() {
  return !hasKey(index.current) && readyAccounts().some((a) => a.id !== index.current);
}

/** Remembers who the open account is, for the list. */
export function describeAccount(pubkey: string, name: string) {
  noteKey(index.current); // an account made in this page has its key by now
  const cur = index.list.find((a) => a.id === index.current);
  if (!cur || (cur.pubkey === pubkey && (cur.name ?? '') === name)) return;
  write({ ...index, back: undefined, list: index.list.map((a) => (a.id === index.current ? { ...a, pubkey, name } : a)) });
}

/** Another account on this device with this public key, if any. */
export function accountWithKey(pubkey: string) {
  return index.list.find((a) => a.id !== index.current && a.pubkey === pubkey);
}

/** Other accounts' storage names for one thing (for example who has notifications on). */
export function otherAccountsHave(name: string) {
  return index.list.some((a) => a.id !== index.current && load<unknown>(keyFor(a.id, name), null) != null);
}

/** The account with this public key, if it is on this device. */
export function accountByKey(pubkey: string) {
  return index.list.find((a) => a.pubkey === pubkey);
}

/**
 * Messages per public key told by notifications since that account was last open (see sw-store.ts).
 * Follows new notifications while the app is open, and the list when the app comes back.
 */
export function useNewMarks() {
  const [marks, setMarks] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    const refresh = () => void newMarks().then((m) => alive && setMarks(m));
    refresh();
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    const onMessage = (e: MessageEvent) => {
      if (e.data?.tegami === 'new') refresh();
    };
    const onVisible = () => {
      if (globalThis.document?.visibilityState === 'visible') refresh();
    };
    sw?.addEventListener('message', onMessage);
    globalThis.document?.addEventListener?.('visibilitychange', onVisible);
    return () => {
      alive = false;
      sw?.removeEventListener('message', onMessage);
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
    };
  }, []);
  return marks;
}
