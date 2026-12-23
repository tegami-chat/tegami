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

import { atRestOpen, changeClosed, heldGone, type Held } from './at-rest';
import { k, load, save } from './storage';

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
};


export function loadOutbox(): Outgoing[] {
  return load<Outgoing[]>(k('outbox'), []);
}

export function saveOutbox(list: Outgoing[]) {
  save(k('outbox'), list);
}

/** What may be tried now: a photo still uploading for the first time is left to that upload. */
export function readyToSend(list: Outgoing[], uploading: ReadonlySet<string>) {
  return list.filter((o) => !uploading.has(o.id));
}

/**
 * How one try at one entry ended. later: not now (the connection, the server), so sending stops and waits.
 * never: this entry cannot be sent as it is, so the next one is tried. aside: this entry cannot be sent now
 * (its photo cannot be read), so the next one is tried and this one again later. elsewhere: another tab is on it.
 */
export type Tried = 'sent' | 'later' | 'never' | 'aside' | 'elsewhere';

/** One round over what is waiting, oldest first. False when something is left to be tried again later. */
export async function sendRound(list: () => Outgoing[], held: () => ReadonlySet<string>, attempt: (item: Outgoing) => Promise<Tried>, never: (id: string) => void) {
  const seen = new Set<string>();
  let aside = false;
  // Looked up each time: what is written while the round runs is sent in it too.
  for (;;) {
    const fresh = readyToSend(list(), held()).find((o) => !seen.has(o.id));
    if (!fresh) return !aside;
    seen.add(fresh.id);
    const tried = await attempt(fresh);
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
export function holdLock(name: string, ifAvailable = false): Promise<(() => Promise<void>) | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(async () => {});
  return new Promise((got) => {
    const done: Promise<void> = locks
      .request(name, { ifAvailable }, (lock) => {
        if (!lock) return got(null);
        return new Promise<void>((release) => got(() => (release(), done)));
      })
      .then(
        () => {},
        () => got(async () => {}), // Refused (a page that may not use locks): go on without one.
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
};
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
  if (!c.added.length && !c.gone.length) return;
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

type Skip = (x: { id: string; peer: string; at: number }) => boolean;

/** This tab's list after another tab's change. `out`: entries this tab took out, or was told are gone. */
export function followedOutbox(mine: Outgoing[], stored: Outgoing[], out: ReadonlySet<string>, skip: Skip): Outgoing[] {
  const have = new Set(mine.map((o) => o.id));
  // Everything stored, not only what was named: a save from here must not drop an entry whose notice is still coming.
  const fresh = stored.filter((o) => !have.has(o.id) && !skip(o));
  return [...mine, ...fresh].filter((o) => !out.has(o.id)).sort((a, b) => a.at - b.at);
}

type Bubble = { id: string; peer: string; at: number; pending?: string; file?: unknown };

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
 * first; when it fails nothing is added (an entry without its photo could never be sent).
 */
export async function leaveSend(held: Held, item: Outgoing, message: Shown, keepPhoto?: () => Promise<void>) {
  if (heldGone(held)) return;
  try {
    if (keepPhoto) await keepPhoto(); // without one the change is queued at once
    const result = await changeClosed(held, [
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
    // Written: nothing on a screen holds it, so the other tabs are told from here. Opened again meanwhile
    // ('open'): the screen that takes it tells them.
    if (result === 'written') announceOutbox({ account: held.account, added: [item.id], gone: [], cancelled: [], items: [{ item, message }] });
    if (result !== 'open') return;
    // Opened again meanwhile: its screen takes it, now or as soon as it has loaded.
    if (atRestOpen(held.account) && receivers.get(held.account)?.(item, message)) return;
    late.set(held.account, [...(late.get(held.account) ?? []), { held, item, message }]);
  } catch {
    // No room to keep it: there is nowhere left to say so, the account is not on the screen.
  }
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
export async function publishOne(pool: SimplePool, relays: string[], wrap: NostrEvent, onauth: Auth | undefined, ms = 15_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sent = Promise.any(pool.publish(relays, wrap, { onauth }));
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error('timeout')), ms);
    });
    await Promise.race([sent, late]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
