// Everything waiting for a key can be read, so a deletion with `seen` can cover it: created_at outside what a
// REQ reads is refused, and until_id pages through more envelopes of one second than one answer holds.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/paging.test.mjs
import { createHash } from 'node:crypto';
import { nip44 } from 'nostr-tools';
import * as nip42 from 'nostr-tools/nip42';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { HTTP, register, trust } from './join.mjs';

const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** What the app sends as `seen`: the ids it has fetched, in order, one a line, hashed. */
const seenOf = (ids) => sha([...ids].sort().join('\n'));
const sockets = [];
const address = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;

async function connect(sk) {
  const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': address() } });
  let waiters = [];
  const inbox = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    waiters = waiters.filter((w) => !w(msg));
  });
  const next = (pred, ms = 20_000) =>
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
/** An envelope for `to` with a chosen created_at: the relay sees only the outside. */
function envelope(to, createdAt) {
  const wrapKey = generateSecretKey();
  const content = nip44.encrypt(`${Math.random()}`, nip44.getConversationKey(wrapKey, to));
  return finalizeEvent({ kind: 1059, created_at: createdAt, tags: [['p', to]], content }, wrapKey);
}
async function send(c, ev) {
  c.ws.send(JSON.stringify(['EVENT', ev]));
  return c.next((m) => m[0] === 'OK' && m[1] === ev.id);
}
let q = 0;
async function page(c, pub, filter = {}) {
  const id = `q${++q}`;
  c.ws.send(JSON.stringify(['REQ', id, { kinds: [1059], '#p': [pub], ...filter }]));
  await c.next((m) => m[0] === 'EOSE' && m[1] === id);
  const out = c.inbox.filter((m) => m[0] === 'EVENT' && m[1] === id).map((m) => m[2]);
  c.ws.send(JSON.stringify(['CLOSE', id]));
  return out;
}
async function deleteAccount(sk, seen, headers = {}) {
  const text = JSON.stringify({ delete: 'account', seen });
  const ev = finalizeEvent(
    { kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', `${HTTP}/account`], ['method', 'DELETE'], ['payload', sha(text)]] },
    sk,
  );
  const r = await fetch(`${HTTP}/account`, {
    method: 'DELETE',
    body: text,
    headers: { ...headers, 'X-Test-Ip': address(), 'Content-Type': 'application/json', Authorization: 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64') },
  });
  return { status: r.status, json: await r.json() };
}

const writer = await member();
const now = Math.floor(Date.now() / 1000);

// Outside the range.
const me = await member();
const w = await connect(writer.sk);
for (const at of [-5, 2 ** 40 + 5]) {
  const ok = await send(w, envelope(me.pub, at));
  check(`created_at ${at} is refused`, ok[2] === false && ok[3].startsWith('invalid:'));
}
const reader = await connect(me.sk);
const inRange = await page(reader, me.pub);
const gone = await deleteAccount(me.sk, seenOf(inRange.map((e) => e.id)));
check(`…so deleting with what was read succeeds (${gone.status})`, gone.status === 200);

// 600 envelopes of one second.
const many = await member();
const sent = [];
for (let s = 0; s < 6; s++) {
  const c = await connect(s === 0 ? writer.sk : (await member()).sk);
  const batch = Array.from({ length: 100 }, () => envelope(many.pub, now));
  const oks = await Promise.all(batch.map((ev) => send(c, ev)));
  sent.push(...batch.filter((_, i) => oks[i][2]).map((e) => e.id));
}
check(`600 envelopes of one second are saved (${sent.length})`, sent.length === 600);
const r = await connect(many.sk);
const first = await page(r, many.pub);
check('one answer holds 500, ordered by id within the second', first.length === 500 && first.every((e, i) => i === 0 || first[i - 1].id < e.id));
const last = first.at(-1);
const rest = await page(r, many.pub, { until: last.created_at, until_id: last.id });
const all = new Set([...first, ...rest].map((e) => e.id));
check(`until_id reads the rest, none twice (${rest.length})`, rest.length === 100 && all.size === 600 && sent.every((id) => all.has(id)));
check('until alone still includes its own second', (await page(r, many.pub, { until: now })).length === 500);
check('a malformed until_id is ignored', (await page(r, many.pub, { until: now, until_id: 'x' })).length === 500);
check('…and so is until_id without until', (await page(r, many.pub, { until_id: last.id })).length === 500);
const older = envelope(many.pub, now - 10);
await send(w, older);
const after = await page(r, many.pub, { until: now, until_id: last.id });
check('after until_id come the older seconds too', after.length === 101 && after.at(-1).id === older.id);
all.add(older.id);

// An envelope that arrives while the ids are being compared.
const deleting = deleteAccount(many.sk, seenOf([...all]), { 'X-Test-Seen-Delay': '3000' });
await new Promise((res) => setTimeout(res, 1000));
const late = await send(w, envelope(many.pub, now));
const during = await deleting;
check(`an envelope arriving during the comparison stops the deletion (${during.status})`, late[2] === true && during.status === 409);
all.add(late[1]);
const done = await deleteAccount(many.sk, seenOf([...all]));
check(`with all of them read, the deletion succeeds (${done.status})`, done.status === 200 && done.json.envelopes === 602);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
