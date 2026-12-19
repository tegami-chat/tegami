// Who the owner is, who else the AI may answer with its own key, how long that holds, and the one
// stop the owner's app keeps. No relay: the AI's folder is read and written directly, and what the
// owner's app would send is handed to receive().
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { allow, giveCard } from './give-card.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HOME = mkdtempSync(join(tmpdir(), 'tegami-ownership-'));
process.env.TEGAMI_AGENT_HOME = HOME;
process.env.TEGAMI_SECRET_STORE = 'plain';
process.env.TEGAMI_RELAYS = 'ws://127.0.0.1:1';
const { Agent, ALLOW_KIND, ALLOW_TTL, STOP_KIND, OWNER_CARD_KIND, wrapExpiring } = await import('../lib.mjs');

const day = 86400;
const now = () => Math.floor(Date.now() / 1000);
const person = () => {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
};
const owner = person();
const other = person();
const friend = person();
const stranger = person();
const ai = new Agent('own');
ai.init({ name: 'Own', model: 'Fake' });
ai.connect = async () => {};
ai.pool = { publish: () => [Promise.resolve('ok')] };
const say = (who, kind, content, at = now()) =>
  ai.receive(wrapExpiring(nip59.createRumor({ kind, content: JSON.stringify(content), tags: [['p', ai.pubkey]], created_at: at }, who.sk), who.sk, ai.pubkey, 600));
const stoppedFile = () => JSON.parse(readFileSync(join(HOME, 'stop.json'), 'utf8'));

// ---------- who the owner is ----------
ai.addContact({ pubkey: other.pk, name: 'Other', trusted: true });
check('a trusted contact with no pairing and no card is not an owner (older record: the AI answers no one)', ai.owner === null && !ai.mayReply(other.pk));
giveCard(HOME, other.sk, ai.pubkey);
check('an older record: the trusted contact whose signed card for this AI is good is the owner', ai.owner?.pubkey === other.pk && ai.mayReply(other.pk));
rmSync(join(HOME, 'owner-card.json'));
check('and with that card gone, no owner again', ai.owner === null);

// An older record with no card yet: the first trusted contact becomes the owner when their app sends a card.
say(stranger, OWNER_CARD_KIND, { v: 1, card: null });
check("someone else's card message makes no owner", ai.owner === null);
const card = giveCard(HOME, other.sk, ai.pubkey);
rmSync(join(HOME, 'owner-card.json'));
say(other, OWNER_CARD_KIND, { v: 1, card });
await sleep(50);
check('an older record: the trusted contact whose app sends a signed card is written down as the owner', JSON.parse(readFileSync(join(HOME, 'owner.json'), 'utf8')).pubkey === other.pk && ai.mayReply(other.pk));

// Pairing makes the owner, and a new pairing replaces the old one with its copies.
allow(HOME, [friend.pk]);
check('before the second pairing, the list lets the AI answer a friend', ai.mayReply(friend.pk));
const p = ai.startPairing(120);
const { inviteLink } = await import('../lib.mjs');
const ownerNpub = (await import('nostr-tools/nip19')).npubEncode(owner.pk);
const paired = ai.acceptPair({ pubkey: owner.pk, content: JSON.stringify({ v: 1, code: p.code, invite: inviteLink(ownerNpub, 'テストA') }) });
check('pairing succeeds', paired.ok);
check('the new owner replaces the old one', ai.isOwner(owner.pk) && !ai.isOwner(other.pk));
check("the old owner's card and list are thrown away", !existsSync(join(HOME, 'owner-card.json')) && !existsSync(join(HOME, 'allowed.json')));
check('the old owner is no longer trusted in contacts', !ai.contacts.find((c) => c.pubkey === other.pk).trusted);
check('a good card is needed before any reply: none yet, no reply', !ai.mayReply(owner.pk));
giveCard(HOME, owner.sk, ai.pubkey);
check('with the card, the AI answers its owner', ai.mayReply(owner.pk));
check('and no one else (no list)', !ai.mayReply(friend.pk) && !ai.mayReply(other.pk) && !ai.mayReply(stranger.pk));
check('add --trust style: a second trusted contact is not an owner', (ai.addContact({ pubkey: friend.pk, name: 'F', trusted: true }), !ai.isOwner(friend.pk) && !ai.mayReply(friend.pk)));

// ---------- the owner's list ----------
say(friend, ALLOW_KIND, { v: 1, people: [stranger.pk], at: now() });
check("a list from someone who is not the owner changes nothing", !existsSync(join(HOME, 'allowed.json')));
say(owner, ALLOW_KIND, { v: 1, people: [friend.pk, 'nonsense', owner.pk, ai.pubkey], at: now() });
await sleep(50);
check("the owner's list is kept (owner and AI itself and broken entries left out)", JSON.stringify(ai.allowed) === JSON.stringify([friend.pk]));
check('a person on the list may be answered', ai.mayReply(friend.pk) && !ai.mayReply(stranger.pk));
check('and is trusted (read by the MCP server), a stranger is not', ai.isTrusted(friend.pk) && !ai.isTrusted(stranger.pk));
say(owner, ALLOW_KIND, { v: 1, people: [stranger.pk], at: now() - 100 });
check('an older list does not replace a newer one', JSON.stringify(ai.allowed) === JSON.stringify([friend.pk]));
say(owner, ALLOW_KIND, { v: 1, people: [], at: now() });
check('a newer, empty list takes them all back (the blocked and the 何もさせない people are not on it)', ai.allowed.length === 0 && !ai.mayReply(friend.pk));
say(owner, ALLOW_KIND, { v: 1, people: [friend.pk], at: now() });
const kept = JSON.parse(readFileSync(join(HOME, 'allowed.json'), 'utf8'));
check('the copy is good for 30 days, the same as the owner card', kept.until - kept.at === ALLOW_TTL && ALLOW_TTL === 30 * day);

// ---------- the copy and the card run out ----------
allow(HOME, [friend.pk], 31 * day);
check('a list copy older than 30 days is not used: the owner only', ai.allowed.length === 0 && !ai.mayReply(friend.pk) && ai.mayReply(owner.pk));
allow(HOME, [friend.pk], 29 * day);
check('a list copy 29 days old still holds', ai.mayReply(friend.pk));
giveCard(HOME, owner.sk, ai.pubkey, 31 * day);
check('the owner card ran out: no reply with the AI\'s own key, to anyone', !ai.mayReply(owner.pk) && !ai.mayReply(friend.pk));
check('and the owner is still the owner (their drafts and stop still work)', ai.isOwner(owner.pk));
giveCard(HOME, owner.sk, ai.pubkey, 29 * day);
check('a card 29 days old still holds', ai.mayReply(owner.pk) && ai.mayReply(friend.pk));
giveCard(HOME, owner.sk, ai.pubkey);

// ---------- one stop ----------
check('not stopped at first', !ai.stopped && !ai.stoppedByApp);
say(friend, STOP_KIND, { v: 1, stop: true, at: now() });
check('a stop from someone who is not the owner is ignored', !ai.stopped);
say(owner, STOP_KIND, { v: 1, stop: true, at: now() });
check("the owner's app stops it", ai.stopped && ai.stoppedByApp && !ai.mayReply(owner.pk));
ai.setStopped(false, now() + 5, 'this computer');
check("this computer's resume does not end the app's stop", ai.stopped && ai.stoppedByApp && stoppedFile().app.stopped === true);
ai.setStopped(true, now() + 6, 'this computer');
say(owner, STOP_KIND, { v: 1, stop: false, at: now() + 7 });
check("the app's resume ends the app's stop but not this computer's own", ai.stopped && !ai.stoppedByApp);
ai.setStopped(false, now() + 8, 'this computer');
check('and then this computer resumes its own: running again', !ai.stopped && ai.mayReply(owner.pk));
say(owner, STOP_KIND, { v: 1, stop: true, at: now() + 20 });
say(owner, STOP_KIND, { v: 1, stop: false, at: now() + 10 });
check('an older word of the app does not undo a newer one', ai.stoppedByApp);
// An older stop.json (one record, by who said it) is still read.
writeFileSync(join(HOME, 'stop.json'), JSON.stringify({ stopped: true, at: now(), by: 'owner' }));
check("an older stop.json by the owner is the app's stop", ai.stoppedByApp);
writeFileSync(join(HOME, 'stop.json'), JSON.stringify({ stopped: true, at: now(), by: 'this computer' }));
check("an older stop.json by this computer is this computer's own", ai.stopped && !ai.stoppedByApp);

rmSync(HOME, { recursive: true, force: true });
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
