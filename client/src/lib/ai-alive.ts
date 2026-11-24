// Is my AI running now? Shown only for my own AI friends (Contact.mine), never for people.
//
// The app asks each of my AIs (AI_ALIVE_ASK_KIND {"v":1,"n"}); a running `tegami-agent watch`
// answers (AI_ALIVE_KIND {"v":1,"online":true|false,"at":unix}), and says so on its own when it
// starts, stops or is stopped from its computer. Both travel sealed for the other side only, with
// a NIP-40 expiration on the envelope (the ask 60 s, the answer 12 minutes): the relay sends no
// push for them and drops them soon. Why pull and not a heartbeat from the AI: the relay counts
// every envelope an AI key publishes (600 a day per AI and per owner across all their AIs,
// relay/src/ai.ts), so a beat every few minutes would eat the budget meant for replies.
//
// Kept in memory only: it is a fact about now. Never stored as a chat message, never counted
// unread, never notified. Agent side: agent/lib.mjs (ALIVE_ASK_KIND, announceAlive).

import { useSyncExternalStore } from 'react';

export const AI_ALIVE_ASK_KIND = 25073;
export const AI_ALIVE_KIND = 25074;
/** Seconds an ask lives on the relay. */
export const ALIVE_ASK_TTL = 60;
/** Seconds an answer counts as news (it expires on the relay after the same time). */
export const ALIVE_TTL = 720;
/** Ask my AI again at most this often (ms), and, while the screen is shown, this often. */
export const ALIVE_ASK_GAP = 60_000;
export const ALIVE_ASK_EVERY = 10 * 60_000;
/** No answer this long after an ask (ms) means offline. */
export const ALIVE_ANSWER_WAIT = 20_000;

export type AliveState = 'online' | 'offline';
type Entry = { online: boolean; at: number };

const HEX = /^[0-9a-f]{64}$/;
const entries = new Map<string, Entry>();
const lastAsk = new Map<string, number>();
const waiting = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version++;
  for (const l of listeners) l();
}

/** Newest `at` wins. */
function put(ai: string, e: Entry) {
  const old = entries.get(ai);
  if (old && old.at > e.at) return;
  entries.set(ai, e);
  changed();
}

/** Reads an answer's content, or null. */
export function parseAlive(content: string, now = Math.floor(Date.now() / 1000)): Entry | null {
  try {
    const a = JSON.parse(content) as { v?: unknown; online?: unknown; at?: unknown };
    if (a.v !== 1 || typeof a.online !== 'boolean' || typeof a.at !== 'number' || !Number.isFinite(a.at)) return null;
    // A time from the future is a wrong clock: count it as now.
    return { online: a.online, at: Math.min(Math.floor(a.at), now) };
  } catch {
    return null;
  }
}

/** An answer from one of my AIs (the caller has checked it is mine). */
export function takeAlive(ai: string, content: string, now = Math.floor(Date.now() / 1000)) {
  if (!HEX.test(ai)) return;
  const e = parseAlive(content, now);
  if (!e) return;
  // Older than the time an answer counts: no news.
  if (now - e.at > ALIVE_TTL) return;
  clearTimeout(waiting.get(ai));
  waiting.delete(ai);
  put(ai, e);
}

/** A normal message from my AI that is fresh: it was running when it wrote it. */
export function takeMessageFrom(ai: string, at: number, now = Math.floor(Date.now() / 1000)) {
  if (now - at > ALIVE_TTL) return;
  put(ai, { online: true, at: Math.min(at, now) });
}

/** I stopped my AI from the app: offline right away. */
export function takeStop(ai: string, now = Math.floor(Date.now() / 1000)) {
  clearTimeout(waiting.get(ai));
  waiting.delete(ai);
  entries.set(ai, { online: false, at: now });
  changed();
}

/** Whether an ask to this AI may go now (not within a minute of the last one). */
export function mayAsk(ai: string, nowMs = Date.now()) {
  return nowMs - (lastAsk.get(ai) ?? 0) >= ALIVE_ASK_GAP;
}

/** An ask went out: no answer in 20 s means offline (at = the time of the ask; a later answer wins). */
export function asked(ai: string, nowMs = Date.now()) {
  lastAsk.set(ai, nowMs);
  clearTimeout(waiting.get(ai));
  waiting.set(
    ai,
    setTimeout(() => {
      waiting.delete(ai);
      put(ai, { online: false, at: Math.floor(nowMs / 1000) });
    }, ALIVE_ANSWER_WAIT),
  );
}

/** The ask could not be sent (no connection): say nothing, and let the next try go at once. */
export function askFailed(ai: string) {
  clearTimeout(waiting.get(ai));
  waiting.delete(ai);
  lastAsk.delete(ai);
}

/** What to show for an AI: online, offline, or undefined (never heard: show nothing). */
export function aliveStateOf(ai: string, now = Math.floor(Date.now() / 1000)): AliveState | undefined {
  const e = entries.get(ai);
  if (!e) return undefined;
  return e.online && now - e.at <= ALIVE_TTL ? 'online' : 'offline';
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** The state of one AI. The 12-minute limit is checked again every 30 s while this is on screen. */
export function useAiAlive(ai: string): AliveState | undefined {
  // The snapshot is the state itself (a string): React Compiler would memoize a plain read of the
  // module-level map by its arguments only, and never see it change.
  const state = useSyncExternalStore(
    subscribe,
    () => aliveStateOf(ai),
    () => undefined,
  );
  useSyncExternalStore(
    (l) => {
      const t = setInterval(l, 30_000);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / 30_000),
    () => 0,
  );
  return state;
}

/** For tests and for leaving an account. */
export function resetAlive() {
  for (const t of waiting.values()) clearTimeout(t);
  waiting.clear();
  entries.clear();
  lastAsk.clear();
  changed();
}
