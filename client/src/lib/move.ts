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
// (setPendingMove); the new account, once opened, sends the notices from the old key and deletes the old
// account on the relay (the effect in tegami.tsx). A page reload in between loses the job and leaves the old
// account as it was.

import { getPublicKey, finalizeEvent, verifyEvent, type NostrEvent } from 'nostr-tools/pure';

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
};

let pending: PendingMove | null = null;
export const setPendingMove = (p: PendingMove) => void (pending = p);
export const getPendingMove = () => pending;
export const clearPendingMove = () => void (pending = null);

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
