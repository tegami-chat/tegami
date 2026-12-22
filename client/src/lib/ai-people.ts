// Whom one of my AIs may answer, as the screens show it: the same check as the list the app sends the AI
// (lib/tegami.tsx, AI_ALLOW_KIND), so a screen never says something else than what was sent.
// Me, the AI answers at once. For a friend it only drafts: the reply waits until I press 送る.
// Being on the list is not a promise of a draft: the AI must have the friend too.

import { peopleAiMayAnswer } from './ai-actions';
import type { AiPermissions } from './ai-permissions';
import type { Contact } from './tegami';

/** The words of these screens, in one place. */
export const AI_PEOPLE_WORDS = {
  title: '返事の相手',
  nowRow: 'AIがすぐ返事をする相手',
  mayRow: 'AIが返事の下書きを作る相手',
  notRow: 'AIが返事をしない相手',
  // The list's headings name the AI, so it cannot be read as whom the friends may answer.
  nowHeading: (ai: string) => `${ai}がすぐ返事をする相手`,
  mayHeading: (ai: string) => `${ai}が返事の下書きを作る相手`,
  notHeading: (ai: string) => `${ai}が返事をしない相手`,
  chatRow: '返事の下書きを作るAI',
  me: '自分',
  others: '友だちではない人',
  blocked: 'ブロック中',
  none: 'なし',
} as const;

/** `me`: the AI answers the owner (always, unless every AI of mine is stopped). `may`: friends it drafts for. */
export type AiPeople = { me: boolean; may: Contact[]; not: Contact[] };

export function splitAiPeople(p: AiPermissions, ai: string, contacts: Contact[], blocked: string[], stopped: boolean): AiPeople {
  // Friends who are people (isPerson in lib/tegami.tsx, which a test in Node cannot load).
  const people = contacts.filter((c) => !c.model && !c.mine);
  const asked = people.filter((c) => !blocked.includes(c.pubkey)).map((c) => c.pubkey);
  const list = new Set(stopped ? [] : peopleAiMayAnswer(p, ai, asked));
  return { me: !stopped, may: people.filter((c) => list.has(c.pubkey)), not: people.filter((c) => !list.has(c.pubkey)) };
}

/** The drafting row's value: the one friend's name, 「友だち2人」, or 「なし」. */
export function aiDraftSummary(names: string[]): string {
  return names.length === 1 ? names[0] : aiPeopleSummary(false, names);
}

/** A side as a row's value: 「自分、テストB」, 「自分と友だち3人」, 「友だち2人」, or `empty` when nobody is on it. */
export function aiPeopleSummary(me: boolean, names: string[], empty: string = AI_PEOPLE_WORDS.none): string {
  const w = AI_PEOPLE_WORDS;
  if (!me) return names.length ? `友だち${names.length}人` : empty;
  if (names.length < 2) return [w.me, ...names].join('、');
  return `${w.me}と友だち${names.length}人`;
}

/** My AIs that may answer this friend. */
export function aisThatMayAnswer(p: AiPermissions, friend: string, contacts: Contact[], blocked: string[], stopped: boolean): Contact[] {
  return contacts.filter((c) => c.mine && !blocked.includes(c.pubkey) && splitAiPeople(p, c.pubkey, contacts, blocked, stopped).may.some((x) => x.pubkey === friend));
}
