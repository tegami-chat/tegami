// Whom one of my AIs may answer, as the screens show it: the same check as the list the app sends the AI
// (lib/tegami.tsx, AI_ALLOW_KIND), so a screen never says something else than what was sent.
// Me, the AI answers at once. For a friend it only drafts: the reply waits until I press 送る.
// Being on the list is not a promise of a draft: the AI must have the friend too.

import { peopleAiMayAnswer } from './ai-actions';
import type { AiPermissions } from './ai-permissions';
import type { Contact } from './tegami';

/** The words of these screens, in one place. */
export const AI_PEOPLE_WORDS = {
  // My own replies are a row apart from the friends': nothing there suggests a friend could be moved to it.
  meRow: 'あなたへの返事',
  meOn: 'すぐ届く',
  meOff: '届かない',
  title: '友だちへの返事',
  mayRow: '下書きを作る友だち',
  notRow: '返事をしない友だち',
  // The list's headings name the AI, so it cannot be read as whom the friends may answer.
  mayHeading: (ai: string) => `${ai}が下書きを作る友だち`,
  notHeading: (ai: string) => `${ai}が返事をしない相手`,
  chatRow: '返事の下書きを作るAI',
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

/** How many friends are on a side, as a row's value: 「2人」 or 「なし」. */
export function aiPeopleCount(friends: unknown[]): string {
  return friends.length ? `${friends.length}人` : AI_PEOPLE_WORDS.none;
}

/** The drafting row's value: the one friend's name, 「2人」, or 「なし」. */
export function aiDraftSummary(names: string[]): string {
  return names.length === 1 ? names[0] : aiPeopleCount(names);
}

/** My AIs that may answer this friend. */
export function aisThatMayAnswer(p: AiPermissions, friend: string, contacts: Contact[], blocked: string[], stopped: boolean): Contact[] {
  return contacts.filter((c) => c.mine && !blocked.includes(c.pubkey) && splitAiPeople(p, c.pubkey, contacts, blocked, stopped).may.some((x) => x.pubkey === friend));
}
