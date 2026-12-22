// Forwarding a message sends its words again as my own message, so the receiving AI would take
// them for mine. This decides whether the copy has to carry the ["noai"] tag (lib/ai-optout.ts).
// Nothing else travels with it: no writer, and nothing that says it was forwarded.

import { peopleAiMayAnswer } from './ai-actions';
import { aiReadable } from './ai-optout';
import type { AiPermissions } from './ai-permissions';

type Forwarded = { from: string; text: string; noai?: true; aiok?: true };
type Friend = { pubkey: string; model?: string; mine?: true; noai?: true };

/**
 * Whether the forwarded copy of `m` is kept from AIs. `target` is the room it goes to (a friend's
 * key, or a group). It stays readable only for my own words and, when every receiver is
 * one of my own friend AIs, for words of those AIs and of a person each of them may answer anyway.
 */
export function forwardKeepsFromAi(
  m: Forwarded,
  { me, contacts, target, blocked, permissions }: { me: string; contacts: Friend[]; target: string; blocked: string[]; permissions: AiPermissions },
): boolean {
  if (!aiReadable([m], contacts, me).length) return true;
  if (m.from === me) return false;
  // isMyAi and isPerson as in lib/tegami.tsx, and the same people as the list sent to my AIs.
  const ais = target.split(',');
  if (!ais.every((ai) => contacts.some((c) => c.pubkey === ai && c.mine === true))) return true;
  // What one of my own AIs wrote: it was written to me, and my AIs work for me.
  if (contacts.some((c) => c.pubkey === m.from && c.mine === true && !blocked.includes(c.pubkey))) return false;
  const people = contacts.filter((c) => !c.model && !c.mine && !blocked.includes(c.pubkey)).map((c) => c.pubkey);
  return !ais.every((ai) => peopleAiMayAnswer(permissions, ai, people).includes(m.from));
}
