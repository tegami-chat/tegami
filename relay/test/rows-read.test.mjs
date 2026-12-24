// Reading envelopes that share one second, page by page: until_id reads all of them, none missed or twice.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/rows-read.test.mjs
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
function envelope(to, createdAt) {
  const wrapKey = generateSecretKey();
  const content = nip44.encrypt(`${Math.random()}`, nip44.getConversationKey(wrapKey, to));
  return finalizeEvent({ kind: 1059, created_at: createdAt, tags: [['p', to]], content }, wrapKey);
}

const me = await member();
const now = Math.floor(Date.now() / 1000);
const sent = [];
// No limit on envelopes from people not written to: this test is about reading.
const roomy = { strangerBox: 1e9 };
const writers = await Promise.all(Array.from({ length: 30 }, member));
for (const w of writers) {
  const c = await connect(w.sk, roomy);
  const batch = Array.from({ length: 100 }, () => envelope(me.pub, now));
  const oks = batch.map((ev) => c.next((m) => m[0] === 'OK' && m[1] === ev.id));
  for (const ev of batch) c.ws.send(JSON.stringify(['EVENT', ev]));
  (await Promise.all(oks)).forEach((ok, i) => ok[2] && sent.push(batch[i].id));
}
check(`the envelopes are saved (${sent.length})`, sent.length === 3000);
const older = envelope(me.pub, now - 10);
const c = await connect(writers[0].sk, roomy);
c.ws.send(JSON.stringify(['EVENT', older]));
await c.next((m) => m[0] === 'OK' && m[1] === older.id);

const reader = await connect(me.sk, { rowsRead: 1 });
let q = 0;
async function page(filter) {
  const id = `q${++q}`;
  const from = reader.inbox.length;
  reader.ws.send(JSON.stringify(['REQ', id, { kinds: [1059], '#p': [me.pub], ...filter }]));
  await reader.next((m) => m[0] === 'EOSE' && m[1] === id);
  const got = reader.inbox.slice(from);
  reader.ws.send(JSON.stringify(['CLOSE', id]));
  const events = got.filter((m) => m[0] === 'EVENT' && m[1] === id).map((m) => m[2]);
  const read = Number(got.find((m) => m[0] === 'NOTICE' && m[1].startsWith('test: rows read '))?.[1].split(' ').at(-1));
  return { events, read };
}
const few = (p) => p.read <= p.events.length * 2 + 2;

const first = await page({});
check(`one answer: the count is right (${first.read})`, first.events.length === 500 && few(first));
const one = await page({ limit: 1 });
check(`one envelope: the count is right (${one.read})`, one.events.length === 1 && few(one));
const all = first.events.map((e) => e.id);
let last = first.events.at(-1);
const reads = [];
let cheap = true;
for (let i = 0; i < 10 && last; i++) {
  const p = await page({ until: last.created_at, until_id: last.id });
  if (p.events.length) reads.push(`${p.events.length}:${p.read}`);
  cheap &&= few(p);
  all.push(...p.events.map((e) => e.id));
  last = p.events.at(-1);
}
check(`each page: the count is right (${reads.join(' ')})`, cheap);
check(`until_id reads all of them, none twice (${all.length})`, all.length === 3001 && new Set(all).size === 3001 && sent.every((id) => all.includes(id)) && all.at(-1) === older.id);
const nothing = await page({ until: now - 10, until_id: older.id, since: now - 5 });
check('since applies after until_id too', nothing.events.length === 0 && nothing.read <= 2);
const bounded = await page({ until: now, until_id: '0'.repeat(64), since: now, limit: 3 });
check(`…in the second itself (${bounded.read})`, bounded.events.length === 3 && few(bounded));

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
