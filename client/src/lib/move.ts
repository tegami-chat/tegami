// Moving to a new key (when the key was lost or stolen).
//
// Whoever holds the old key can do everything the old account could, so a friend's app never switches by
// itself. The move is told to each friend as a notice (MOVE_KIND) signed by both keys: the old one and the
// new one. The friend's chat then says the person reports a move, and only when the friend presses
// 「切り替える」 does the contact's key change. Until then nothing changes for the friend.
//
// The move itself runs in two parts, so that nothing that cannot be undone happens before the new account
// is stored on this device: the open (old) account makes the new key and what goes into the new account
// (startMove in tegami.tsx), then the app opens an empty account here and holds the job in memory
// (setPendingMove); the new account, once opened, runs runMove (the effect in tegami.tsx): the history is
// written and read back, the friends are told from the old key, what came to the old key meanwhile is brought
// over too, and only then is the old account deleted.
// A step that fails stops there and the old account and its recovery backup stay. A page reload in between
// loses the job and leaves the old account as it was.

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { makeAuthEvent } from 'nostr-tools/nip42';
import { getPublicKey, finalizeEvent, verifyEvent, type NostrEvent } from 'nostr-tools/pure';

import { catchUp, type Page } from './catch-up';
import { GROUP_KIND } from './groups';
import type { AiGroups } from './ai-actions';
import type { History } from './history';
import type { Message } from './tegami';
import type { Bundle } from './transfer';

/** Rumor kind of the notice 「新しいアカウントに引っ越しました」, sent to each friend. */
export const MOVE_KIND = 10107;
/** A notice older than this is not shown. */
export const MOVE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

const HEX = /^[0-9a-f]{64}$/;

export type PendingMove = {
  /** The old key: kept only in memory, used once the new account is open. */
  oldSecret: Uint8Array;
  /** The storage id of the old account on this device. */
  oldId: string;
  /** The new account, as the first screen receives it. */
  bundle: Bundle;
  newPub: string;
  /** The people to tell (not my AIs). */
  friends: string[];
  /** The storage id the new account gets: the job runs only there. */
  newId: string;
  /** The old account's talk, written as the new key's. Kept in memory only. */
  history: History;
  /** The old account's envelopes already opened (lib/inbox.ts) and its AI invitations: for `collect`. */
  opened?: Record<string, string>;
  aiGroups?: AiGroups;
  // What is already done, so a second run does not do it again.
  /** When the notices are dated (the same on every run). */
  at?: number;
  told: Set<string>;
  relayGone: boolean;
  backupsGone: boolean;
  failed?: boolean;
  /** The run under way, if any. */
  running?: Promise<unknown>;
  discarded?: boolean;
};

let pending: PendingMove | null = null;
export const setPendingMove = (p: Omit<PendingMove, 'told' | 'relayGone' | 'backupsGone'>) => void (pending = { ...p, told: new Set(), relayGone: false, backupsGone: false });
/** The job, only for the account that is to receive it. */
export const getPendingMove = (id: string) => (pending?.newId === id ? pending : null);
export const clearPendingMove = () => {
  if (pending) pending.discarded = true;
  pending = null;
};
/** The old account was opened again: what arrives in it now is in no job, so the job goes and both accounts stay. */
export const discardMoveFrom = (oldId: string) => {
  if (pending?.oldId === oldId) clearPendingMove();
};

/** A message still waits to be sent: the move must not start. */
export class UnsentError extends Error {
  constructor() {
    super('messages still waiting to be sent');
    this.name = 'UnsentError';
  }
}

/** What goes into the new account: everything sent or received, mine written under the new key. */
export function movedHistory(h: History, me: string, newPub: string): History {
  const to = (p: string) => (p === me ? newPub : p);
  return {
    messages: h.messages.filter((m) => !m.pending && !m.id.startsWith('local:')).map(({ was: _, ...m }) => m).map((m) => (m.from === me || m.peer === me ? { ...m, from: to(m.from), peer: to(m.peer) } : m)),
    cleared: Object.fromEntries(Object.entries(h.cleared).map(([room, at]) => [to(room), at])),
    deleted: [...h.deleted],
  };
}

/** Whether a moved message was deleted in the new account after it was copied. */
function deletedHere(m: Message, moved: History, ids: ReadonlySet<string>, cleared: Record<string, number>) {
  const at = cleared[m.peer] ?? 0;
  return (ids.has(m.id) && !moved.deleted.includes(m.id)) || (m.at <= at && at > (moved.cleared[m.peer] ?? 0));
}

/** Adds the moved messages the new account does not have yet, but for those deleted there since. */
export function mergeMoved(have: Message[], moved: History, here: { deleted: ReadonlySet<string>; cleared: Record<string, number> }): Message[] {
  const ids = new Set(have.map((m) => m.id));
  return [...have, ...moved.messages.filter((m) => !ids.has(m.id) && !deletedHere(m, moved, here.deleted, here.cleared))].sort((a, b) => a.at - b.at);
}

/**
 * The ids of moved messages that what was read back does not hold. One deleted in the new account after it
 * was copied does not count.
 */
export function missingMoved(moved: History, stored: History): string[] {
  const ids = new Set(stored.messages.map((m) => m.id));
  const deleted = new Set(stored.deleted);
  return moved.messages.filter((m) => !ids.has(m.id) && !deletedHere(m, moved, deleted, stored.cleared)).map((m) => m.id);
}

/** The parts of the second half of a move. Each throws (or answers false) when it did not succeed. */
export type MoveSteps = {
  /** Writes messages, cleared and deleted into the new account. */
  copy(): Promise<void>;
  /** Reads the stored records back: every message is there. */
  verify(): Promise<void>;
  /** Copies the files kept on this device. */
  files(): Promise<void>;
  /** The new account is known to the relay. */
  ready(): Promise<void>;
  /** Uploads my stamps again under the new key. */
  stamps(): Promise<void>;
  /** 'full': the friend's mailbox is full, so this notice was not taken. */
  tell(friend: string): Promise<boolean | 'full'>;
  /**
   * Reads the old mailbox and adds to the job's history what arrived after the history was taken. Answers how
   * many things it had not seen before (messages and group changes).
   */
  collect(): Promise<number>;
  /** 'more': the relay holds envelopes the last `collect` had not read, and deleted nothing. */
  deleteRelay(): Promise<boolean | 'more'>;
  deleteBackups(): Promise<void>;
  removeHere(): Promise<void>;
};

const BACKUP_TRIES = 3;
/** Times the old mailbox is read at most: still more coming in by then, and the move stops to be tried again. */
const COLLECT_ROUNDS = 10;

/**
 * Runs the second half of a move in order. 'failed': a step did not succeed and nothing after it ran.
 * 'stopped': the new account is no longer the open one (or the job was dropped).
 */
export async function runMove(job: PendingMove, steps: MoveSteps, alive: () => boolean, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<'done' | 'failed' | 'stopped'> {
  const live = () => alive() && !job.discarded;
  const stopped = new Error('stopped');
  const run = async <T>(step: () => Promise<T>) => {
    if (!live()) throw stopped;
    return step();
  };
  try {
    await run(steps.copy);
    await run(steps.verify);
    await run(steps.files);
    await run(steps.ready);
    await run(steps.stamps);
    // A friend whose mailbox is full holds nobody else back: asked once more after the others, and then
    // left as told (only that friend can empty the mailbox).
    const full: string[] = [];
    const tell = async (friend: string) => {
      const answer = await run(() => steps.tell(friend));
      if (!answer) throw new Error('not told');
      return answer;
    };
    for (const friend of job.friends) {
      if (job.told.has(friend)) continue;
      if ((await tell(friend)) === 'full') full.push(friend);
      else job.told.add(friend);
    }
    for (const friend of full) {
      await tell(friend);
      job.told.add(friend);
    }
    if (!job.relayGone) {
      // What came to the old key meanwhile, stored like the rest. Storing it takes a while too, so the mailbox
      // is read again until it brings nothing new, and the old account goes right after that.
      for (let round = 1; ; round++) {
        if (round > COLLECT_ROUNDS) throw new Error('still arriving');
        if (await run(steps.collect)) {
          await run(steps.copy);
          await run(steps.files);
          await run(steps.verify);
          continue;
        }
        const gone = await run(steps.deleteRelay);
        if (gone === 'more') continue;
        if (!gone) throw new Error('not deleted');
        break;
      }
      job.relayGone = true;
    }
    // The old account is gone from the relay: a backup that cannot be deleted does not hold the rest back.
    for (let i = 0; !job.backupsGone && i < BACKUP_TRIES; i++) {
      try {
        await run(steps.deleteBackups);
        job.backupsGone = true;
      } catch (e) {
        if (e === stopped) throw e;
        if (i < BACKUP_TRIES - 1) await wait(1000 * (i + 1));
      }
    }
    await run(steps.verify);
    await run(steps.removeHere);
    return 'done';
  } catch {
    return live() ? 'failed' : 'stopped';
  }
}

/**
 * Asks the relay to delete the old account, naming the envelopes that were read (their ids, sorted and
 * joined by newlines, hashed). A relay that holds others answers 409 and keeps everything.
 */
export async function deleteMailbox(ids: Iterable<string>, send: (body: string) => Promise<Response>): Promise<boolean | 'more'> {
  const list = [...new Set(ids)].sort().join('\n');
  const res = await send(JSON.stringify({ delete: 'account', seen: bytesToHex(sha256(new TextEncoder().encode(list))) }));
  if (res.status === 409) return 'more';
  const out = res.ok ? ((await res.json().catch(() => ({}))) as { deleted?: boolean }) : {};
  return out.deleted === true;
}

/** What is taken from the old mailbox: messages, group states, and a friend's notice of their own move. */
export const readFromOldMailbox = (kind: number) => [14, 15, GROUP_KIND, MOVE_KIND].includes(kind);

/**
 * An answer this large that brings nothing new is not the end: a relay that does not read `until_id` repeats
 * one second for ever when that second holds more than one answer does.
 */
const REPEATED_ANSWER = 500;

/** How long the relay may stay silent while the old mailbox is read. */
const SILENCE_MS = 20_000;

/**
 * Every envelope waiting for this key at one relay. The pool reports the end of the stored events also after
 * a time limit or a lost connection; this ends only on the relay's own EOSE and throws otherwise, because
 * what is not read here goes with the old account. The subscription of the first answer stays open while the
 * later pages are read, so what arrives meanwhile is read too.
 */
export async function readMailbox(url: string, secret: Uint8Array, opts: { open?: (url: string) => WebSocket; silence?: number; wait?: (ms: number) => Promise<void>; maxPages?: number } = {}): Promise<NostrEvent[]> {
  const ws = (opts.open ?? ((u: string) => new WebSocket(u)))(url);
  const found = new Map<string, NostrEvent>();
  let authId = '';
  let loggedIn = false;
  let broken: Error | null = null;
  let page = { id: '', events: [] as NostrEvent[], closed: null as string | null, ended: false };
  /** The first subscription that was answered. */
  let live = '';
  let heard = () => {};
  const fail = (why: string) => {
    broken ??= new Error(why);
    heard();
  };
  ws.onmessage = (e: MessageEvent) => {
    try {
      const [type, a, b, c] = JSON.parse(String(e.data));
      if (type === 'AUTH') {
        const login = finalizeEvent(makeAuthEvent(url, a), secret);
        authId = login.id;
        ws.send(JSON.stringify(['AUTH', login]));
      } else if (type === 'OK' && a === authId) {
        if (b) loggedIn = true;
        else return fail(`login refused: ${c}`);
      } else if (type === 'EVENT' && a === live) found.set(b.id, b);
      else if (type === 'EVENT' && a === page.id) page.events.push(b);
      else if (type === 'EOSE' && a === page.id) {
        page.ended = true;
        live ||= page.id;
      } else if (type === 'CLOSED' && a === live) return fail(`closed: ${b}`);
      else if (type === 'CLOSED' && a === page.id) {
        page.ended = true;
        page.closed = String(b);
      }
      heard();
    } catch {
      fail('unreadable answer');
    }
  };
  ws.onclose = ws.onerror = () => fail('connection lost');
  const until = (done: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const look = () => {
        clearTimeout(timer);
        if (done()) resolve();
        else if (broken) reject(broken);
        else timer = setTimeout(() => fail('no answer'), opts.silence ?? SILENCE_MS);
      };
      heard = look;
      look();
    });
  let pages = 0;
  let refused: string | null = null;
  let cut = false;
  /** The last envelope of the last answer: where the next one goes on within its second. */
  let lastId = '';
  try {
    await until(() => loggedIn);
    const me = getPublicKey(secret);
    await catchUp({
      seen: new Set(),
      oldest: Infinity,
      wait: opts.wait,
      maxPages: opts.maxPages,
      onLimit: () => (cut = true),
      page: async (before): Promise<Page> => {
        page = { id: `move${++pages}`, events: [], closed: null, ended: false };
        ws.send(JSON.stringify(['REQ', page.id, { kinds: [1059], '#p': [me], ...(before === Infinity ? {} : { until: before, ...(lastId ? { until_id: lastId } : {}) }) }]));
        await until(() => page.ended);
        if (page.events.length >= REPEATED_ANSWER && page.events.every((ev) => found.has(ev.id))) throw new Error('not read to the end');
        for (const ev of page.events) found.set(ev.id, ev);
        refused = page.closed;
        if (refused === null) lastId = page.events.at(-1)?.id ?? lastId;
        if (refused === null && page.id !== live) ws.send(JSON.stringify(['CLOSE', page.id]));
        return { events: page.events, closed: page.closed };
      },
    });
    // catchUp gives up quietly when the relay keeps refusing.
    if (refused !== null) throw new Error(`refused: ${refused}`);
    // Or at its limit of pages, with more behind: what was not read would go with the old account.
    if (cut) throw new Error('not read to the end');
    return [...found.values()];
  } finally {
    ws.onclose = ws.onerror = ws.onmessage = null;
    ws.close();
  }
}

/** The two signed halves of the notice, as the notice's content. */
export function signMove(oldSecret: Uint8Array, newSecret: Uint8Array, at: number): string {
  const tags = [['old', getPublicKey(oldSecret)], ['new', getPublicKey(newSecret)]];
  const half = (sk: Uint8Array) => finalizeEvent({ kind: MOVE_KIND, created_at: at, tags, content: 'tegami-move' }, sk);
  return JSON.stringify({ v: 1, o: half(oldSecret), n: half(newSecret) });
}

/** What a notice says, or null when it is not signed by both keys it names. */
export function readMove(content: string): { old: string; new: string; at: number } | null {
  try {
    const d = JSON.parse(content) as { v?: number; o?: NostrEvent; n?: NostrEvent };
    if (d?.v !== 1 || !d.o || !d.n) return null;
    const tag = (e: NostrEvent, name: string) => e.tags?.find((t) => t[0] === name)?.[1];
    const old = tag(d.o, 'old');
    const next = tag(d.o, 'new');
    if (!old || !next || !HEX.test(old) || !HEX.test(next) || old === next) return null;
    for (const e of [d.o, d.n]) {
      if (e.kind !== MOVE_KIND || e.content !== 'tegami-move' || tag(e, 'old') !== old || tag(e, 'new') !== next || e.created_at !== d.o.created_at || !verifyEvent(e)) return null;
    }
    if (d.o.pubkey !== old || d.n.pubkey !== next) return null;
    return { old, new: next, at: d.o.created_at };
  } catch {
    return null;
  }
}

/**
 * My contacts after a friend's move was accepted in another tab: the row under the old key becomes the stored
 * one under the new key. The other rows stay as they are here, with what is not written yet. A mark against
 * AIs that only this tab has (on either row, or `refused` from the card of the new key) goes to the new row.
 */
export function movedContacts<T extends { pubkey: string; noai?: true }>(mine: T[], stored: T[], old: string, to: string, refused?: boolean) {
  let row = stored.find((c) => c.pubkey === to);
  if (!row || !mine.some((c) => c.pubkey === old)) return mine;
  if (refused || mine.some((c) => (c.pubkey === old || c.pubkey === to) && c.noai)) row = { ...row, noai: true };
  const here = mine.some((c) => c.pubkey === to);
  return mine.flatMap((c) => (c.pubkey === old ? (here ? [] : [row]) : c.pubkey === to ? [row] : [c]));
}
