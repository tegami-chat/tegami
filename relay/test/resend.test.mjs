// An envelope already saved, sent again, is answered OK and takes nothing from any cap.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/resend.test.mjs
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { register, trust } from './join.mjs';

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

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
