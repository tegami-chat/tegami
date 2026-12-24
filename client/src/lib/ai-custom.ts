// The AIs and chats that decided for themselves, instead of following the whole account:
// what AI may do (lib/ai-permissions.ts), the AI mark (lib/ai-mark.ts) and whether my words are
// given to AIs (lib/ai-optout.ts). One list on screen, and one way to give them all back.

import { chatsWithReadChoice, setChatReadChoice } from './ai-optout';
import { resetAiMarkChoices, type AiMark } from './ai-mark';
import { followAbove, getAiPermissions, type AiPermissions } from './ai-permissions';

export type CustomSet = { ais: string[]; chats: string[] };

const ids = (...lists: string[][]) => [...new Set(lists.flat())];

/** The keys of my AIs that set their own step or mark. */
function ownAis(p: AiPermissions, m: AiMark): string[] {
  const own = new Set(Object.entries(p.ais).filter(([, sw]) => (['contacts', 'read', 'draft', 'send'] as const).some((a) => sw[a] !== undefined)).map(([id]) => id));
  return ids([...own], Object.keys(m.ais));
}

/** The chats (people and groups) that set their own step, mark or answer about being read. */
function ownChats(p: AiPermissions, m: AiMark, tick: number): string[] {
  const own = Object.entries(p.friends).filter(([, sw]) => (['contacts', 'read', 'draft', 'send'] as const).some((a) => sw[a] !== undefined)).map(([id]) => id);
  return ids(own, Object.keys(m.friends), chatsWithReadChoice(tick));
}

export function customSet(p: AiPermissions, m: AiMark, tick = 0): CustomSet {
  return { ais: ownAis(p, m), chats: ownChats(p, m, tick) };
}

/** How many AIs and chats decided for themselves. */
export function customTotal(p: AiPermissions, m: AiMark, tick = 0): number {
  const c = customSet(p, m, tick);
  return c.ais.length + c.chats.length;
}

/** Gives every AI and every chat back to the whole account's settings. */
export function resetCustom() {
  // The newest, not what the screen shows: that stays behind until written.
  const p = getAiPermissions();
  for (const id of Object.keys(p.ais)) followAbove({ layer: 'ai', id });
  for (const id of Object.keys(p.friends)) followAbove({ layer: 'friend', id });
  resetAiMarkChoices();
  for (const id of chatsWithReadChoice()) setChatReadChoice(id, 'follow');
}
