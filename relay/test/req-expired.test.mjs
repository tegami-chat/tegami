// Expired envelopes are gone.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/req-expired.test.mjs
import { nip44 } from 'nostr-tools';
import * as nip42 from 'nostr-tools/nip42';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { register, trust } from './join.mjs';

const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const sockets = [];
const address = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;

async function connect(sk, opts) {
  const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': address(), 'X-Test-Opts': JSON.stringify(opts) } });
  let waiters = [];
  const inbox = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    waiters = waiters.filter((w) => !w(msg));
  });
  const next = (pred, ms = 60_000) =>
    new Promise((res, rej) => {
      const hit = inbox.find(pred);
      if (hit) return res(hit);
      const t = setTimeout(() => rej(new Error('timeout')), ms);
      waiters.push((m) => (pred(m) ? (clearTimeout(t), res(m), true) : false));
    });
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  sockets.push(ws);
  const [, challenge] = await next((m) => m[0] === 'AUTH');
  const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
  ws.send(JSON.stringify(['AUTH', auth]));
  await next((m) => m[0] === 'OK' && m[1] === auth.id);
  return { ws, inbox, next };
}
async function member() {
  const sk = generateSecretKey();
  await trust(sk);
  await register(sk);
  return { sk, pub: getPublicKey(sk) };
}
function envelope(to, createdAt, tags = []) {
  const wrapKey = generateSecretKey();
  const content = nip44.encrypt(`${Math.random()}`, nip44.getConversationKey(wrapKey, to));
  return finalizeEvent({ kind: 1059, created_at: createdAt, tags: [["p", to], ...tags], content }, wrapKey);
}

let q = 0;
async function ask(reader, filters) {
  const id = `q${++q}`;
  const from = reader.inbox.length;
  reader.ws.send(JSON.stringify(['REQ', id, ...filters]));
  await reader.next((m) => m[0] === 'EOSE' && m[1] === id);
  const got = reader.inbox.slice(from);
  reader.ws.send(JSON.stringify(['CLOSE', id]));
  const events = got.filter((m) => m[0] === 'EVENT' && m[1] === id).map((m) => m[2]);
  const read = Number(got.find((m) => m[0] === 'NOTICE' && m[1].startsWith('test: rows read '))?.[1].split(' ').at(-1));
  return { events, read };
}
async function send(c, batch) {
  const oks = batch.map((ev) => c.next((m) => m[0] === 'OK' && m[1] === ev.id));
  for (const ev of batch) c.ws.send(JSON.stringify(['EVENT', ev]));
  return (await Promise.all(oks)).filter((ok) => ok[2]).length;
}

const me = await member();
const now = Math.floor(Date.now() / 1000);
const roomy = { strangerBox: 1e9 };
const writer = await connect((await member()).sk, roomy);
const reader = await connect(me.sk, { rowsRead: 1 });
const filter = { kinds: [1059], '#p': [me.pub] };

const kept = [envelope(me.pub, now - 100), envelope(me.pub, now - 101, [['expiration', String(now + 3600)]])];
check('two envelopes to keep are saved', (await send(writer, kept)) === 2);
const quiet = await ask(reader, [filter]);
check(`the envelopes are there (${quiet.read})`, quiet.events.length === 2 && quiet.read <= 6);

// Several senders.
const writers = [];
for (let i = 0; i < 3; i++) writers.push(await connect((await member()).sk, roomy));
// Far enough ahead that signing and saving end first, also on a busy machine.
const until = Math.floor(Date.now() / 1000) + 30;
const batches = writers.map(() => Array.from({ length: 100 }, () => envelope(me.pub, now, [['expiration', String(until)]])));
const saved = (await Promise.all(writers.map((w, i) => send(w, batches[i])))).reduce((a, b) => a + b, 0);
check(`the short-lived envelopes are saved (${saved})`, saved === 300);
await new Promise((r) => setTimeout(r, until * 1000 - Date.now() + 2000));
const first = await ask(reader, [filter]);
check(`expired envelopes are gone (${first.events.length})`, first.events.length === 2 && first.events.every((e) => kept.some((k) => k.id === e.id)));
const second = await ask(reader, [filter]);
check(`the next read is the same (${second.read})`, second.events.length === 2 && second.read <= 6);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
