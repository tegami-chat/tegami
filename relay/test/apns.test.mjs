// iPhone push (APNs) test against `wrangler dev` with .dev.vars made by `node scripts/dev-vars.mjs`
// (throwaway keys, APNS_HOST pointing at the stand-in below, DEV_PUSH=1). A small local server stands in for Apple.
// Usage: npm run dev (in another window), then  node test/apns.test.mjs
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { trust, admin } from './join.mjs';

const HTTP = process.env.HTTP ?? 'http://localhost:8787';
const RELAY = HTTP.replace(/^http/, 'ws');
const APNS_PORT = 9921;
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The relay's test .p8 (a throwaway), to check the JWT's signature with its public half.
const vars = readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8');
const pem = vars.match(/^APNS_KEY="(.+)"$/m)[1].replace(/\\n/g, '\n');
const apnsPublic = createPublicKey(pem);
const verifyKey = await crypto.subtle.importKey('spki', apnsPublic.export({ format: 'der', type: 'spki' }), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);

// ---------- the stand-in for Apple ----------
const received = []; // { token, headers, body }
const apple = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const token = req.url.replace('/3/device/', '');
    received.push({ url: req.url, token, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const gone = (timestamp) => res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify({ reason: 'Unregistered', timestamp }));
    // cc: invalid since just now; dd: invalid since an hour ago, before the device was registered again;
    // bb: invalid since an hour from now (so only the time of sending can spare it), answered slowly.
    if (token.startsWith('cc')) gone(Date.now());
    else if (token.startsWith('dd')) gone(Date.now() - 3_600_000);
    else if (token.startsWith('bb')) setTimeout(() => gone(Date.now() + 3_600_000), 2500);
    else if (token.startsWith('ff')) res.writeHead(410, { 'content-type': 'application/json' }).end('{"reason":"Unregistered"}');
    else if (token.startsWith('ee')) res.writeHead(400, { 'content-type': 'application/json' }).end('{"reason":"BadDeviceToken"}');
    else res.writeHead(200).end();
  });
}).listen(APNS_PORT);
const to = (token) => received.filter((r) => r.token === token);

// ---------- helpers ----------
const hex = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('hex');
const newToken = (prefix = 'a0') => prefix + hex(31); // 64 hex characters
async function sha256hex(text) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
}
async function call(method, body, sk) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  // A made-up address per call (honored under DEV_PUSH), so the per-address limit on /push does not count this test's many calls.
  const headers = { 'Content-Type': 'application/json', 'X-Test-Ip': [1, 2, 3, 4].map(() => 1 + Math.floor(Math.random() * 220)).join('.') };
  if (sk) {
    const ev = finalizeEvent(
      { kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', `${HTTP}/push`], ['method', method], ['payload', await sha256hex(text)]] },
      sk,
    );
    headers.Authorization = 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64');
  }
  return (await fetch(`${HTTP}/push`, { method, headers, body: text })).status;
}
const reg = (sk, apns, tag) => call('POST', { apns, tag }, sk);
function connect(sk) {
  return new Promise((resolve) => {
    const ws = new WebSocket(RELAY);
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
    const next = async (pred) => {
      for (let i = 0; i < 100; i++) {
        const hit = inbox.find(pred);
        if (hit) return hit;
        await wait(50);
      }
      throw new Error('timeout');
    };
    ws.on('open', async () => {
      const [, ch] = await next((m) => m[0] === 'AUTH');
      const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, ch), sk);
      ws.send(JSON.stringify(['AUTH', auth]));
      await next((m) => m[0] === 'OK' && m[1] === auth.id);
      resolve({
        ws,
        send: async (wrap) => {
          ws.send(JSON.stringify(['EVENT', wrap]));
          return (await next((m) => m[0] === 'OK' && m[1] === wrap.id))[2];
        },
      });
    });
  });
}
const wrapTo = (from, to, text) => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: text, tags: [['p', to]] }, from), from, to), to);
const callTo = (to) =>
  finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', to], ['expiration', String(Math.floor(Date.now() / 1000) + 60)], ['t', 'call']], content: 'sealed' }, generateSecretKey());

// ---------- tests ----------
const alice = generateSecretKey();
const bob = generateSecretKey();
const alicePub = getPublicKey(alice);
const bobPub = getPublicKey(bob);
await trust(alice);
await trust(bob);
const a = await connect(alice);
const b = await connect(bob);
await b.send(wrapTo(bob, alicePub, 'hello alice')); // so they are mutual

const T1 = newToken();
const TAG1 = hex(16);
check('registering without a signature is refused', (await call('POST', { apns: T1, tag: TAG1 })) === 401);
check('a token that is not hex is refused', (await reg(bob, 'XYZ'.repeat(25), TAG1)) === 400);
check('a short token is refused', (await reg(bob, 'ab12', TAG1)) === 400);
check('a tag of the wrong length is refused', (await reg(bob, T1, 'abcd')) === 400);
check('a tag that is not hex is refused', (await reg(bob, T1, 'z'.repeat(32))) === 400);
check('an apns: address in the Web Push field is refused', (await call('POST', { endpoint: `apns:${T1}` }, bob)) === 400);
check('bob registers an iPhone', (await reg(bob, T1, TAG1)) === 204);

await a.send(wrapTo(alice, bobPub, 'hi'));
await wait(1500);
const first = to(T1)[0];
check('bob\'s iPhone is told once, at Apple\'s path', to(T1).length === 1 && first?.url === `/3/device/${T1}`);
const h = first?.headers ?? {};
const now = Math.floor(Date.now() / 1000);
check('headers: topic, alert, priority 10', h['apns-topic'] === 'chat.tegami.app' && h['apns-push-type'] === 'alert' && h['apns-priority'] === '10');
check('headers: a message expires in 24 hours', Math.abs(Number(h['apns-expiration']) - (now + 86400)) < 30);
check('headers: collapse id is m-<tag>', h['apns-collapse-id'] === `m-${TAG1}`);
check('the payload is the fixed sentence, a sound and the tag', first?.body === JSON.stringify({ aps: { alert: { body: '新しいメッセージがあります' }, sound: 'default' }, a: TAG1 }));
check('no public key (either side) appears anywhere in what Apple sees', !(first.body + JSON.stringify(h)).includes(bobPub) && !(first.body + JSON.stringify(h)).includes(alicePub));

const m = h.authorization?.match(/^bearer ([^.]+)\.([^.]+)\.([^.]+)$/);
let jwtOk = false;
if (m) {
  const head = JSON.parse(Buffer.from(m[1], 'base64url').toString());
  const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  jwtOk =
    head.alg === 'ES256' &&
    head.kid === 'TESTKEYID1' &&
    Object.keys(head).length === 2 &&
    claims.iss === 'TESTTEAM01' &&
    now - claims.iat >= 0 && now - claims.iat < 3000 && // reused from storage for up to 50 minutes
    
    Object.keys(claims).length === 2 &&
    (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, Buffer.from(m[3], 'base64url'), Buffer.from(`${m[1]}.${m[2]}`)));
}
check('the JWT is ES256 with kid and iss/iat, signed by the .p8 key', jwtOk);

await wait(3500);
check('a ringing call notifies at once', (await a.send(callTo(bobPub))) === true);
await wait(1500);
const ring = to(T1)[1];
check('a call: its own sentence, expires in 60 seconds, collapse id c-<tag>', ring?.body.includes('着信があります') && ring.headers['apns-collapse-id'] === `c-${TAG1}` && Math.abs(Number(ring.headers['apns-expiration']) - (Math.floor(Date.now() / 1000) + 60)) < 30);
check('the JWT is reused across pushes', to(T1).length === 2 && ring.headers.authorization === first.headers.authorization);

// A relay's own copy of a message does not ring.
await wait(3500);
await b.send(wrapTo(bob, bobPub, 'my copy'));
await wait(1500);
check('bob\'s own copy does not notify him', to(T1).length === 2);

// Deleting: wrong tag keeps it; right tag removes it, with no signature; always 204; Web Push DELETE stays signed.
check('a DELETE with the wrong tag says 204', (await call('DELETE', { apns: T1, tag: hex(16) })) === 204);
check('a DELETE with an unknown token says 204 too', (await call('DELETE', { apns: newToken(), tag: TAG1 })) === 204);
await wait(3500);
await a.send(wrapTo(alice, bobPub, 'still there?'));
await wait(1500);
check('…and the device is still told (nothing was removed)', to(T1).length === 3);
check('a Web Push DELETE without a signature is still refused', (await call('DELETE', { endpoint: 'https://fcm.googleapis.com/x' })) === 401);
check('the right token and tag remove it without a signature', (await call('DELETE', { apns: T1, tag: TAG1 })) === 204);
await wait(3500);
await a.send(wrapTo(alice, bobPub, 'gone'));
await wait(1500);
check('…and the device is not told any more', to(T1).length === 3);

// One iPhone, two accounts: each is told with its own tag.
await wait(500);
const dave = generateSecretKey();
const erin = generateSecretKey();
await trust(dave);
await trust(erin);
const SHARED = newToken();
const DTAG = hex(16);
const ETAG = hex(16);
check('dave and erin register the same iPhone with their own tags', (await reg(dave, SHARED, DTAG)) === 204 && (await reg(erin, SHARED, ETAG)) === 204);
for (const sk of [dave, erin]) {
  const x = await connect(sk);
  await x.send(wrapTo(sk, alicePub, 'hello alice'));
  x.ws.close();
}
await a.send(wrapTo(alice, getPublicKey(dave), 'to dave'));
await a.send(wrapTo(alice, getPublicKey(erin), 'to erin'));
await wait(1500);
const tags = to(SHARED).map((r) => JSON.parse(r.body).a).sort();
check('each account\'s message reaches the shared iPhone with that account\'s tag', tags.length === 2 && tags.join() === [DTAG, ETAG].sort().join());
check('erin turns hers off by token and tag; dave is still told', (await call('DELETE', { apns: SHARED, tag: ETAG })) === 204);
await wait(3500);
await a.send(wrapTo(alice, getPublicKey(erin), 'to erin again'));
await a.send(wrapTo(alice, getPublicKey(dave), 'to dave again'));
await wait(1500);
check('…only the first account is told now', to(SHARED).length === 3 && JSON.parse(to(SHARED)[2].body).a === DTAG);

// Failures from Apple: 400 keeps the row (and does not log the token); 410 removes it.
await wait(500);
const gina = generateSecretKey();
await trust(gina);
const g = await connect(gina);
await g.send(wrapTo(gina, alicePub, 'hello alice'));
const BAD = newToken('ee');
const GONE = newToken('ff');
check('gina registers a bad token and a gone token', (await reg(gina, BAD, hex(16))) === 204 && (await reg(gina, GONE, hex(16))) === 204);
await wait(1100); // a device registered in the second a send starts is kept
await a.send(wrapTo(alice, getPublicKey(gina), 'one'));
await wait(1500);
check('both are tried', to(BAD).length === 1 && to(GONE).length === 1);
await wait(3500);
await a.send(wrapTo(alice, getPublicKey(gina), 'two'));
await wait(1500);
check('a 400 does not remove the device', to(BAD).length === 2);
check('a 410 removes the device', to(GONE).length === 1);

// A 410 removes a device only when Apple's time of invalidity is after its registration, and never a device
// registered again while the notification was on its way.
await wait(500);
const jane = generateSecretKey();
await trust(jane);
const j = await connect(jane);
await j.send(wrapTo(jane, alicePub, 'hello alice'));
const DEAD = newToken('cc');
const BACK = newToken('dd');
const AGAIN = newToken('bb');
const AGAINTAG = hex(16);
await reg(jane, DEAD, hex(16));
await reg(jane, BACK, hex(16));
await reg(jane, AGAIN, AGAINTAG);
await wait(1100);
await a.send(wrapTo(alice, getPublicKey(jane), 'one'));
await wait(1200);
check('the slow token is registered again while its notification is on the way', (await reg(jane, AGAIN, AGAINTAG)) === 204);
await wait(2500);
await a.send(wrapTo(alice, getPublicKey(jane), 'two'));
await wait(4000);
check('a 410 with a time after the registration removes the device', to(DEAD).length === 1);
check('a 410 with a time before the registration keeps the device', to(BACK).length === 2);
check('a device registered again during the send is kept', to(AGAIN).length === 2);
j.ws.close();

// Many devices of one account: the oldest beyond the limit are dropped (the same limit as Web Push).
await wait(500);
const hank = generateSecretKey();
await trust(hank);
const tokens = Array.from({ length: 12 }, () => newToken());
for (const t of tokens) await reg(hank, t, hex(16));
const hk = await connect(hank);
await hk.send(wrapTo(hank, alicePub, 'hello alice'));
await a.send(wrapTo(alice, getPublicKey(hank), 'many'));
await wait(1500);
check('only the newest 10 devices are kept', tokens.filter((t) => to(t).length).length === 10);

// Only a registered key that is not stopped may register an iPhone.
{
  const stopped = generateSecretKey();
  await trust(stopped);
  await admin('ban', getPublicKey(stopped));
  check('a key that never registered cannot register an iPhone', (await reg(generateSecretKey(), newToken(), hex(16))) === 403);
  check('a stopped key cannot register an iPhone', (await reg(stopped, newToken(), hex(16))) === 403);
}

// A deleted account cannot register.
{
  const ivy = generateSecretKey();
  await trust(ivy);
  const text = JSON.stringify({ delete: 'account' });
  const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', `${HTTP}/account`], ['method', 'DELETE'], ['payload', await sha256hex(text)]] }, ivy);
  const del = await fetch(`${HTTP}/account`, { method: 'DELETE', headers: { Authorization: 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64') }, body: text });
  if (del.status === 200 && (await del.text()).includes('deleted')) check('a deleted account cannot register an iPhone (403)', (await reg(ivy, newToken(), hex(16))) === 403);
  else console.log(`SKIP deleted-account check (delete said ${del.status})`);
}

a.ws.close();
b.ws.close();
g.ws.close();
hk.ws.close();
apple.close();
console.log(failures ? `${failures} failed` : 'all passed');
await wait(200);
process.exitCode = failures ? 1 : 0;
