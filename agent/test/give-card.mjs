// What the owner's app does on its side, written straight into an AI's folder: a signed card for
// this AI (the AI answers with its own key only while it holds a good one). `ago` makes it older
// (seconds), to test a card that ran out.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent } from 'nostr-tools/pure';

const { ownerCardTemplate } = await import('../../client/src/lib/ai-owner.ts');

export function giveCard(home, ownerSk, aiPk, ago = 0) {
  const at = Math.floor(Date.now() / 1000) - ago;
  const card = finalizeEvent(ownerCardTemplate(aiPk, at), ownerSk);
  writeFileSync(join(home, 'owner-card.json'), JSON.stringify({ at, card }));
  return card;
}

/** The owner's app's list of people besides the owner the AI may answer (what the app sends as ALLOW_KIND), written as the AI keeps it. */
export function allow(home, people, ago = 0) {
  const at = Math.floor(Date.now() / 1000) - ago;
  writeFileSync(join(home, 'allowed.json'), JSON.stringify({ at, until: at + 30 * 24 * 3600, people }));
}
