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
// written and read back, the friends are told from the old key, and only then is the old account deleted.
// A step that fails stops there and the old account and its recovery backup stay. A page reload in between
// loses the job and leaves the old account as it was.

import { getPublicKey, finalizeEvent, verifyEvent, type NostrEvent } from 'nostr-tools/pure';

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
    messages: h.messages.filter((m) => !m.pending && !m.id.startsWith('local:')).map((m) => (m.from === me || m.peer === me ? { ...m, from: to(m.from), peer: to(m.peer) } : m)),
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
  tell(friend: string): Promise<boolean>;
  deleteRelay(): Promise<boolean>;
  deleteBackups(): Promise<void>;
  removeHere(): Promise<void>;
};

const BACKUP_TRIES = 3;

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
    for (const friend of job.friends) {
      if (job.told.has(friend)) continue;
      if (!(await run(() => steps.tell(friend)))) throw new Error('not told');
      job.told.add(friend);
    }
    if (!job.relayGone) {
      // Read back once more right before what cannot be undone.
      await run(steps.verify);
      if (!(await run(steps.deleteRelay))) throw new Error('not deleted');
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
