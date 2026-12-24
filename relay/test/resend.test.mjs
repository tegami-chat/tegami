// An envelope already saved, sent again, is answered OK and takes nothing from any cap.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/resend.test.mjs
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { admin, register, trust } from './join.mjs';

const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];

async function member() {
  const sk = generateSecretKey();
  await trust(sk);
  await register(sk);
  return sk;
}
async function connect(sk, headers = {}) {
  const ws = new WebSocket(RELAY, { headers });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  sockets.push(ws);
  const next = async (pred, from = 0) => {
    for (let i = 0; i < 200; i++) {
      const hit = inbox.slice(from).find(pred);
      if (hit) return hit;
      await wait(25);
    }
    throw new Error('timeout');
  };
  const [, challenge] = await next((m) => m[0] === 'AUTH');
  const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
  ws.send(JSON.stringify(['AUTH', auth]));
  await next((m) => m[0] === 'OK' && m[1] === auth.id);
  return async (ev) => {
    const from = inbox.length;
    ws.send(JSON.stringify(['EVENT', ev]));
    return next((m) => m[0] === 'OK' && m[1] === ev.id, from);
  };
}

const sk = await member();
const to = getPublicKey(await member());
const wrap = () => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'hello', tags: [['p', to]] }, sk), sk, to), to);
const again = (ok) => ok[2] === true && ok[3].startsWith('duplicate:');

// Two a day from this key to this recipient.
const send = await connect(sk, { 'X-Test-Limit': '2' });
const first = wrap();
check('an envelope is saved', (await send(first))[2] === true);
check('sent again it is answered OK', again(await send(first)) && again(await send(first)) && again(await send(first)));
const second = wrap();
check('…and took nothing from the daily number', (await send(second))[2] === true);
check('the daily number is now used up', (await send(wrap()))[2] === false);
check('…and what is saved is still answered OK', again(await send(first)) && again(await send(second)));

// The bytes saved per key and per invite, and a relay that is nearly full.
for (const [name, opts] of [['bytes of the key', { senderBytes: 10 }], ['bytes of the invite', { treeBytes: 10 }], ['a nearly full relay', { dbSize: 0, newKeySeconds: 3600 }]]) {
  const tight = await connect(sk, { 'X-Test-Opts': JSON.stringify(opts) });
  check(`${name}: a new envelope is refused`, (await tight(wrap()))[2] === false);
  check(`${name}: a saved one is answered OK`, again(await tight(first)));
}

const forged = { ...first, sig: second.sig };
check('a saved id with a wrong signature is not answered OK', (await send(forged))[2] === false);

// The counts of a day go up once for an envelope, however often it is sent.
const refused = (ok, why) => ok[2] === false && ok[3].includes(why);
const wrapFrom = (from) => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'hello', tags: [['p', to]] }, from), from, to), to);
const sentAgain = async (send, ev) => again(await send(ev)) && again(await send(ev)) && again(await send(ev));

// Room for two envelopes and a half.
for (const [name, key, why] of [['bytes of the key', 'senderBytes', 'from this key'], ['bytes of the invite', 'treeBytes', 'from this invite']]) {
  const from = await member();
  const [a, b, c] = [wrapFrom(from), wrapFrom(from), wrapFrom(from)];
  const counted = await connect(from, { 'X-Test-Opts': JSON.stringify({ [key]: Math.floor(JSON.stringify(a).length * 2.5) }) });
  check(`${name}: an envelope is saved`, (await counted(a))[2] === true);
  check(`${name}: sent again it is answered OK`, await sentAgain(counted, a));
  check(`${name}: it was counted once`, (await counted(b))[2] === true);
  check(`${name}: another envelope counts as before`, refused(await counted(c), why));
}

// Envelopes to keys that are not registered: 50 a day.
const temporary = () => {
  const now = Math.floor(Date.now() / 1000);
  const tags = [['p', getPublicKey(generateSecretKey())], ['expiration', String(now + 600)]];
  return finalizeEvent({ kind: 1059, created_at: now, tags, content: 'hello' }, generateSecretKey());
};
const toTemporary = await connect(await member());
const one = temporary();
check('to a key not registered: an envelope is saved', (await toTemporary(one))[2] === true);
check('to a key not registered: sent again it is answered OK', await sentAgain(toTemporary, one));
let others = 0;
for (let i = 0; i < 49; i++) others += (await toTemporary(temporary()))[2] ? 1 : 0;
check(`to a key not registered: it was counted once (${others})`, others === 49);
check('to a key not registered: another envelope counts as before', refused(await toTemporary(temporary()), 'unregistered'));

// An AI key and its owner.
const owner = await member();
const ai = await member();
const now = Math.floor(Date.now() / 1000);
const card = finalizeEvent({ kind: 25070, created_at: now, content: '', tags: [['p', getPublicKey(ai)], ['expiration', String(now + 86400)]] }, owner);
check('an AI key is registered', (await register(ai, { ai_card: card })).json?.ai === true);
const counts = async () => {
  const ofOwner = (await admin('ais', getPublicKey(owner))).json;
  const owners = (await admin('ais', undefined)).json;
  return [ofOwner?.find((r) => r.pubkey === getPublicKey(ai))?.today, owners?.find((r) => r.owner === getPublicKey(owner))?.today];
};
const fromAi = await connect(ai);
const mine = wrapFrom(ai);
check('the AI: an envelope is saved', (await fromAi(mine))[2] === true);
check('the AI: sent again it is answered OK', await sentAgain(fromAi, mine));
check(`the AI: counted once, for the AI and for its owner (${await counts()})`, (await counts()).join() === '1,1');
check('the AI: another envelope counts as before', (await fromAi(wrapFrom(ai)))[2] === true && (await counts()).join() === '2,2');

// With the recipient connected and the sender's budget for delivery used up.
const reader = await member();
const listening = new WebSocket(RELAY);
sockets.push(listening);
await new Promise((resolve, reject) => {
  listening.on('error', reject);
  listening.on('message', (data) => {
    const m = JSON.parse(data.toString());
    if (m[0] === 'AUTH') listening.send(JSON.stringify(['AUTH', finalizeEvent(nip42.makeAuthEvent(RELAY, m[1]), reader)]));
    else if (m[0] === 'OK') listening.send(JSON.stringify(['REQ', 'r', { kinds: [1059], '#p': [getPublicKey(reader)] }]));
    else if (m[0] === 'EOSE') resolve();
  });
});
const writer = await member();
const toReader = () => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'x'.repeat(2000), tags: [['p', getPublicKey(reader)]] }, writer), writer, getPublicKey(reader)), getPublicKey(reader));
const little = await connect(writer, { 'X-Test-Opts': JSON.stringify({ fan: 1 }) });
const delivered = toReader();
check('delivery: an envelope is saved', (await little(delivered))[2] === true);
check('delivery: a saved one is answered OK', again(await little(delivered)));

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
