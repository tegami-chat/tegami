// Letting the people I talk with keep their words away from my AI (concerns #2 plan A and #5).
//
// Two ways to say no, both kept by the official app only (a changed app does not follow them):
//
// - A person can turn on「自分のメッセージを相手のAIに読ませない」in the settings. The choice travels in
//   the private profile card (rumor kind 10100, field `noai: true`) to every friend, and to my
//   own devices in the ledger (own-sync.ts, entry "p:noai"). While it is on, every message I
//   send also carries the tag below, so it holds even for a friend whose app has not seen my
//   profile card yet.
// - A sender can mark one message (or every message while the chat's switch is on) with the
//   tag ["noai"] inside the sealed rumor. The relay never sees it.
//
// What the official app never hands to an AI (reply drafts, copies of group messages for an AI
// every member said yes to, and anything else that gives an AI my chats):
// - a message from a friend whose profile card says noai,
// - a message with the ["noai"] tag,
// - a message whose rumor carries a mark of a message that is meant not to stay (concern #5):
//   a NIP-40 ["expiration", …] tag today. Messages that disappear, can be taken back or must
//   not be saved do not exist yet; when they are made, their tag goes into STAY_AWAY_TAGS so the
//   gate keeps them away from AIs from the first day.

import { k, load, save } from './storage';

/** The tag inside a rumor: "do not give this message to an AI". */
export const NOAI_TAG = ['noai'] as const;
/** Rumor tags (by name) that keep a message away from every AI. */
export const STAY_AWAY_TAGS = ['noai', 'expiration'] as const;

/** Whether a rumor's tags keep the message away from AIs (the noai mark or a "does not stay" mark). */
export function keptFromAi(tags: string[][]): boolean {
  return tags.some((t) => (STAY_AWAY_TAGS as readonly string[]).includes(t[0]));
}

/**
 * The tag inside a rumor: "this message may be given to an AI". A chat that I set to 「読ませる」 puts it on
 * each message I send there. The receiving app lets it win over the noai of my profile card, so one chat
 * can allow what the whole account refuses. An app that does not know the tag ignores it and keeps
 * refusing, which is the safe side. It never wins over the ["noai"] tag or a "does not stay" tag.
 */
export const READ_OK_TAG = ['readok'] as const;

/** Whether a rumor's tags say the message may be given to an AI (and nothing keeps it away). */
export function allowedForAi(tags: string[][]): boolean {
  return tags.some((t) => t[0] === READ_OK_TAG[0]) && !keptFromAi(tags);
}

/** Adds the readok tag to tags, once. */
export function withReadOk(tags: string[][]): string[][] {
  return tags.some((t) => t[0] === READ_OK_TAG[0]) ? tags : [...tags, [...READ_OK_TAG]];
}

/** Adds the noai tag to tags, once. */
export function withNoAi(tags: string[][]): string[][] {
  return tags.some((t) => t[0] === 'noai') ? tags : [...tags, [...NOAI_TAG]];
}

type Readable = { from: string; text: string; noai?: true; aiok?: true; file?: unknown; call?: unknown; notice?: true };
type Person = { pubkey: string; noai?: true };

/** Why nothing from a chat can be handed to an AI. */
export type NothingToRead = 'optout' | 'marked' | 'empty';

/**
 * The messages of a chat an AI may be given: not marked, and not written by someone who said
 * no. My own messages count unless I marked them. `me` is my key.
 */
export function aiReadable<T extends Readable>(list: T[], people: Person[], me: string): T[] {
  const refused = new Set(people.filter((p) => p.noai).map((p) => p.pubkey));
  return list.filter((m) => !m.noai && (m.from === me || m.aiok || !refused.has(m.from)));
}

/**
 * Whether a reply draft has anything to go on: at least one message from the friend that may
 * be read. Null when it has; else why not (the friend said no, every one of their messages is
 * marked, or they have written nothing yet).
 */
export function nothingToRead(list: Readable[], friend: Person | undefined, me: string): NothingToRead | null {
  if (!friend) return 'empty';
  const theirs = list.filter((m) => m.from === friend.pubkey && m.text && !m.file && !m.call && !m.notice);
  if (!theirs.length) return 'empty';
  // A friend who refuses on the profile card still has messages from the chats they set to 「読ませる」.
  if (friend.noai && !theirs.some((m) => m.aiok && !m.noai)) return 'optout';
  if (theirs.every((m) => m.noai)) return 'marked';
  return null;
}

/** The line shown to the person for each reason (the chat screen's dialog). */
export function nothingToReadText(reason: NothingToRead, name: string): string {
  if (reason === 'optout') return `${name}さんは自分のメッセージを相手のAIに読ませない設定にしているため、AIに渡せません。`;
  if (reason === 'marked') return `${name}さんのメッセージにはすべて「AIに読ませない」の印が付いているため、AIに渡せません。`;
  return `${name}さんのメッセージがまだないため、下書きを頼めません。`;
}

// ---------- my own choice (this device; my other devices get it through the ledger) ----------

/** Whether I keep my words away from my friends' AIs. */
export function myNoAi(): boolean {
  return load<boolean>(k('noai'), false) === true;
}
export function saveMyNoAi(on: boolean) {
  save(k('noai'), on);
}

// ---------- the chat's switch: mark every message I send in this chat (this device only) ----------

export function chatNoAi(peer: string): boolean {
  return load<Record<string, boolean>>(k('noaiChats'), {})[peer] === true;
}
/** The chats where every message I send carries the noai mark (this device). */
export function noAiChats(): string[] {
  return Object.entries(load<Record<string, boolean>>(k('noaiChats'), {}))
    .filter(([, v]) => v === true)
    .map(([key]) => key);
}
export function saveChatNoAi(peer: string, on: boolean) {
  const all = { ...load<Record<string, boolean>>(k('noaiChats'), {}) };
  if (on) all[peer] = true;
  else delete all[peer];
  save(k('noaiChats'), all);
  notifyChatReadChanged();
}

// ---------- the chats' choices as a table (what my other devices carry in the ledger) ----------

const readListeners = new Set<() => void>();
/** Calls `fn` when a chat's choice changes on this device (not when another device's choice arrives). */
export function onChatReadChanged(fn: () => void): () => void {
  readListeners.add(fn);
  return () => void readListeners.delete(fn);
}
function notifyChatReadChanged() {
  for (const fn of [...readListeners]) fn();
}
/** Every chat that chose: true keeps my words away from AIs, false lets them read. A chat that never chose has no entry. */
export function chatReadTable(): Record<string, boolean> {
  const t = load<Record<string, boolean>>(k('noaiChats'), {});
  const out: Record<string, boolean> = {};
  if (t && typeof t === 'object') for (const [id, v] of Object.entries(t)) if (typeof v === 'boolean') out[id] = v;
  return out;
}
/** Takes the table that came from my other device. It does not tell the listeners: nothing here changed by my own hand. */
export function replaceChatReadTable(table: Record<string, boolean>) {
  save(k('noaiChats'), table);
}
/**
 * Writes the account's current answer into every chat that has not chosen, so the account's
 * setting only decides for chats made later. Returns whether anything was written.
 */
export function freezeChatReadChoices(peers: string[], accountNoAi: boolean): boolean {
  const all = chatReadTable();
  let changed = false;
  for (const peer of peers) {
    if (peer in all) continue;
    all[peer] = accountNoAi;
    changed = true;
  }
  if (changed) {
    save(k('noaiChats'), all);
    notifyChatReadChanged();
  }
  return changed;
}

/**
 * What one chat says about whether my words are given to AIs: 'follow' the setting of the whole
 * account, 'allow' (true in `noaiChats` is "keep away", false is "let read") or 'deny'.
 * Stored in the same table as before: a chat that never chose has no entry.
 */
export type ReadChoice = 'follow' | 'allow' | 'deny';
export function chatReadChoice(peer: string, _tick = 0): ReadChoice {
  const v = load<Record<string, boolean>>(k('noaiChats'), {})[peer];
  return v === true ? 'deny' : v === false ? 'allow' : 'follow';
}
export function setChatReadChoice(peer: string, choice: ReadChoice) {
  const all = { ...load<Record<string, boolean>>(k('noaiChats'), {}) };
  if (choice === 'follow') delete all[peer];
  else all[peer] = choice === 'deny';
  save(k('noaiChats'), all);
  notifyChatReadChanged();
}
/** The chats that chose for themselves, either way (the row 「個別の設定」). */
export function chatsWithReadChoice(_tick = 0): string[] {
  return Object.keys(load<Record<string, boolean>>(k('noaiChats'), {}));
}
/** Whether a message I send in this chat is kept away from AIs, given my setting for the whole account. */
export function chatKeepsFromAi(peer: string, myAccountNoAi: boolean): boolean {
  const c = chatReadChoice(peer);
  return c === 'deny' || (c === 'follow' && myAccountNoAi);
}

/** Reads `noai` from a profile card's content: true, false, or undefined when the card says nothing. */
export function profileNoAi(data: { noai?: unknown }): boolean | undefined {
  if (data.noai === true) return true;
  if (data.noai === false) return false;
  return undefined;
}
