// A one-time move to "a chat that picked nothing follows the account" (2026-12-19).
//
// Before, a chat was off for AI until the person picked a step for it, and every chat followed the
// account's 「相手のAIに読ませない」 live. Now a chat follows the account's step (lib/ai-permissions.ts
// decideAi) and the account's 「相手のAIに読ませない」 is only the first value of a chat made later. So that
// nothing a person had refused or never allowed opens up, each chat that exists now gets what it had:
//   - no step of its own: 「このトークでは使わない」 (every AI switch of the chat off);
//   - no answer of its own to 「相手のAIに読ませない」: the account's answer, written into the chat.

import { freezeChatReadChoices } from './ai-optout';
import { getAiPermissions, setAiLevel, setLevel } from './ai-permissions';
import { k, load, save } from './storage';

const DONE = 'ai.chatDefaults';

/** Whether this device has made the move. Goes along when the account is taken to another device (Bundle.chatDefaults). */
export function chatDefaultsDone(): boolean {
  return load<boolean>(k(DONE), false) === true;
}
/**
 * What the account brought from the other device. When it says the move is made, the chats already carry
 * what they had, and one without an answer follows the account on purpose. Making the move again here would
 * write answers nobody picked, turn the AI off in those chats, and sync both to every other device.
 */
export function adoptChatDefaults(done: boolean) {
  save(k(DONE), done);
}

/** Runs once for this device. `chats` are the chats with a person or a group (not the AIs). */
export function migrateChatDefaults(chats: string[], accountNoAi: boolean): boolean {
  if (chatDefaultsDone()) return false;
  freezeChatReadChoices(chats, accountNoAi);
  const p = getAiPermissions();
  for (const id of chats) if (setLevel(p, { layer: 'friend', id }) === undefined) setAiLevel({ layer: 'friend', id }, 'none');
  save(k(DONE), true);
  return true;
}

/** The chats that have an answer fixed, so the account's setting can change without moving them. */
export function freezeBeforeAccountChange(chats: string[], accountNoAi: boolean): boolean {
  return freezeChatReadChoices(chats, accountNoAi);
}
