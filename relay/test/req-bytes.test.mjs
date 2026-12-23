// The budget of bytes read, and reading page by page.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/req-bytes.test.mjs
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

let q = 0;
// The events of one answer, or the reason it was refused.
async function ask(reader, filter) {
  const id = `q${++q}`;
  const from = reader.inbox.length;
  reader.ws.send(JSON.stringify(['REQ', id, filter]));
  const end = await reader.next((m) => (m[0] === 'EOSE' || m[0] === 'CLOSED') && m[1] === id);
  const events = reader.inbox.slice(from).filter((m) => m[0] === 'EVENT' && m[1] === id).map((m) => m[2]);
  reader.ws.send(JSON.stringify(['CLOSE', id]));
  return { events, closed: end[0] === 'CLOSED' ? end[2] : null };
}
async function send(c, batch) {
  const oks = batch.map((ev) => c.next((m) => m[0] === 'OK' && m[1] === ev.id));
  for (const ev of batch) c.ws.send(JSON.stringify(['EVENT', ev]));
  return (await Promise.all(oks)).filter((ok) => ok[2]).length;
}

const me = await member();
const now = Math.floor(Date.now() / 1000);
const writer = await connect((await member()).sk, { strangerBox: 1e9, strangerTotal: 1e9 });
const saved = await send(writer, Array.from({ length: 30 }, (_, i) => envelope(me.pub, now - i)));
// A second mailbox, for reading page by page.
const other = await member();
await send(writer, Array.from({ length: 30 }, (_, i) => envelope(other.pub, now - i)));
check(`the envelopes are saved (${saved})`, saved === 30);

// Small answers and a small budget.
const reader = await connect(me.sk, { bytes: 4000, readBytes: 8000, reqFree: 1 });
const filter = { kinds: [1059], '#p': [me.pub] };
const first = await ask(reader, filter);
const second = await ask(reader, filter);
check(`the first answers are whole (${first.events.length} and ${second.events.length})`, first.events.length > 1 && second.events.length === first.events.length);
let refused = null;
for (let i = 0; i < 3 && !refused; i++) refused = (await ask(reader, filter)).closed;
check(`then the budget holds (${refused})`, !!refused?.startsWith('rate-limited'));

// Reading on with `until`, a page at a time, as the apps do.
const paced = await connect(other.sk, { bytes: 4000, readBytes: 16000, reqFree: 1 });
const seen = new Set();
let oldest = now;
let refusals = 0;
for (let pages = 0; pages < 40; pages++) {
  const page = await ask(paced, { ...filter, '#p': [other.pub], until: oldest });
  if (page.closed) refusals++;
  const fresh = page.events.filter((e) => !seen.has(e.id));
  if (!fresh.length) break;
  for (const e of fresh) {
    seen.add(e.id);
    oldest = Math.min(oldest, e.created_at);
  }
  await new Promise((r) => setTimeout(r, 1100));
}
check(`the whole mailbox is read page by page (${seen.size}, ${refusals})`, seen.size === 30 && refusals === 0);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
