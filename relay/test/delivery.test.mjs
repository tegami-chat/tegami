// Delivery to open connections, and the connections of one key.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/delivery.test.mjs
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
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(sk, opts = {}, headers = {}) {
  const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': address(), 'X-Test-Opts': JSON.stringify(opts), ...headers } });
  const c = { ws, frames: [], msgs: [], closed: null };
  let waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    c.frames.push(raw.toString());
    c.msgs.push(msg);
    waiters = waiters.filter((w) => !w(msg));
  });
  ws.on('close', (code) => {
    c.closed = code;
    waiters = waiters.filter((w) => !w(['closed']));
  });
  c.next = (pred, ms = 30_000) =>
    new Promise((res, rej) => {
      const hit = c.msgs.find(pred);
      if (hit) return res(hit);
      const t = setTimeout(() => rej(new Error('timeout')), ms);
      waiters.push((m) => (pred(m) ? (clearTimeout(t), res(m), true) : false));
    });
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  sockets.push(ws);
  const [, challenge] = await c.next((m) => m[0] === 'AUTH');
  c.login = () => {
    const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
    ws.send(JSON.stringify(['AUTH', auth]));
    return c.next((m) => (m[0] === 'OK' && m[1] === auth.id) || m[0] === 'closed');
  };
  await c.login();
  return c;
}
async function member(invited = true) {
  const sk = generateSecretKey();
  if (invited) await trust(sk);
  const r = await register(sk, invited ? {} : { turnstile: 'dev-pass' }, { 'X-Test-Ip': address() });
  if (r.status !== 200) throw new Error(`register failed: ${r.status}`);
  return { sk, pub: getPublicKey(sk) };
}
function envelope(to, size = 1200) {
  const wrapKey = generateSecretKey();
  const content = nip44.encrypt('a'.repeat(size), nip44.getConversationKey(wrapKey, to));
  return finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', to]], content }, wrapKey);
}
async function send(c, ev) {
  const from = c.msgs.length;
  const answer = () => c.msgs.slice(from).find((m) => m[0] === 'OK' && m[1] === ev.id);
  c.ws.send(JSON.stringify(['EVENT', ev]));
  await c.next(() => answer());
  const [, , ok, why] = answer();
  return { ok, why };
}
async function listen(c, pub, subIds) {
  for (const id of subIds) c.ws.send(JSON.stringify(['REQ', id, { kinds: [1059], '#p': [pub] }]));
  await Promise.all(subIds.map((id) => c.next((m) => m[0] === 'EOSE' && m[1] === id)));
}
const got = (c, subId, ids) => c.msgs.filter((m) => m[0] === 'EVENT' && m[1] === subId && ids.has(m[2].id)).length;

// Delivery to a recipient with open connections.
const many = await member();
const subIds = Array.from({ length: 20 }, (_, i) => `s${i}`);
const heavy = [];
for (let i = 0; i < 20; i++) {
  const c = await connect(many.sk, { fanExtra: 2_000_000, reqFree: 1 });
  await listen(c, many.pub, subIds);
  heavy.push(c);
}
const alice = await member();
const bob = await member();
const bobConn = await connect(bob.sk);
await listen(bobConn, bob.pub, ['b']);
const a = await connect(alice.sk);
const sent = [...Array.from({ length: 100 }, () => envelope(many.pub)), ...Array.from({ length: 3 }, () => envelope(many.pub, 60_000))];
let accepted = 0;
for (const ev of sent) accepted += (await send(a, ev)).ok ? 1 : 0;
check(`all of them are accepted (${accepted})`, accepted === sent.length);
const toBob = envelope(bob.pub);
check('and the next one, to someone else', (await send(a, toBob)).ok);
await bobConn.next((m) => m[0] === 'EVENT' && m[2].id === toBob.id);
await pause(2000);
const ids = new Set(sent.map((ev) => ev.id));
check('every connection gets every one', heavy.every((c) => got(c, 's0', ids) === sent.length));
const further = heavy.reduce((n, c) => n + subIds.slice(1).reduce((m, id) => m + got(c, id, ids), 0), 0);
check('delivery stays within its budget', further > 0 && further < sent.length * 20 * 19 * 0.5);
for (const c of heavy) c.ws.close();

// The sender's budget.
const carol = await member();
const dave = await member();
const d = [await connect(dave.sk), await connect(dave.sk)];
for (const c of d) await listen(c, dave.pub, ['d']);
const small = await connect(carol.sk, { fan: 100_000 }, { 'X-Test-Limit': '2' });
const big = [envelope(dave.pub, 60_000), envelope(dave.pub, 60_000)];
check('the first one is delivered', (await send(small, big[0])).ok);
const refused = await send(small, big[1]);
check(`the next one waits (${refused.why})`, !refused.ok && refused.why.startsWith('rate-limited:'));
await send(small, big[1]);
check('one to someone else passes', (await send(small, envelope((await member()).pub, 60_000))).ok);
await pause(1500);
check('sent again it is accepted', (await send(small, big[1])).ok);

// The text that arrives.
const erin = await member();
const e = await connect(erin.sk);
const names = ['plain', 'a "quoted" \\ name', '日本語の名前'];
await listen(e, erin.pub, names);
for (const open of [false, true]) {
  const writer = await connect((await member(!open)).sk);
  const ev = envelope(erin.pub);
  await send(writer, ev);
  await pause(500);
  const expected = names.map((id) => JSON.stringify(['EVENT', id, open ? { ...ev, tegami_open: 1 } : ev]));
  check(`the same text${open ? ' with the mark' : ''}`, expected.every((f) => e.frames.includes(f)));
}

// A connection goes away.
const frank = await member();
const f = [await connect(frank.sk), await connect(frank.sk), await connect(frank.sk)];
for (const c of f) await listen(c, frank.pub, ['f']);
const g = await connect((await member()).sk);
const last = envelope(frank.pub);
f[0].ws.terminate();
check('the sender gets OK', (await send(g, last)).ok);
await Promise.all(f.slice(1).map((c) => c.next((m) => m[0] === 'EVENT' && m[2].id === last.id)));
check('the others get it', true);

// Connections of one key.
const hana = await member();
const h = [];
for (let i = 0; i < 3; i++) h.push(await connect(hana.sk, { conns: 3 }));
await h[2].login();
await pause(300);
check('logging in again on one connection closes nothing', h.every((c) => c.closed === null));
h.push(await connect(hana.sk, { conns: 3 }));
await pause(500);
check('past the number, the oldest gives way', h[0].closed === 4009 && h.slice(1).every((c) => c.closed === null));
h.push(await connect(hana.sk, { conns: 3 }));
await pause(500);
check('the number holds right after that', h[4].closed === 4009 && h.slice(1, 4).every((c) => c.closed === null));
const other = await connect((await member()).sk, { conns: 3 });
check('other keys are not touched', other.closed === null && h.slice(1, 4).every((c) => c.closed === null));

// A connection that closed is not counted.
const june = await member();
const j = [];
for (let i = 0; i < 3; i++) j.push(await connect(june.sk, { conns: 3 }));
j[0].ws.close();
await pause(500);
j.push(await connect(june.sk, { conns: 3 }));
await pause(500);
check('a closed connection makes room', j.slice(1).every((c) => c.closed === null));

// Reconnecting.
const ivy = await member();
let answered = 0;
let opened = 0;
let again = true;
function keep() {
  const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': '10.250.0.1', 'X-Test-Opts': JSON.stringify({ conns: 3 }) } });
  let id;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m[0] === 'AUTH') {
      const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, m[1]), ivy.sk);
      id = auth.id;
      ws.send(JSON.stringify(['AUTH', auth]));
    } else if (m[0] === 'OK' && m[1] === id) ws.send(JSON.stringify(['REQ', 'i', { kinds: [1059], '#p': [ivy.pub] }]));
    else if (m[0] === 'EOSE') answered++;
  });
  ws.on('open', () => opened++);
  ws.on('error', () => {});
  ws.on('close', () => again && keep());
  sockets.push(ws);
}
for (let i = 0; i < 5; i++) {
  keep();
  await pause(300);
}
await pause(4000);
again = false;
check('reconnecting works', answered >= 3 && answered <= 4);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
