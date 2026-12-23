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
