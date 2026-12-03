// The AI's profile card: the name and picture its owner chose in the desktop app go to each contact
// like a person's card (PROFILE_KIND {name, avatar}), the picture encrypted and uploaded to the file
// server. Also the four facts with the model known after a reply, and reading what Claude Code and
// Codex print. Runs against the development relay of ../client (files included).
import { spawn } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as nip17 from 'nostr-tools/nip17';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';

useWebSocketImplementation(WebSocket);
const ROOT = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.RELAY_PORT || 7466);
const RELAY = `ws://localhost:${PORT}`;
const HTTP = `http://localhost:${PORT}`;
const ROOT_DIR = mkdtempSync(join(tmpdir(), 'tegami-profile-'));
process.env.TEGAMI_AGENTS_ROOT = ROOT_DIR;
process.env.TEGAMI_RELAYS = RELAY;
process.env.TEGAMI_SECRET_STORE = 'plain';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const { withModel, aboutOf } = await import('../about.mjs');
const { readOutput } = await import('../backends.mjs');
const { Agent, PROFILE_KIND, OWNER_CARD_KIND } = await import('../lib.mjs');
const friends = await import('../friends.mjs');

// ---------- reading what the programs print ----------
const claudeJson = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ' こんにちは ', modelUsage: { 'claude-opus-5-5': { inputTokens: 1 } } });
check('Claude Code JSON: the reply and its model', JSON.stringify(readOutput('claude-json', claudeJson)) === JSON.stringify({ text: 'こんにちは', model: 'claude-opus-5-5' }));
check('Claude Code plain text (a stand-in, an older one): the text is the reply', readOutput('claude-json', 'fake: hi').text === 'fake: hi' && readOutput('claude-json', 'fake: hi').model === '');
let stopped = '';
try {
  readOutput('claude-json', JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }));
} catch (e) {
  stopped = e.message;
}
check('Claude Code JSON that ended in an error: an error, not an empty reply', stopped.includes('error_max_turns'));
check('Codex: the model from its header on stderr', readOutput('codex', '2\n', 'OpenAI Codex v0.1\n--------\nmodel: gpt-6-luna\nprovider: openai\n').model === 'gpt-6-luna');
check('a plain command: no model', readOutput(undefined, 'x', 'model: y').model === '');
check('withModel fills the model only where the facts name none', withModel(aboutOf({ type: 'codex' }), 'gpt-6-luna').model === 'gpt-6-luna' && withModel({ model: 'a' }, 'b').model === 'a' && withModel({ kind: 'Claude' }, '').model === undefined);

// ---------- through a relay ----------
const relay = spawn(process.execPath, [join(ROOT, '../client/dev/relay.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await sleep(800);
try {
  const made = friends.createFriend({ name: 'クロード', backend: { type: 'claude-code' } });
  const ai = new Agent(made.id);
  const dir = join(ROOT_DIR, made.id);
  const person = () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const pool = new SimplePool();
    const onauth = async (t) => finalizeEvent(t, sk);
    const inbox = [];
    pool.subscribe([RELAY], { kinds: [1059], '#p': [pk] }, { onauth, onevent: (w) => inbox.push({ w, r: nip17.unwrapEvent(w, sk) }) });
    const cards = () => inbox.filter((x) => x.r.kind === PROFILE_KIND && x.r.pubkey === ai.pubkey);
    return { sk, pk, pool, cards };
  };
  const owner = person();
  const friend = person();
  for (const pk of [owner.pk, friend.pk, ai.pubkey]) await fetch(`${HTTP}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: pk }) });
  ai.addContact({ pubkey: owner.pk, name: 'テストA', trusted: true });
  ai.addContact({ pubkey: friend.pk, name: 'ともだち' });
  const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await sleep(100);
    }
    return false;
  };

  check('first share: a card to each contact', (await ai.shareProfile()) === 2);
  await until(() => owner.cards().length && friend.cards().length);
  const first = JSON.parse(owner.cards()[0]?.r.content ?? '{}');
  check('the card names the AI and has no picture (the app shows its own)', first.name === 'クロード' && first.avatar === null);
  check('the envelope is quiet (no "new message" push)', owner.cards()[0]?.w.tags.some((t) => t[0] === 't' && t[1] === 'quiet'));
  check('nothing changed: nothing is sent again', (await ai.shareProfile()) === 0);

  friends.renameFriend(made.id, '  わたしの  AI ');
  const png = readFileSync(join(ROOT, '..', 'desktop', 'build', 'icon.png'));
  friends.setFriendPicture(made.id, png);
  check('renamed: the four facts stay', JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8')).about.app === 'Claude Code' && friends.listFriends()[0].name === 'わたしの AI');
  check('a new name and picture: sent again to each', (await ai.shareProfile()) === 2);
  await until(() => friend.cards().length >= 2);
  const card = JSON.parse(friend.cards().at(-1)?.r.content ?? '{}');
  check('the card has the new name', card.name === 'わたしの AI');
  const enc = new Uint8Array(await (await fetch(card.avatar?.url?.replace(/^https?:\/\/[^/]+/, HTTP) ?? `${HTTP}/x`)).arrayBuffer());
  let same = false;
  try {
    const d = createDecipheriv('aes-256-gcm', Buffer.from(card.avatar.key, 'hex'), Buffer.from(card.avatar.nonce, 'hex'));
    d.setAuthTag(Buffer.from(enc.subarray(enc.length - 16)));
    same = Buffer.concat([d.update(enc.subarray(0, enc.length - 16)), d.final()]).equals(png);
  } catch {
    same = false;
  }
  check('the picture on the file server opens with the key in the card, and is the one chosen', same);
  check('the stored picture is only a PNG of the right size', (() => {
    try {
      friends.setFriendPicture(made.id, Buffer.from('not a png'));
      return false;
    } catch {
      return true;
    }
  })());

  friends.setFriendPicture(made.id, null);
  check('back to the default picture: avatar null goes out', (await ai.shareProfile()) === 2);
  await until(() => owner.cards().length >= 3);
  check('the last card says no picture', JSON.parse(owner.cards().at(-1)?.r.content ?? '{}').avatar === null);

  // Who the AI is connected to: the owner's signed card (owner-card.json), checked again here.
  check('no card: no owner known', friends.listFriends()[0].owner === null);
  const c = finalizeEvent({ kind: OWNER_CARD_KIND, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['p', ai.pubkey], ['expiration', '1']] }, owner.sk);
  writeFileSync(join(dir, 'owner-card.json'), JSON.stringify({ at: 1, card: c }));
  check('a good card: the owner is the one who signed it (an expired card still says who)', friends.listFriends()[0].owner === owner.pk);
  writeFileSync(join(dir, 'owner-card.json'), JSON.stringify({ at: 1, card: { ...c, pubkey: friend.pk } }));
  check('a card with a wrong signature: no owner', friends.listFriends()[0].owner === null);
  const other = finalizeEvent({ kind: OWNER_CARD_KIND, created_at: 1, content: '', tags: [['p', friend.pk]] }, owner.sk);
  writeFileSync(join(dir, 'owner-card.json'), JSON.stringify({ at: 1, card: other }));
  check('a card for another AI: no owner', friends.listFriends()[0].owner === null);

  // The model Claude Code answered with shows as the fourth fact.
  writeFileSync(join(dir, 'model.json'), JSON.stringify({ model: 'claude-opus-5-5', at: 1 }));
  check('the model of the last reply shows with the facts', friends.listFriends()[0].about.model === 'claude-opus-5-5');
  check('and goes in the tag on its messages', JSON.parse(ai.myAiTag()[6]).m === 'claude-opus-5-5');
  owner.pool.close([RELAY]);
  friend.pool.close([RELAY]);
  ai.pool?.close?.([RELAY]);
} finally {
  relay.kill();
  rmSync(ROOT_DIR, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
