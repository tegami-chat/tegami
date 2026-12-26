// Messages waiting to be sent (philosophy #78: written offline, sent when the connection returns).
//
// Each message is sealed and wrapped once, when it is written. The finished envelopes are
// kept on this device and sent as they are, so a retry never makes a second copy: the relay
// and the other person see the same envelope id and the same message id. Each envelope is
// marked done when the relay says OK and is never sent again after that.
// The copy for my own devices goes last: while a message is waiting, it is on none of them.

import type { NostrEvent, EventTemplate } from 'nostr-tools/core';
import type { SimplePool } from 'nostr-tools/pool';
import type { finalizeEvent } from 'nostr-tools/pure';

import { atRestOpen, changeLeft, heldGone, type Held } from './at-rest';
import { k, load, save } from './storage';
import type { CardClock } from './card-order';

export type Outgoing = {
  /** The message id in the chat: the rumor id, or "local:…" for a photo not uploaded yet. */
  id: string;
  peer: string;
  /** created_at of the rumor (unix seconds). */
  at: number;
  /** Envelopes in sending order: the other people first, my own copy last. Empty until a photo is uploaded. */
  wraps: NostrEvent[];
  /** Ids of the envelopes the relay accepted. */
  done: string[];
  /** A photo or file whose upload has not succeeded. Its bytes are kept on this device under id. */
  photo?: { type: string; dim?: string; size: number; name?: string; duration?: number; replyTo?: string; noai?: true };
  /** The "local:…" id this photo had before it was uploaded. On this device only. */
  was?: string;
  /** Nothing here says whether it went or was cancelled: sent only when the person asks. */
  ask?: true;
};


export function loadOutbox(): Outgoing[] {
  return load<Outgoing[]>(k('outbox'), []);
}

export function saveOutbox(list: Outgoing[]) {
  save(k('outbox'), list);
}

/** What may be tried now: a photo still uploading for the first time is left to that upload. */
export function readyToSend(list: Outgoing[], uploading: ReadonlySet<string>) {
  return list.filter((o) => !o.ask && !uploading.has(o.id));
}

/**
 * How one try at one entry ended. later: not now (the connection, the server), so sending stops and waits.
 * never: this entry cannot be sent as it is, so the next one is tried. aside: this entry cannot be sent now
 * (its photo cannot be read), so the next one is tried and this one again later. elsewhere: another tab is on it.
 */
export type Tried = 'sent' | 'later' | 'never' | 'aside' | 'elsewhere';

const ATTEMPT_MS = 60_000;

/**
 * For an attempt that does not end (a file or a record this device never answers for): the round goes on
 * without it. Its id is in `ids` (held) until it ends, and `over` runs then. One that ends as 'later' goes to
 * `rest` first, if there is one: it stays held until `free` is called.
 */
export type Late = { ids: Set<string>; over(): void; ms?: number; rest?(id: string, free: () => void): void };

/**
 * What `Late.rest` does: an entry still waiting here is marked and waits out the backoff, counted for that
 * entry alone. One no longer here (another tab sent it) is let go at once and is not marked.
 */
export function lateRests(waiting: (id: string) => boolean, mark: (id: string) => void) {
  const ends = new Map<string, () => void>();
  const tries = new Map<string, number>();
  return {
    rest(id: string, free: () => void) {
      if (!waiting(id)) {
        tries.delete(id);
        free();
        return;
      }
      const count = (tries.get(id) ?? 0) + 1;
      tries.set(id, count);
      mark(id);
      const end = () => {
        clearTimeout(timer);
        ends.delete(id);
        free();
      };
      const timer = setTimeout(end, backoff(count));
      ends.set(id, end);
    },
    /** It is not waiting to be sent any more. */
    forget(id: string) {
      tries.delete(id);
    },
    /** Asked for now: every wait ends and is counted from the start again. */
    now() {
      tries.clear();
      for (const end of [...ends.values()]) end();
    },
  };
}

/** One round over what is waiting, oldest first. False when something is left to be tried again later. */
export async function sendRound(list: () => Outgoing[], held: () => ReadonlySet<string>, attempt: (item: Outgoing) => Promise<Tried>, never: (id: string) => void, late?: Late) {
  const seen = new Set<string>();
  let aside = false;
  // Looked up each time: what is written while the round runs is sent in it too.
  for (;;) {
    const fresh = readyToSend(list(), held()).find((o) => !seen.has(o.id));
    if (!fresh) return !aside;
    seen.add(fresh.id);
    const run = attempt(fresh);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tried = late ? await Promise.race([run, new Promise<'slow'>((res) => (timer = setTimeout(res, late.ms ?? ATTEMPT_MS, 'slow')))]).finally(() => clearTimeout(timer)) : await run;
    if (tried === 'slow') {
      late!.ids.add(fresh.id);
      void run
        .then((t) => (t === 'never' && never(fresh.id), t))
        .catch(() => {})
        .then((t) => {
          const free = () => (late!.ids.delete(fresh.id), late!.over());
          if (t === 'later' && late!.rest) late!.rest(fresh.id, free);
          else free();
        });
    }
    if (tried === 'later') return false;
    if (tried === 'never') never(fresh.id);
    if (tried === 'aside') aside = true;
  }
}

/** The kept copy of a waiting photo. 'never': there is none. 'aside': it cannot be read now. */
export async function readCopy(find: () => Promise<Blob | null>): Promise<Uint8Array<ArrayBuffer> | 'never' | 'aside'> {
  try {
    const kept = await find();
    return kept ? new Uint8Array(await kept.arrayBuffer()) : 'never';
  } catch {
    return 'aside';
  }
}

// ---------- one tab uploads a photo ----------
// A photo not uploaded yet has no envelopes, so two tabs sending it would make two messages. A Web Lock lets
// one tab at a time do it, and that tab tells the others which message the entry became. Ids only. Where
// there are no Web Locks (the phone apps) there is no other tab.

export const photoLock = (account: string, localId: string) => `tegami-photo:${account}:${localId}`;

/** Takes the lock of this name and returns the way to let it go. null (with ifAvailable): another tab holds it. */
export function holdLock(name: string, ifAvailable = false, waitMs?: number): Promise<(() => Promise<void>) | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(async () => {});
  // Past `waitMs` the request is withdrawn (so it never takes the lock later) and the caller goes on without.
  const giveUp = waitMs === undefined ? null : new AbortController();
  const timer = giveUp && setTimeout(() => giveUp.abort(), waitMs);
  return new Promise((got) => {
    const done: Promise<void> = locks
      .request(name, giveUp ? { signal: giveUp.signal } : { ifAvailable }, (lock) => {
        if (timer) clearTimeout(timer);
        if (!lock) return got(null);
        return new Promise<void>((release) => got(() => (release(), done)));
      })
      .then(
        () => {},
        () => got(async () => {}), // Refused, or given up: go on without one.
      );
  });
}

export type PhotoTaken = { account: string; localId: string; rumorId: string };
/**
 * Entries a tab put in the outbox, and entries it took out. `cancelled`: those of `gone` that were not sent
 * (cancelled, deleted, given up); a tab from before this field leaves it out. `items`: the added entries with
 * their messages, for a tab that does not find them stored yet. Never a photo's bytes. The channel reaches only
 * open tabs of this site and keeps nothing.
 */
export type OutboxChange = {
  account: string;
  added: string[];
  gone: string[];
  cancelled?: string[];
  items?: { item: Outgoing; message?: { id: string; peer?: string; at: number } }[];
  /** What is stored changed though the outbox did not: messages deleted or brought in, a friend moved. */
  changed?: boolean;
  moved?: { old: string; to: string };
  /** A person's mark against AIs changed: a tab that missed their card would write its older list over it. */
  mark?: { pubkey: string; noai: boolean; at: number; clock?: CardClock };
};

/** How the message of an entry was stored when the entry was first missed. */
export type Unseen = { id: string; before: 'none' | 'pending' | 'sent' };
const followers = new Set<(c: OutboxChange) => void>();
// Kept from the start of the app: a notice may come before the account's screen has loaded its outbox.
const takenPhotos = new Map<string, PhotoTaken>();
const takers = new Set<(t: PhotoTaken) => void>();
const photos: BroadcastChannel | null = (() => {
  try {
    if (typeof BroadcastChannel !== 'function') return null;
    const c = new BroadcastChannel('tegami-outbox');
    (c as unknown as { unref?: () => void }).unref?.();
    c.onmessage = (e: MessageEvent) => {
      const d = e.data as OutboxChange | null;
      if (d && typeof d.account === 'string' && Array.isArray(d.added) && Array.isArray(d.gone)) {
        for (const follow of [...followers]) follow(d);
        return;
      }
      const t = e.data as PhotoTaken | null;
      if (!t || typeof t.account !== 'string' || typeof t.localId !== 'string' || typeof t.rumorId !== 'string') return;
      takenPhotos.set(t.localId, t);
      for (const take of [...takers]) take(t);
    };
    return c;
  } catch {
    return null;
  }
})();

export function announcePhoto(t: PhotoTaken) {
  try {
    photos?.postMessage(t);
  } catch {
    // The channel is closed: the other tabs read it when they next open.
  }
}

/** What another tab said this entry became. */
export const takenPhoto = (localId: string) => takenPhotos.get(localId);

export function onPhotoTaken(take: (t: PhotoTaken) => void) {
  takers.add(take);
  return () => {
    takers.delete(take);
  };
}

// ---------- other tabs share the outbox ----------
// Each tab holds the list in memory and saves all of it, so a tab has to take in what another one wrote, or its
// next save drops it. Told only once it is written; what a tab takes in this way it does not tell again.

export function announceOutbox(c: OutboxChange) {
  if (!c.added.length && !c.gone.length && !c.changed) return;
  try {
    photos?.postMessage(c);
  } catch {
    // The channel is closed: the other tabs read it when they next open.
  }
}

export function onOutboxChange(follow: (c: OutboxChange) => void) {
  followers.add(follow);
  return () => {
    followers.delete(follow);
  };
}

/**
 * Listens from before a screen reads its outbox, so nothing told while it loads is lost. What arrives is kept
 * until the screen takes it; `take` hands it over in order and returns the way to stop taking (what arrives
 * then is kept again). `close` ends the listening and drops what is kept.
 */
export function collectNotices() {
  let kept: OutboxChange[] = [];
  let taker: ((c: OutboxChange) => void) | null = null;
  const stop = onOutboxChange((c) => (taker ? taker(c) : kept.push(c)));
  return {
    take(follow: (c: OutboxChange) => void) {
      taker = follow;
      kept.splice(0).forEach(follow);
      return () => {
        taker = null;
      };
    },
    close() {
      stop();
      kept = [];
      taker = null;
    },
  };
}

/**
 * Which of these entries or messages were cancelled, going by the marks on the device (lib/at-rest.ts), under
 * their id or the one a photo had before. None when the marks cannot be read in time: sending does not stop for it.
 */
export async function cancelledOf(list: { id: string; was?: string }[], read: (ids: string[]) => Promise<ReadonlySet<string>>, wait = 2000): Promise<Set<string>> {
  if (!list.length) return new Set();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const slow = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('slow')), wait)));
    const marked = await Promise.race([read(list.flatMap((o) => (o.was ? [o.id, o.was] : [o.id]))), slow]);
    return new Set(list.filter((o) => marked.has(o.id) || (o.was && marked.has(o.was))).map((o) => o.id));
  } catch {
    return new Set();
  } finally {
    clearTimeout(timer);
  }
}

type Skip = (x: { id: string; peer: string; at: number }) => boolean;

const unasked = ({ ask: _, ...rest }: Outgoing): Outgoing => rest;

/**
 * This tab's list after another tab's change. `out`: entries this tab took out, or was told are gone.
 * `sure`: entries this tab is to send whatever is stored: retried or waited for here, or told of as live.
 */
export function followedOutbox(mine: Outgoing[], stored: Outgoing[], out: ReadonlySet<string>, skip: Skip, sure: ReadonlySet<string> = new Set()): Outgoing[] {
  const have = new Set(mine.map((o) => o.id));
  const asked = new Set(stored.filter((o) => o.ask).map((o) => o.id));
  // Everything stored, not only what was named: a save from here must not drop an entry whose notice is still coming.
  const fresh = stored.filter((o) => !have.has(o.id) && !skip(o));
  return [...mine, ...fresh]
    .map((o) => (sure.has(o.id) ? (o.ask ? unasked(o) : o) : asked.has(o.id) && !o.ask ? { ...o, ask: true as const } : o))
    .filter((o) => !out.has(o.id))
    .sort((a, b) => a.at - b.at);
}

type Bubble = { id: string; peer: string; at: number; pending?: string; file?: unknown; was?: string; notice?: unknown; call?: unknown };

/**
 * Only a message with a bubble has "send again" and "delete" under it. An entry without one (a change to a
 * group, leaving it) is never held for the person to ask: it would stay for good.
 */
const askable = (row: Bubble | undefined) => !!row && !row.notice && !row.call;

/**
 * The list as written to this device. One waiting to be judged is stored as to be asked about, so that a tab
 * closed meanwhile neither sends it by itself nor shows it as sent. One that cannot be asked about is stored
 * as it is, and one with no message (cancelled) is left out.
 */
export function storedBox(list: Outgoing[], held: ReadonlySet<string>, rows: Bubble[]): Outgoing[] {
  return list.flatMap((o) => {
    if (!held.has(o.id) || o.peer.endsWith('#leave')) return [o];
    const row = rows.find((m) => m.id === o.id);
    if (!row) return [];
    return [askable(row) ? { ...o, ask: true as const } : o];
  });
}

/**
 * What the other tabs are told once a wait has been judged: the live entries, so they take off the mark stored
 * meanwhile, and the ids now to be asked about, so they read that before they next save or send.
 */
export function judgedNotice<M extends Bubble>(account: string, ids: ReadonlySet<string>, list: Outgoing[], held: ReadonlySet<string>, rows: M[]): OutboxChange | null {
  const judged = list.filter((o) => ids.has(o.id) && !held.has(o.id));
  if (!judged.length) return null;
  const items = judged.filter((o) => !o.ask).map((item) => ({ item, message: rows.find((m) => m.id === item.id) }));
  return { account, added: judged.map((o) => o.id), gone: [], cancelled: [], items: items as OutboxChange['items'] };
}

/** What is stored, with the entries a notice carries that are not stored (yet). The stored copy wins. */
export function withNoticed<M extends Bubble>(box: Outgoing[], stored: M[], items: OutboxChange['items']) {
  const boxed = [...box];
  const theirs = [...stored];
  for (const { item, message } of Array.isArray(items) ? items : []) {
    if (typeof item?.id !== 'string' || !Array.isArray(item.wraps) || !Array.isArray(item.done)) continue;
    if (!boxed.some((o) => o.id === item.id)) boxed.push(item);
    if (message?.id === item.id && !theirs.some((m) => m.id === item.id)) theirs.push(message as M);
  }
  return { box: boxed, theirs };
}

/**
 * This tab's messages after another tab's change: everything either tab has, by id. A save from here writes the
 * whole list, so a row only the other tab has must not be left out. `skip`: deleted, cleared or cancelled, not
 * taken back from storage. An entry that is gone was sent when its message is stored (the mark comes off), and
 * given up when it is not, or when it is named in `cancelled` (the bubble goes). Without that field (an older
 * tab) a message stored as waiting stays waiting. Of two rows with one id, the one further along is kept.
 */
export function followedMessages<M extends Bubble>(mine: M[], stored: M[], gone: string[], skip: Skip, cancelled?: string[]): M[] {
  const theirs = new Map(stored.map((m) => [m.id, m]));
  const dropped = new Set(cancelled);
  const left = new Set(gone);
  const out = new Set(gone.filter((id) => !dropped.has(id) && (cancelled || !theirs.get(id)?.pending)));
  const sent = (m: M): M => {
    const { pending: _, ...rest } = m;
    return rest as M;
  };
  const further = (m: M, other: M | undefined) => (other && ((m.pending && !other.pending) || (!m.file && other.file)) ? other : m);
  const next: M[] = [];
  const have = new Set<string>();
  for (const m of mine) {
    if (dropped.has(m.id) || (left.has(m.id) && !theirs.has(m.id))) continue;
    const kept = further(m, theirs.get(m.id));
    have.add(m.id);
    next.push(out.has(m.id) && kept.pending ? sent(kept) : kept);
  }
  for (const m of stored) {
    if (have.has(m.id) || dropped.has(m.id) || skip(m)) continue;
    have.add(m.id);
    next.push(out.has(m.id) && m.pending ? sent(m) : m);
  }
  return next.sort((a, b) => a.at - b.at);
}

// ---------- taking a notice in ----------

/**
 * `opening`: the first look after loading, with the ids of the outbox entries read then. `waited`: entries this
 * tab held back (unseenWait), to be judged by what is stored now.
 */
export type FollowNotice = OutboxChange & { opening?: string[]; waited?: Unseen[] };

/** What the screen of an open account lends to followNotice. */
export type FollowTab<M extends Bubble> = {
  account: string;
  alive(): boolean;
  /** A record as it is stored now (lib/at-rest.ts, peekStored). */
  peek(name: 'outbox' | 'messages' | 'cleared' | 'deleted'): Promise<string | null>;
  outbox: { current: Outgoing[] };
  tookOut: Set<string>;
  dropped: Set<string>;
  deleted: { current: Set<string> };
  cleared: { current: Record<string, number> };
  /** Takes this as the outbox, without telling the other tabs. `write`: false when it is stored so already. */
  keep(list: Outgoing[], write: boolean): void;
  /** Shows the messages `update` makes of those on the screen, and stores them when `write` says so. */
  show(update: (prev: M[]) => M[], write: (shown: M[]) => boolean): Promise<void>;
  /** Ids seen written to this device (see lookBeforeSend). */
  stored: Set<string>;
  /** See followedOutbox. */
  sure: Set<string>;
  /** Asked for by the person while it was waited for (retrySend). */
  pressed?: Set<string>;
  /** How long to wait for the other tabs' turn before going on without it. */
  lockWait?: number;
  /** Waits until what was saved from this tab is written; false when it could not be. */
  written(): Promise<boolean>;
  /** The `waited` entries are judged: what is saved from now on holds them again. */
  release?(ids: string[]): void;
  /** Those of these that are marked as cancelled on this device (cancelledOf). */
  cancelled?(list: { id: string; was?: string }[]): Promise<Set<string>>;
  /** What was judged is written, so these may wait again the next time they are missed. */
  settled?(ids: string[]): void;
};

/** The same rows, whatever the order of the rows and of their fields. */
export function sameRows(a: { id: string }[], b: { id: string }[]) {
  // Cheapest first: the count, the ids, then each row. Fields are put in order only for a row that differs.
  if (a.length !== b.length) return false;
  const theirs = new Map(b.map((row) => [row.id, row]));
  if (theirs.size !== b.length) return false;
  const pairs: [object, object][] = [];
  for (const row of a) {
    const other = theirs.get(row.id);
    if (!other) return false;
    theirs.delete(row.id);
    pairs.push([row, other]);
  }
  const sorted = (_: string, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);
  return pairs.every(([x, y]) => JSON.stringify(x) === JSON.stringify(y) || JSON.stringify(x, sorted) === JSON.stringify(y, sorted));
}

/**
 * Takes in what another tab of this account put in the outbox or took out of it. One tab of an account at a
 * time reads, merges and writes, and nothing is written when that changes nothing. Without Web Locks (the
 * phone apps) there is no other tab. A tab that stands still is waited for only so long.
 */
export async function followNotice<M extends Bubble>(told: FollowNotice, tab: FollowTab<M>) {
  if (!tab.alive() || told.account !== tab.account) return;
  // Before any wait: what was cancelled elsewhere is not sent from here, whatever happens to the rest.
  if (told.cancelled) {
    for (const id of told.cancelled) tab.dropped.add(id);
    for (const id of told.gone) tab.tookOut.add(id);
    const out = new Set([...told.gone, ...told.cancelled]);
    if (tab.outbox.current.some((o) => out.has(o.id))) {
      tab.keep(tab.outbox.current.filter((o) => !out.has(o.id)), false);
    }
    // The bubbles go too: the merge below may not get to read this device. It stores them.
    const bubbles = new Set(told.cancelled);
    if (bubbles.size) void tab.show((prev) => prev.filter((m) => !bubbles.has(m.id)), () => false);
  }
  // Named without `ask` in a notice: the tab that told it is sending it (retried there, or judged live).
  const live = new Set((Array.isArray(told.items) ? told.items : []).filter(({ item }) => item && !item.ask).map(({ item }) => item.id));
  const freed = tab.outbox.current.filter((o) => o.ask && live.has(o.id));
  if (freed.length) {
    for (const o of freed) tab.sure.add(o.id);
    tab.keep(tab.outbox.current.map((o) => (o.ask && live.has(o.id) ? unasked(o) : o)), false);
  }
  const release = await holdLock(`tegami-follow:${told.account}`, false, tab.lockWait ?? LOCK_WAIT_MS);
  try {
    await merge(told, tab);
  } finally {
    await release!();
  }
}

async function merge<M extends Bubble>(told: FollowNotice, tab: FollowTab<M>) {
  const { account, items, opening, waited } = told;
  let { gone, cancelled } = told;
  if (!tab.alive() || account !== tab.account) return;
  const read = async () => ({
    box: JSON.parse((await tab.peek('outbox')) ?? '[]') as Outgoing[],
    theirs: JSON.parse((await tab.peek('messages')) ?? '[]') as M[],
  });
  let box: Outgoing[];
  let theirs: M[];
  let cleared: Record<string, number>;
  let deleted: string[];
  let stored: { box: Outgoing[]; theirs: M[] };
  let down = true;
  try {
    // What was loaded is compared with the device only when this tab's own writes are down.
    if (opening || waited) down = await tab.written();
    ({ box, theirs } = await read());
    cleared = JSON.parse((await tab.peek('cleared')) ?? '{}') as Record<string, number>;
    deleted = JSON.parse((await tab.peek('deleted')) ?? '[]') as string[];
    // Looked at again once this tab's own waiting writes are down: that is what the merge has to differ from.
    await tab.written();
    stored = await read();
    for (const o of stored.box) tab.stored.add(o.id);
  } catch {
    if (!tab.alive()) return;
    // What the notice carries is shown all the same: a photo that changed its id keeps its bubble and entry.
    await showNoticed(tab, items);
    return;
  }
  if (!tab.alive()) return;
  const ask = new Set<string>();
  const judged: string[] = [];
  if (waited) {
    const sent: string[] = [];
    const erasedHere: string[] = [];
    for (const { id, before } of waited) {
      judged.push(id);
      const item = tab.outbox.current.find((o) => o.id === id);
      // Taken out meanwhile: it goes on as it is.
      if (!item) continue;
      const row = theirs.find((m) => m.id === id);
      const upTo = Math.max(cleared[item.peer] ?? 0, tab.cleared.current[item.peer] ?? 0);
      // A photo that got its real id elsewhere: the old one goes, the new one is taken from what is stored.
      if (box.some((o) => o.was === id) || theirs.some((m) => m.was === id)) erasedHere.push(id);
      else if (deleted.includes(id) || tab.deleted.current.has(id) || item.at <= upTo) erasedHere.push(id);
      // Stored again by another tab: it goes on. One stored as to be asked about (storedBox, from here or
      // another tab) says nothing yet. Leaving a group has no message, and sending it again does no harm.
      else if (box.some((o) => o.id === id && !o.ask) || item.peer.endsWith('#leave')) continue;
      else if (before === 'sent' || (row && !row.pending)) sent.push(id);
      // Asked to be sent again during the wait: it goes, and is not asked about.
      else if (tab.pressed?.has(id)) continue;
      else if (before === 'none' || !row) ask.add(id);
    }
    gone = [...gone, ...sent, ...erasedHere];
    cancelled = [...(cancelled ?? []), ...erasedHere];
    tab.release?.(judged);
  }
  if (opening && down) {
    // Gone from the stored outbox since this screen read it: sent when its message is stored, cancelled if not.
    const boxed = new Set(box.map((o) => o.id));
    const rows = new Set(theirs.map((m) => m.id));
    const left = opening.filter((id) => !boxed.has(id));
    gone = [...gone, ...left];
    cancelled = [...(cancelled ?? []), ...left.filter((id) => !rows.has(id))];
  }
  ({ box, theirs } = withNoticed(box, theirs, items));
  // What was cancelled leaves, whatever is stored and whether or not the word of it arrived.
  const marked = (await tab.cancelled?.([...tab.outbox.current, ...box, ...theirs.filter((m) => m.pending)])) ?? new Set<string>();
  if (!tab.alive()) return;
  for (const id of marked) (tab.tookOut.add(id), tab.dropped.add(id), ask.delete(id));
  box = box.filter((o) => !marked.has(o.id));
  theirs = theirs.filter((m) => !marked.has(m.id));
  // From a tab that does not say what was cancelled, one still stored as waiting is not taken as sent.
  for (const id of gone) if (cancelled || !theirs.find((m) => m.id === id)?.pending) tab.tookOut.add(id);
  // What another tab deleted or cleared leaves this one too.
  const erased = new Set(deleted.filter((id) => !tab.deleted.current.has(id)));
  const upTo = Object.fromEntries(Object.entries(cleared).filter(([room, at]) => at > (tab.cleared.current[room] ?? 0)));
  tab.deleted.current = new Set([...tab.deleted.current, ...erased]);
  tab.cleared.current = { ...tab.cleared.current, ...upTo };
  for (const id of cancelled ?? []) tab.dropped.add(id);
  const skip = (x: { id: string; peer: string; at: number }) => tab.dropped.has(x.id) || tab.deleted.current.has(x.id) || x.at <= (tab.cleared.current[x.peer] ?? 0);
  // The same (followNotice) for one only the stored copy asks about.
  for (const { item } of Array.isArray(items) ? items : []) {
    if (item && !item.ask && box.some((o) => o.id === item.id && o.ask)) tab.sure.add(item.id);
  }
  for (const id of ask) tab.sure.delete(id);
  let next = followedOutbox(tab.outbox.current, box, tab.tookOut, skip, tab.sure);
  if (ask.size) {
    const shown = new Map<string, M>();
    await tab.show(
      (prev) => {
        for (const m of prev) if (ask.has(m.id)) shown.set(m.id, m);
        return prev;
      },
      () => false,
    );
    for (const id of [...ask]) {
      const row = shown.get(id) ?? theirs.find((m) => m.id === id && m.notice);
      // With no row at all it was cancelled. A group's line has no buttons to ask with: it goes as it is.
      if (!row) tab.tookOut.add(id);
      else if (!askable(row)) ask.delete(id);
    }
    next = next.filter((o) => !tab.tookOut.has(o.id)).map((o) => (ask.has(o.id) ? { ...o, ask: true as const } : o));
  }
  const asked = new Set(next.filter((o) => o.ask).map((o) => o.id));
  const writeBox = !sameRows(next, stored.box);
  tab.keep(next, writeBox);
  let writeRows = false;
  await tab.show(
    (prev) => {
      const here = prev.filter(
        (m) => !erased.has(m.id) && !marked.has(m.id) && !tab.deleted.current.has(m.id) && !(m.at <= (upTo[m.peer] ?? 0)) && !(!m.pending && m.at <= (tab.cleared.current[m.peer] ?? 0)),
      );
      // What is not sent by itself shows so, with the buttons under it.
      return followedMessages(here, theirs, gone, skip, cancelled).map((m) => (ask.has(m.id) || (asked.has(m.id) && m.pending) ? { ...m, pending: 'unsent' } : m));
    },
    (shown) => (writeRows = !sameRows(shown, stored.theirs)),
  );
  // The lock is kept until it is stored, so the next tab reads it.
  const down2 = writeBox || writeRows ? await tab.written() : true;
  if (waited && down2 && tab.alive()) tab.settled?.(judged);
}

async function showNoticed<M extends Bubble>(tab: FollowTab<M>, items: OutboxChange['items']) {
  const { box, theirs } = withNoticed<M>([], [], items);
  const marked = (await tab.cancelled?.(box)) ?? new Set<string>();
  const kept = box.filter((o) => !marked.has(o.id) && !tab.dropped.has(o.id) && !tab.tookOut.has(o.id));
  const fresh = kept.filter((o) => !tab.outbox.current.some((mine) => mine.id === o.id));
  if (fresh.length) tab.keep([...tab.outbox.current, ...fresh].sort((a, b) => a.at - b.at), false);
  const rows = theirs.filter((m) => kept.some((o) => o.id === m.id));
  if (rows.length) await tab.show((prev) => [...prev, ...rows.filter((r) => !prev.some((m) => m.id === r.id))].sort((a, b) => a.at - b.at), () => false);
}

/**
 * What a send looks at first. `stored`: ids seen written to this device. `peekRows`: the messages as stored at
 * this moment, read now and opened only when asked.
 */
export type SendTab = {
  box(): Outgoing[];
  stored: Set<string>;
  /** See followedOutbox. What is returned here is added to it. */
  sure: Set<string>;
  /** Asked for by the person while it was waited for (retrySend). */
  pressed?: Set<string>;
  peek(name: 'outbox' | 'messages'): Promise<string | null>;
  peekRows?(): Promise<() => Promise<string | null>>;
  /** The stored outbox as just read. */
  read?(there: Outgoing[]): void;
  /** These are stored as to be asked about (by another tab): not to be sent from here. */
  ask(ids: string[]): void;
  lookWait?: number;
};

/**
 * Whether the other tabs are told of a change: once it is written, and also when the write has not answered
 * in time (the entries go with the notice). False only when it could not be written.
 */
export async function writtenOrLate(written: Promise<boolean>, ms = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((res) => (timer = setTimeout(res, ms, true)));
  return Promise.race([written, late]).finally(() => clearTimeout(timer));
}

/**
 * The stored entries this tab does not have, read now, to be written along with the held ones. Null when they
 * cannot be read: then nothing is to be written, as an older copy could leave theirs out.
 */
export async function storedElsewhere(peek: () => Promise<string | null>, mine: () => Outgoing[], out: (id: string) => boolean, wait = 2000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const slow = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('slow')), wait)));
    const there = JSON.parse((await Promise.race([peek(), slow])) ?? '[]') as Outgoing[];
    const here = new Set(mine().map((o) => o.id));
    return there.filter((o) => !here.has(o.id) && !out(o.id));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Another tab of this account can exist (the phone apps have neither). */
export const otherTabsPossible = () => !!globalThis.navigator?.locks && typeof globalThis.BroadcastChannel === 'function';

/**
 * A send may run before the notice that another tab cancelled or sent an entry. Entries that were written to
 * this device and are no longer in the stored outbox are returned, to wait for that notice (unseenWait), with
 * how their messages were stored then: what this tab saves afterwards does not change that. When the outbox cannot be read, or not soon, nothing is returned: sending does not stop for it.
 */
export async function lookBeforeSend(tab: SendTab): Promise<Unseen[]> {
  if (!otherTabsPossible()) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const slow = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('slow')), tab.lookWait ?? 2000)));
    // Both are read at once, before anything saved from here meanwhile is written.
    const rows = tab.peekRows ? tab.peekRows() : tab.peek('messages').then((t) => async () => t);
    rows.catch(() => {});
    const text = await Promise.race([tab.peek('outbox'), slow]);
    const theirs = JSON.parse(text ?? '[]') as Outgoing[];
    tab.read?.(theirs);
    const asked = new Set(theirs.filter((o) => o.ask).map((o) => o.id));
    const toAsk = tab.box().filter((o) => !o.ask && asked.has(o.id) && !tab.sure.has(o.id));
    if (toAsk.length) tab.ask(toAsk.map((o) => o.id));
    const there = new Set(theirs.map((o) => o.id));
    const unseen = tab.box().filter((o) => !o.ask && tab.stored.has(o.id) && !there.has(o.id));
    if (!unseen.length) return [];
    const list = JSON.parse((await Promise.race([rows.then((open) => open()), slow])) ?? '[]') as Bubble[];
    const found = unseen.map(({ id }): Unseen => {
      const row = list.find((m) => m.id === id);
      return { id, before: !row ? 'none' : row.pending ? 'pending' : 'sent' };
    });
    for (const { id } of found) (tab.stored.delete(id), tab.sure.add(id), tab.pressed?.delete(id));
    return found;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Entries that are gone from the stored outbox, held back from sending for a while. Not being stored does not
 * say why: another tab may have cancelled or sent them, or may have saved an older list over them. A notice
 * says the first (followNotice takes the entry out); `over` is called when the wait ends, and the entries stay
 * held until they have been judged (`release`). One that was judged and written (`done`) may wait again.
 * The wait is counted in timer ticks, not by the clock, so a tab that was stopped waits after it wakes: a tick
 * that came very late does not count, unless the one before was late too (a tab in the background whose timers
 * run far apart). `busy`: notices are still being taken in.
 */
export function unseenWait(over: (unseen: Unseen[]) => void, busy: () => boolean, tick = 1000, ticks = 3) {
  const held = new Set<string>();
  const waited = new Set<string>();
  const retried = new Set<string>();
  const asked = new Map<string, Unseen>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const arm = (ids: string[]) => {
    let left = ticks;
    let wasLate = false;
    const step = () => {
      const from = Date.now();
      const timer = setTimeout(() => {
        timers.delete(timer);
        const late = Date.now() - from > 2 * tick;
        if (!late || wasLate) left -= 1;
        wasLate = late;
        if (left > 0 || busy()) return step();
        over(ids.map((id) => asked.get(id)!));
      }, tick);
      timers.add(timer);
    };
    step();
  };
  const release = (ids: string[]) => {
    for (const id of ids) held.delete(id);
  };
  return {
    held: held as ReadonlySet<string>,
    add(unseen: Unseen[]) {
      const fresh = unseen.filter((u) => !waited.has(u.id));
      if (!fresh.length) return;
      for (const u of fresh) (held.add(u.id), waited.add(u.id), asked.set(u.id, u));
      arm(fresh.map((u) => u.id));
    },
    release,
    done(ids: string[]) {
      release(ids);
      for (const id of ids) (waited.delete(id), retried.delete(id));
    },
    /**
     * For entries that were not judged (this device could not be read, or the job did not end): one more wait.
     * After that they are let go, and sent. Those already let go are left alone.
     */
    again(judged: string[]) {
      const ids = judged.filter((id) => held.has(id));
      const more = ids.filter((id) => !retried.has(id));
      release(ids.filter((id) => retried.has(id)));
      for (const id of more) retried.add(id);
      if (more.length) arm(more);
    },
    close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

const LOCK_WAIT_MS = 5000;
const JOB_WAIT_MS = 10_000;

/**
 * Notices are taken in one at a time: each reads what is stored and writes over it. Nothing is sent while
 * one is waiting (a later one may cancel what an earlier one added); once all are in, `flush` runs once.
 * A job that does not end is waited for only so long: the next one starts, and it merges into what is on
 * the screen whenever it does end.
 */
export function noticeQueue(flush: () => void, jobWait = JOB_WAIT_MS) {
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  let wanted = false;
  return {
    /** True while sending has to wait. Asking counts: `flush` then runs when the waiting is over. */
    hold() {
      if (waiting) wanted = true;
      return waiting > 0;
    },
    add(told: OutboxChange, job: () => Promise<unknown>) {
      waiting++;
      if (told.added.length) wanted = true;
      last = last.then(
        () =>
          new Promise<void>((next) => {
            let counted = false;
            const over = () => {
              if (counted) return;
              counted = true;
              clearTimeout(timer);
              next();
              if (--waiting || !wanted) return;
              wanted = false;
              flush();
            };
            const timer = setTimeout(over, jobWait);
            void Promise.resolve()
              .then(job)
              .catch(() => {})
              .then(() => {
                // Ended after its time: what it added has not been sent by anyone yet.
                if (counted && !waiting && told.added.length) flush();
                over();
              });
          }),
      );
      return last;
    },
  };
}

// ---------- a send that outlived its account ----------

type Shown = { id: string; at: number };
/** Takes a late send into the open account's screen. False when that screen is gone. */
type Receiver = (item: Outgoing, message: Shown) => boolean;
const receivers = new Map<string, Receiver>();
const late = new Map<string, { held: Held; item: Outgoing; message: Shown }[]>();

const listOf = <T>(json: string | null): T[] => (json ? (JSON.parse(json) as T[]) : []);

/**
 * Leaves a send in the account it began in, which is no longer on the screen: the outbox
 * entry and the message, sent when that account is open again. `keepPhoto` keeps the bytes
 * first; nothing is added until it has (an entry without its photo could never be sent).
 * What cannot be written stays in memory and is tried again until it is.
 */
export async function leaveSend(held: Held, item: Outgoing, message: Shown, keepPhoto?: () => Promise<void>) {
  const account = held.account;
  const left = { held, item, message };
  let photoKept = !keepPhoto;
  let waiting = false;
  const forget = () => late.set(account, (late.get(account) ?? []).filter((w) => w !== left));
  const wait = () => {
    waiting = true;
    if (!late.get(account)?.includes(left)) late.set(account, [...(late.get(account) ?? []), left]);
  };
  const onScreen = () => atRestOpen(account) && !!receivers.get(account)?.(item, message);
  const deliver = async () => {
    if (heldGone(held)) return forget();
    if (!photoKept) {
      await keepPhoto!(); // without one the change is queued at once
      photoKept = true;
    }
    if (onScreen()) return forget();
    const result = await changeLeft(held, [
      // The outbox first: without its message an entry is dropped, while a message without its
      // entry would look sent.
      ['outbox', (json) => {
        const list = listOf<Outgoing>(json);
        return JSON.stringify(list.some((o) => o.id === item.id) ? list : [...list, item]);
      }],
      ['messages', (json) => {
        const list = listOf<Shown>(json);
        return JSON.stringify(list.some((m) => m.id === message.id) ? list : [...list, message].sort((a, b) => a.at - b.at));
      }],
    ]);
    if (result === 'gone') return forget();
    // Written with nothing on a screen holding it, so the other tabs are told from here. Opened again
    // ('open'): the screen that takes it tells them.
    if (result === 'written') {
      forget();
      return announceOutbox({ account, added: [item.id], gone: [], cancelled: [], items: [{ item, message }] });
    }
    // Stored already; its screen takes it, now or as soon as it has loaded.
    if (onScreen()) return forget();
    wait();
  };
  const again = async (failures: number): Promise<void> => {
    // Taken by a screen meanwhile.
    if (waiting && !late.get(account)?.includes(left)) return;
    try {
      await deliver();
    } catch {
      if (heldGone(held)) return void forget();
      if (photoKept) wait();
      const timer = setTimeout(() => void again(failures + 1), backoff(failures));
      (timer as { unref?: () => void }).unref?.(); // the tests end without waiting for it
    }
  };
  if (!heldGone(held)) await again(1);
}

/** Registers the loaded screen of an account, and hands it what came in before. Returns the way to stop. */
export function receiveLateSends(account: string, receive: Receiver) {
  receivers.set(account, receive);
  const waiting = late.get(account) ?? [];
  late.delete(account);
  for (const w of waiting) if (!heldGone(w.held)) receive(w.item, w.message);
  return () => {
    if (receivers.get(account) === receive) receivers.delete(account);
  };
}

/** Retry waits: 2 s, 4 s, 8 s … up to a minute. */
export function backoff(failures: number) {
  return Math.min(60_000, 2000 * 2 ** Math.max(0, failures - 1));
}

type Auth = (t: EventTemplate) => Promise<ReturnType<typeof finalizeEvent>>;

/** Sends one envelope. True when at least one relay accepted it. Never throws. */
export async function publishOne(pool: SimplePool, relays: string[], wrap: NostrEvent, onauth: Auth | undefined, ms = 15_000, heard?: (why: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sent = Promise.any(pool.publish(relays, wrap, { onauth }));
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error('timeout')), ms);
    });
    await Promise.race([sent, late]);
    return true;
  } catch (e) {
    heard?.(e);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** publishOne, and `note` that it went: only when a relay took it, so one that did not go is sent again. */
export async function publishNoted(pool: SimplePool, relays: string[], wrap: NostrEvent, onauth: Auth | undefined, note: () => void, ms?: number) {
  if (await publishOne(pool, relays, wrap, onauth, ms)) note();
}

/** What the relay takes in one message (max_message_length). Over it there is no OK, only a NOTICE. */
const MAX_MESSAGE = 128 * 1024;

/** True when one of these envelopes can never reach the relay. Its JSON is ASCII but for tags. */
export function tooLarge(wraps: NostrEvent[]) {
  return wraps.some((w) => JSON.stringify(['EVENT', w]).length > MAX_MESSAGE);
}

/**
 * publishOne, for an envelope kept in the outbox. 'never': the same envelope would be refused again
 * (too large, or the relay calls it invalid). Anything else that fails is tried again later.
 */
export async function publishKept(pool: SimplePool, relays: string[], wrap: NostrEvent, onauth: Auth | undefined, ms?: number): Promise<'sent' | 'later' | 'never'> {
  if (tooLarge([wrap])) return 'never';
  let reasons: unknown[] = [];
  const heard = (e: unknown) => {
    reasons = e instanceof AggregateError ? e.errors : [e];
  };
  if (await publishOne(pool, relays, wrap, onauth, ms, heard)) return 'sent';
  return reasons.length && reasons.every((e) => e instanceof Error && e.message.startsWith('invalid:')) ? 'never' : 'later';
}
