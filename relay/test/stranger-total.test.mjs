// Envelopes from people the recipient has not written to: whatever their branches, they stop at a total counted
// in the database, and a long invite chain is one branch.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/stranger-total.test.mjs
import { createHash } from 'node:crypto';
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

async function client(sk, opts = {}) {
  const ip = () => Math.floor(Math.random() * 250);
  const ws = new WebSocket(RELAY, {
    headers: { 'X-Test-Ip': `10.${ip()}.${ip()}.${ip()}`, 'X-Test-Opts': JSON.stringify({ strangerBox: 2, strangerBranch: 2, ...opts }) },
  });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  sockets.push(ws);
  const next = async (pred) => {
    for (let i = 0; i < 200; i++) {
      const hit = inbox.find(pred);
      if (hit) return hit;
      await wait(25);
    }
    throw new Error('timeout');
  };
  const send = async (ev) => (ws.send(JSON.stringify(['EVENT', ev])), next((m) => m[0] === 'OK' && m[1] === ev.id));
  const [, challenge] = await next((m) => m[0] === 'AUTH');
  const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
  ws.send(JSON.stringify(['AUTH', auth]));
  await next((m) => m[0] === 'OK' && m[1] === auth.id);
  const wrap = (to) => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'hello', tags: [['p', to]] }, sk), sk, to), to);
  return { sk, pub: getPublicKey(sk), to: async (p) => send(wrap(p)) };
}

/** How many of `n` envelopes from `c` to `p` are accepted. */
async function accepted(c, p, n = 1) {
  let ok = 0;
  for (let i = 0; i < n; i++) if ((await c.to(p))[2]) ok++;
  return ok;
}

async function root() {
  const sk = generateSecretKey();
  await trust(sk);
  return { sk, code: (await register(sk)).json?.code };
}
async function invited(by) {
  const sk = generateSecretKey();
  const r = await register(sk, { invite: by.code });
  if (r.json?.via !== 'invite') throw new Error(`invite failed: ${JSON.stringify(r.json)}`);
  return { sk, code: (await register(sk)).json?.code };
}

const HTTP = RELAY.replace(/^ws/, 'http').replace(/\/$/, '');
const authorization = (sk, url, method, text) => {
  const payload = createHash('sha256').update(text).digest('hex');
  const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', method], ['payload', payload]] }, sk);
  return 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64');
};
const recipient = async () => {
  const r = await root();
  return { ...r, pub: getPublicKey(r.sk) };
};

// A chain of 16 keys, each invited by the one before. Past the box, the lowest ones are still one branch.
const chain = [await root()];
while (chain.length < 16) chain.push(await invited(chain.at(-1)));
const deep = await recipient();
await accepted(await client(chain[0].sk), deep.pub, 2);
let through = 0;
for (const k of chain.slice(11)) through += await accepted(await client(k.sk), deep.pub);
check('the keys far down one invite chain count as one branch', through === 2);

// Independent keys, each its own branch, with a branch number that never binds (as after the counts start again).
const roomy = { strangerTotal: 5, strangerBranch: 1000 };
const full = await recipient();
const others = [await root(), await root(), await root()];
const [a, b, c] = await Promise.all(others.map((k) => client(k.sk, roomy)));
check('all branches together stop at the total', (await accepted(a, full.pub, 2)) + (await accepted(b, full.pub, 2)) + (await accepted(c, full.pub, 2)) === 5);
const said = await c.to(full.pub);
check('…with the same words', said[2] === false && said[3] === 'rate-limited: the recipient has too many waiting messages from people they have not written to');

// A key in the middle of a chain deletes its account: the keys below become another branch, the total stays.
const top = await root();
const mid = await invited(top);
const low = await invited(mid);
const gone = await recipient();
const [t, l] = [await client(top.sk, { strangerTotal: 4 }), await client(low.sk, { strangerTotal: 4 })];
await accepted(t, gone.pub, 4);
const body = JSON.stringify({ delete: 'account' });
const del = await fetch(`${HTTP}/account`, {
  method: 'DELETE',
  headers: { 'Content-Type': 'application/json', Authorization: authorization(mid.sk, `${HTTP}/account`, 'DELETE', body) },
  body,
});
check('a key in the middle of the chain deletes its account', del.ok);
check('…and the keys below it cannot go past the total', (await accepted(l, gone.pub, 3)) === 0);

const cr = await client(full.sk, roomy);
check('the recipient writes to a sender when the total is reached', (await accepted(cr, getPublicKey(others[2].sk))) === 1);
check('…who can then write again', (await accepted(c, full.pub, 3)) === 3);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
