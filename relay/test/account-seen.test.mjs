// DELETE /account with `seen`: nothing is deleted when envelopes arrived that the app has not fetched.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/account-seen.test.mjs
import { createHash } from 'node:crypto';
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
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

// Each request from its own address, so the limit on deletions does not get in the way.
let address = 0;
async function deleteAccount(sk, extra = {}) {
  const text = JSON.stringify({ delete: 'account', ...extra });
  const ev = finalizeEvent(
    { kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', `${HTTP}/account`], ['method', 'DELETE'], ['payload', sha(text)]] },
    sk,
  );
  const r = await fetch(`${HTTP}/account`, { method: 'DELETE', body: text, headers: { 'X-Test-Ip': `10.0.0.${++address}`, 'Content-Type': 'application/json', Authorization: 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64') } });
  return { status: r.status, json: await r.json() };
}

function connect(sk) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY);
    const inbox = [];
    let waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      inbox.push(msg);
      waiters = waiters.filter((w) => !w(msg));
    });
    ws.on('error', reject);
    const next = (pred, ms = 3000) =>
      new Promise((res, rej) => {
        const hit = inbox.find(pred);
        if (hit) return res(hit);
        const t = setTimeout(() => rej(new Error('timeout')), ms);
        waiters.push((m) => (pred(m) ? (clearTimeout(t), res(m), true) : false));
      });
    const c = { ws, next, inbox, send: (m) => ws.send(JSON.stringify(m)) };
    ws.on('open', async () => {
      const [, challenge] = await next((m) => m[0] === 'AUTH');
      const ev = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
      c.send(['AUTH', ev]);
      await next((m) => m[0] === 'OK' && m[1] === ev.id);
      resolve(c);
    });
  });
}
async function write(c, from, to, tags = []) {
  const rumor = nip59.createRumor({ kind: 14, content: `hi ${Math.random()}`, tags: [['p', to]] }, from);
  const seal = nip59.createSeal(rumor, from, to);
  const wrapKey = generateSecretKey();
  const { nip44 } = await import('nostr-tools');
  const ev = finalizeEvent(
    { kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', to], ...tags], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(wrapKey, to)) },
    wrapKey,
  );
  c.send(['EVENT', ev]);
  const ok = await c.next((m) => m[0] === 'OK' && m[1] === ev.id);
  if (!ok[2]) throw new Error(ok[3]);
  return ev.id;
}
async function ids(c, pub) {
  const id = `q${Math.random()}`;
  c.send(['REQ', id, { kinds: [1059], '#p': [pub] }]);
  await c.next((m) => m[0] === 'EOSE' && m[1] === id);
  return c.inbox.filter((m) => m[0] === 'EVENT' && m[1] === id).map((m) => m[2].id);
}
const member = async () => {
  const sk = generateSecretKey();
  await trust(sk);
  return sk;
};

const friend = await member();
const f = await connect(friend);

const me = await member();
const mine = getPublicKey(me);
const m = await connect(me);
await write(f, friend, mine);
await write(f, friend, mine);
const fetched = await ids(m, mine);
check('two envelopes are fetched', fetched.length === 2);
await write(f, friend, mine); // arrives after the app fetched
const stale = await deleteAccount(me, { seen: seenOf(fetched) });
check(`an old "seen" is refused (${stale.status} ${stale.json.error})`, stale.status === 409 && stale.json.error === 'new-messages');
check('and nothing is deleted', (await ids(m, mine)).length === 3 && (await register(me)).json?.member === true && m.ws.readyState === WebSocket.OPEN);
for (const bad of ['', 'abc', seenOf(fetched).toUpperCase(), 5, null]) {
  check(`a malformed "seen" is refused: ${JSON.stringify(bad)}`, (await deleteAccount(me, { seen: bad })).status === 400);
}
const good = await deleteAccount(me, { seen: seenOf(await ids(m, mine)) });
check(`a current "seen" deletes (${good.status})`, good.status === 200 && good.json.envelopes >= 3);
const again = await deleteAccount(me, { seen: seenOf(fetched) });
check('asking again with an old "seen" succeeds', again.status === 200 && again.json.already === true);

const empty = await member();
check('with nothing waiting, "seen" is the hash of nothing', (await deleteAccount(empty, { seen: sha('') })).status === 200);

const old = await member();
await write(f, friend, getPublicKey(old));
check('without "seen" it deletes as before', (await deleteAccount(old)).status === 200);

// An envelope past its expiration is not handed out, so it is not part of "seen".
const later = await member();
const l = await connect(later);
await write(f, friend, getPublicKey(later), [['expiration', String(Math.floor(Date.now() / 1000) + 2)]]);
await write(f, friend, getPublicKey(later));
await new Promise((r) => setTimeout(r, 3100));
const left = await ids(l, getPublicKey(later));
check('an expired envelope does not count', left.length === 1 && (await deleteAccount(later, { seen: seenOf(left) })).status === 200);

f.ws.close();
m.ws.close();
l.ws.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
