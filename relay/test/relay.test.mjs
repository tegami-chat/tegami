// End-to-end test against a running relay (default: wrangler dev on ws://localhost:8787).
// Usage: npm test    or    RELAY=wss://relay.tegami.chat npm test
import { randomBytes } from 'node:crypto';
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { trust } from './join.mjs';


const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

function connect() {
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
    ws.on('open', () => resolve({ ws, next, send: (m) => ws.send(JSON.stringify(m)) }));
  });
}

async function login(c, sk) {
  const [, challenge] = await c.next((m) => m[0] === 'AUTH');
  const ev = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
  c.send(['AUTH', ev]);
  const ok = await c.next((m) => m[0] === 'OK' && m[1] === ev.id);
  return ok[2];
}

const alice = generateSecretKey();
const bob = generateSecretKey();
const eve = generateSecretKey();
const bobPub = getPublicKey(bob);
for (const k of [alice, bob, eve]) await trust(k);

const a = await connect();
const b = await connect();
const e = await connect();

// Before login, reading and writing are refused.
e.send(['REQ', 'x', { kinds: [1059], '#p': [getPublicKey(eve)] }]);
check('REQ before login is refused', (await e.next((m) => m[0] === 'CLOSED' && m[1] === 'x'))[2].startsWith('auth-required'));

check('alice logs in', await login(a, alice));
check('bob logs in', await login(b, bob));
check('eve logs in', await login(e, eve));

// Bob subscribes to his own envelopes.
b.send(['REQ', 'mine', { kinds: [1059], '#p': [bobPub] }]);
await b.next((m) => m[0] === 'EOSE' && m[1] === 'mine');

// Eve tries to read Bob's envelopes and to read everything.
e.send(['REQ', 'spy', { kinds: [1059], '#p': [bobPub] }]);
check("eve cannot read bob's envelopes", (await e.next((m) => m[0] === 'CLOSED' && m[1] === 'spy'))[2].startsWith('restricted'));
e.send(['REQ', 'all', {}]);
check('eve cannot read everything', (await e.next((m) => m[0] === 'CLOSED' && m[1] === 'all'))[2].startsWith('restricted'));

// Alice sends Bob a gift-wrapped message.
const rumor = nip59.createRumor({ kind: 14, content: 'hello bob', tags: [['p', bobPub]] }, alice);
const wrap = nip59.createWrap(nip59.createSeal(rumor, alice, bobPub), bobPub);
a.send(['EVENT', wrap]);
check('relay accepts the wrap', (await a.next((m) => m[0] === 'OK' && m[1] === wrap.id))[2] === true);
const live = await b.next((m) => m[0] === 'EVENT' && m[1] === 'mine' && m[2].id === wrap.id);
check('bob receives it live', !!live);
check('bob can open it', nip59.unwrapEvent(live[2], bob).content === 'hello bob');

// Plain notes are refused.
const note = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'public post' }, alice);
a.send(['EVENT', note]);
check('kind 1 is refused', (await a.next((m) => m[0] === 'OK' && m[1] === note.id))[2] === false);

// A reconnecting Bob gets the stored envelope.
const b2 = await connect();
await login(b2, bob);
b2.send(['REQ', 'again', { kinds: [1059], '#p': [bobPub] }]);
const stored = await b2.next((m) => m[0] === 'EVENT' && m[1] === 'again' && m[2].id === wrap.id);
check('stored envelope is delivered later', !!stored);

// Envelopes with an expiration tag (NIP-40): refused when already expired, not handed
// out after they expire. Moving an account to another device uses a 10-minute envelope.
const timed = (exp) =>
  finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', bobPub], ['expiration', String(exp)]], content: 'sealed' }, generateSecretKey());
const late = timed(Math.floor(Date.now() / 1000) - 1);
a.send(['EVENT', late]);
const lateOk = await a.next((m) => m[0] === 'OK' && m[1] === late.id);
check('an already expired envelope is refused', lateOk[2] === false && String(lateOk[3]).includes('expired'));
const soon = timed(Math.floor(Date.now() / 1000) + 3);
a.send(['EVENT', soon]);
check('an envelope that expires later is accepted', (await a.next((m) => m[0] === 'OK' && m[1] === soon.id))[2] === true);
const b3 = await connect();
await login(b3, bob);
b3.send(['REQ', 'before', { kinds: [1059], '#p': [bobPub] }]);
check('it is handed out before it expires', !!(await b3.next((m) => m[0] === 'EVENT' && m[1] === 'before' && m[2].id === soon.id)));
await new Promise((r) => setTimeout(r, 4000));
b3.send(['REQ', 'after', { kinds: [1059], '#p': [bobPub] }]);
await b3.next((m) => m[0] === 'EOSE' && m[1] === 'after');
await new Promise((r) => setTimeout(r, 300));
const stale = await b3.next((m) => m[0] === 'EVENT' && m[1] === 'after' && m[2].id === soon.id, 500).catch(() => null);
check('it is not handed out after it expires', !stale);
b3.ws.close();

// One key sending far too fast is slowed down, after a normal burst goes through.
const flooder = generateSecretKey();
await trust(flooder);
const f = await connect();
await login(f, flooder);
const targetKey = generateSecretKey();
await trust(targetKey); // a recipient has to be registered to get envelopes
const target = getPublicKey(targetKey);
const wraps = Array.from({ length: 200 }, (_, i) =>
  nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: `spam ${i}`, tags: [['p', target]] }, flooder), flooder, target), target),
);
for (const w of wraps) f.send(['EVENT', w]);
const answers = await Promise.all(wraps.map((w) => f.next((m) => m[0] === 'OK' && m[1] === w.id, 10000)));
const accepted = answers.filter((m) => m[2] === true).length;
const limited = answers.filter((m) => m[2] === false && String(m[3]).startsWith('rate-limited')).length;
check(`a burst is accepted (${accepted} of 200)`, accepted >= 110);
check(`a flood is slowed down (${limited} of 200 refused)`, limited >= 50 && accepted + limited === 200);

// ---------- a login names this relay ----------
const anyIp = () => `10.${[...randomBytes(3)].join('.')}`;
function open(headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY, { headers: { 'X-Test-Ip': anyIp(), ...headers } });
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
    ws.on('error', reject);
    // Null when nothing came, so a missing answer fails its check and not the whole run.
    const next = async (pred, ms = 1500) => {
      for (let t = 0; t < ms; t += 20) {
        const hit = inbox.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    };
    ws.on('open', () => resolve({ ws, inbox, next, send: (m) => ws.send(JSON.stringify(m)) }));
  });
}
const loginAs = async (sk, relayTag, headers) => {
  const c = await open(headers);
  const [, challenge] = await c.next((m) => m[0] === 'AUTH');
  const ev = finalizeEvent(nip42.makeAuthEvent(relayTag, challenge), sk);
  c.send(['AUTH', ev]);
  const ok = await c.next((m) => m[0] === 'OK' && m[1] === ev.id);
  return { ...c, ok };
};
{
  const k = generateSecretKey();
  const tried = async (url) => {
    const c = await loginAs(k, url);
    c.ws.close();
    return c.ok;
  };
  for (const url of ['wss://relay.example.com', 'wss://relay.tegami.chat.example.com', 'https://relay.tegami.chat', 'not a url', 'wss://8.8.8.8']) {
    const ok = await tried(url);
    check(`a login for ${url} is refused`, ok?.[2] === false && String(ok[3]).startsWith('auth-required'));
  }
  for (const url of ['wss://relay.tegami.chat', 'wss://relay.tegami.chat/', 'ws://192.168.1.20:8787', 'ws://10.0.2.2:8787', 'ws://[::1]:8787']) {
    check(`a login for ${url} is accepted`, (await tried(url))?.[2] === true);
  }
}

// ---------- malformed input is answered, and the connection goes on ----------
{
  const k = generateSecretKey();
  await trust(k);
  const me = getPublicKey(k);
  const c = await loginAs(k, RELAY);
  const good = () => finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', me]], content: 'x' }, generateSecretKey());
  const answered = async (ev) => {
    c.inbox.length = 0;
    c.send(['EVENT', ev]);
    return c.next((m) => m[0] === 'OK');
  };
  for (const [what, ev] of [
    ['tags that are not an array', { ...good(), tags: 5 }],
    ['a tag that is not an array', { ...good(), tags: [null] }],
    ['a tag value that is not a string', { ...good(), tags: [['p', 5]] }],
    ['no content', { ...good(), content: undefined }],
    ['an id that is not a string', { ...good(), id: 5 }],
    ['nothing at all', null],
  ]) {
    const ok = await answered(ev);
    check(`an event with ${what} is answered`, ok?.[2] === false && typeof ok[1] === 'string' && String(ok[3]).startsWith('invalid: malformed'));
  }
  const noRecipient = await answered(finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p']], content: 'x' }, generateSecretKey()));
  check('a p tag without a key is answered', noRecipient?.[2] === false);
  check('...and the connection still takes an event', (await answered(good()))?.[2] === true);
  const fresh = await open();
  await fresh.next((m) => m[0] === 'AUTH');
  fresh.send(['AUTH', { id: 'abc', kind: 22242, tags: 7 }]);
  const badAuth = await fresh.next((m) => m[0] === 'OK');
  check('a malformed login is answered', badAuth?.[1] === 'abc' && badAuth[2] === false && String(badAuth[3]).startsWith('auth-required'));
  for (const [what, filter] of [
    ['ids that is not an array', { ids: 5 }],
    ['ids holding a number', { ids: [5] }],
    ['#p that is not an array', { '#p': me }],
    ['since that is an object', { since: { toString: 1 } }],
  ]) {
    c.inbox.length = 0;
    c.send(['REQ', 'bad', { kinds: [1059], '#p': [me], ...filter }]);
    const end = await c.next((m) => m[0] === 'CLOSED' || m[0] === 'EOSE');
    check(`a filter with ${what} is refused`, end?.[0] === 'CLOSED' && end[2] === 'error: invalid filter');
  }
  c.send(['REQ', 'fine', { kinds: [1059], '#p': [me] }]);
  check('...and the connection still reads', !!(await c.next((m) => m[0] === 'EOSE' && m[1] === 'fine')));
  c.ws.close();

  const header = (ev) => 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64');
  const http = (path, init) => fetch(RELAY.replace(/^ws/, 'http') + path, { ...init, headers: { 'X-Test-Ip': anyIp(), ...init.headers } }).then((r) => r.status);
  const file = Buffer.from('x');
  check('a signature header with bad tags: 401', (await http('/register', { method: 'POST', body: '{}', headers: { Authorization: header({ kind: 27235, tags: 5 }) } })) === 401);
  check('a stamp authorization with bad tags: 401', (await http('/stamp', { method: 'PUT', body: file, headers: { Authorization: header({ kind: 24242, tags: 5 }) } })) === 401);
  check('an upload authorization with bad tags: 401', (await http('/upload', { method: 'PUT', body: file, headers: { Authorization: header({ kind: 24242, tags: 5 }) } })) === 401);
  for (const body of ['null', '5', '[]', '"x"']) check(`a crash report that is ${body}: 400`, (await http('/crash', { method: 'POST', body, headers: {} })) === 400);
}

// ---------- one connection's bad filter does not stop delivery to the others ----------
{
  const k = generateSecretKey();
  await trust(k);
  const me = getPublicKey(k);
  const [one, bad, two] = [await loginAs(k, RELAY), await loginAs(k, RELAY), await loginAs(k, RELAY)];
  for (const c of [one, two]) {
    c.send(['REQ', 'mine', { kinds: [1059], '#p': [me] }]);
    await c.next((m) => m[0] === 'EOSE');
  }
  bad.send(['REQ', 's', { kinds: [1059], '#p': [me], ids: 5 }]);
  await new Promise((r) => setTimeout(r, 300));
  const ev = finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', me]], content: 'x' }, generateSecretKey());
  two.send(['EVENT', ev]);
  const got = async (c) => !!(await c.next((m) => m[0] === 'EVENT' && m[2]?.id === ev.id));
  check('both other devices are told', (await got(one)) && (await got(two)));
  for (const c of [one, bad, two]) c.ws.close();
}

// ---------- the row budget is paid for what was looked at ----------
{
  const k = generateSecretKey();
  await trust(k);
  const me = getPublicKey(k);
  const w = await loginAs(k, RELAY);
  for (let i = 0; i < 60; i++) w.send(['EVENT', finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', me]], content: `m${i}` }, generateSecretKey())]);
  await w.next((m) => w.inbox.filter((x) => x[0] === 'OK' && x[2] === true).length >= 61, 10000);
  const f = { kinds: [1059], '#p': [me] };
  const ask = async (c, id, ...filters) => {
    c.send(['REQ', id, ...filters]);
    return (await c.next((m) => (m[0] === 'EOSE' || m[0] === 'CLOSED') && m[1] === id))?.[0];
  };
  const none = await loginAs(k, RELAY, { 'X-Test-Opts': JSON.stringify({ budget: 200 }) });
  const miss = Array.from({ length: 10 }, () => ({ ...f, ids: ['0'.repeat(64)] }));
  const first = await ask(none, 'a', ...miss);
  const second = await ask(none, 'b', f);
  check(`rows passed over by ids are paid for (${first}, then ${second})`, first === 'EOSE' && second === 'CLOSED');
  // An answer cut by the byte cap pays only for what it got to.
  const k2 = generateSecretKey();
  await trust(k2);
  const me2 = getPublicKey(k2);
  const w2 = await loginAs(k2, RELAY);
  for (let i = 0; i < 40; i++) w2.send(['EVENT', finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', me2]], content: `m${i}` }, generateSecretKey())]);
  await w2.next((m) => w2.inbox.filter((x) => x[0] === 'OK' && x[2] === true).length >= 41, 10000);
  const cut = await loginAs(k2, RELAY, { 'X-Test-Opts': JSON.stringify({ budget: 10, bytes: 1 }) });
  const f2 = { kinds: [1059], '#p': [me2] };
  const a = await ask(cut, 'a', f2);
  const b = await ask(cut, 'b', f2);
  check(`rows left unread by a cap are not paid for (${a}, then ${b})`, a === 'EOSE' && b === 'EOSE');
  for (const c of [w, none, w2, cut]) c.ws.close();
}

for (const c of [a, b, e, b2, f]) c.ws.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
