// The count of waiting envelopes.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/count-rows.test.mjs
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

async function connect(sk, opts = {}) {
  const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': address(), 'X-Test-Opts': JSON.stringify(opts) } });
  let waiters = [];
  const inbox = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    waiters = waiters.filter((w) => !w(msg));
  });
  const next = (pred, ms = 30_000) =>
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
async function member(invited = true) {
  const sk = generateSecretKey();
  if (invited) await trust(sk);
  const r = await register(sk, invited ? {} : { turnstile: 'dev-pass' }, { 'X-Test-Ip': address() });
  if (r.status !== 200) throw new Error(`register failed: ${r.status}`);
  return { sk, pub: getPublicKey(sk) };
}
function envelope(to) {
  const wrapKey = generateSecretKey();
  const content = nip44.encrypt(`${Math.random()}`, nip44.getConversationKey(wrapKey, to));
  return finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', to]], content }, wrapKey);
}
async function send(c, ev) {
  const from = c.inbox.length;
  c.ws.send(JSON.stringify(['EVENT', ev]));
  const ok = await c.next((m) => m[0] === 'OK' && m[1] === ev.id);
  const note = c.inbox.slice(from).find((m) => m[0] === 'NOTICE' && m[1].startsWith('test: rows read '));
  return { saved: ok[2], read: note ? Number(note[1].split(' ').at(-1)) : null };
}

const me = await member();
let held = 0;
for (let i = 0; i < 6; i++) {
  const c = await connect((await member()).sk);
  const batch = Array.from({ length: 100 }, () => envelope(me.pub));
  const oks = batch.map((ev) => c.next((m) => m[0] === 'OK' && m[1] === ev.id));
  for (const ev of batch) c.ws.send(JSON.stringify(['EVENT', ev]));
  held += (await Promise.all(oks)).filter((ok) => ok[2]).length;
}
check(`the envelopes are saved (${held})`, held === 600);

const guest = await connect((await member(false)).sk, { rowsRead: 1 });
const first = await send(guest, envelope(me.pub));
check(`the count is right (${first.read})`, first.saved && first.read !== null && first.read <= 2);
let last = first;
for (let i = 0; i < 4; i++) last = await send(guest, envelope(me.pub));
check(`the count stays right (${last.read})`, last.saved && last.read !== null && last.read <= 6);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
