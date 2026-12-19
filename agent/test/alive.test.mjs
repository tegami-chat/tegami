// "Is this AI running?" (lib.mjs ALIVE_ASK_KIND / ALIVE_KIND): only a running watch answers the
// owner's app, once per 30 s, never while stopped, never to anyone but the owner. No relay: the
// publish step is replaced by a recorder, and the asks are handed to receive() directly.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip17 from 'nostr-tools/nip17';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HOME = mkdtempSync(join(tmpdir(), 'tegami-alive-'));
process.env.TEGAMI_AGENT_HOME = HOME;
process.env.TEGAMI_SECRET_STORE = 'plain';
process.env.TEGAMI_RELAYS = 'ws://127.0.0.1:1';
const { Agent, ALIVE_ASK_KIND, ALIVE_KIND, ALIVE_TTL, wrapExpiring } = await import('../lib.mjs');

const ownerSk = generateSecretKey();
const ownerPk = getPublicKey(ownerSk);
const otherSk = generateSecretKey();

const ai = new Agent('alive');
ai.init({ name: 'Alive', model: 'Fake' });
ai.addContact({ pubkey: ownerPk, name: 'Owner', trusted: true });
ai.setOwner(ownerPk);
const other = getPublicKey(otherSk);
ai.addContact({ pubkey: other, name: 'Other', trusted: false });

// Records what would go to the relay.
const sent = [];
ai.connect = async () => {};
ai.pool = { publish: (_relays, wrap) => (sent.push(wrap), [Promise.resolve('ok')]) };

const ask = (sk, createdAt = Math.floor(Date.now() / 1000)) =>
  wrapExpiring(nip59.createRumor({ kind: ALIVE_ASK_KIND, content: JSON.stringify({ v: 1, n: Math.random() }), tags: [['p', ai.pubkey]], created_at: createdAt }, sk), sk, ai.pubkey, 60);
// The answers are wrapped for the owner: unwrap them with the owner's key.
const open = (wrap) => nip17.unwrapEvent(wrap, ownerSk);

// ---------- only a running watch answers ----------
ai.receive(ask(ownerSk));
await sleep(50);
check('an AI that is not in watch does not answer (mcp, pair, status)', sent.length === 0);

ai.aliveAnswering = true;
ai.receive(ask(ownerSk));
await sleep(50);
check('a watch answers the owner', sent.length === 1);
const rumor = open(sent[0]);
const body = JSON.parse(rumor.content);
check('the answer is kind ALIVE_KIND from the AI to the owner', rumor.kind === ALIVE_KIND && rumor.pubkey === ai.pubkey && sent[0].tags.some((t) => t[0] === 'p' && t[1] === ownerPk));
check('and says online with the time and nothing else', body.v === 1 && body.online === true && Math.abs(body.at - Date.now() / 1000) < 5 && Object.keys(body).sort().join() === 'at,online,v');
const exp = Number(sent[0].tags.find((t) => t[0] === 'expiration')?.[1]);
check('the envelope expires in 12 minutes, so the relay never pushes it and drops it', Math.abs(exp - (Math.floor(Date.now() / 1000) + ALIVE_TTL)) < 5);

// ---------- throttle ----------
ai.receive(ask(ownerSk));
ai.receive(ask(ownerSk));
await sleep(50);
check('asks within 30 s of the last answer are not answered again', sent.length === 1);
ai.aliveAnsweredAt -= 31;
ai.receive(ask(ownerSk));
await sleep(50);
check('after 30 s the next ask is answered', sent.length === 2);

// ---------- not for anyone else, not stale, not while stopped ----------
ai.aliveAnsweredAt = 0;
ai.receive(ask(otherSk));
ai.receive(ask(generateSecretKey()));
await sleep(50);
check('a contact who is not the owner, and a stranger, get no answer', sent.length === 2);
ai.receive(ask(ownerSk, Math.floor(Date.now() / 1000) - 180));
await sleep(50);
check('an ask older than 2 minutes is not answered', sent.length === 2);
ai.setStopped(true);
ai.receive(ask(ownerSk));
await sleep(50);
check('nothing is answered while the owner has stopped this AI', sent.length === 2);

// ---------- announceAlive ----------
check('announceAlive goes out even while stopped (it is how offline is told)', (await ai.announceAlive(false)) === true && sent.length === 3);
const off = JSON.parse(open(sent[2]).content);
check('with online false', off.online === false && off.v === 1);
ai.setStopped(false);
const HOME2 = mkdtempSync(join(tmpdir(), 'tegami-alive-'));
process.env.TEGAMI_AGENT_HOME = HOME2;
const lone = new Agent('alone');
lone.init({ name: 'Alone', model: 'Fake' });
lone.connect = async () => {};
lone.pool = { publish: () => (sent.push('x'), [Promise.resolve()]) };
check('with no owner, nothing is sent', (await lone.announceAlive(true)) === false && sent.length === 3);

for (const h of [HOME, HOME2]) rmSync(h, { recursive: true, force: true });
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
