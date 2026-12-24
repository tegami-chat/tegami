// Oversized WebSocket messages: closed (1009) before login above an event's size, after login above 1 MiB.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/frames.test.mjs
import * as nip42 from 'nostr-tools/nip42';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import WebSocket from 'ws';

const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const EVENT = 128 * 1024;
const MIB = 1024 * 1024;

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY);
    const c = { ws, inbox: [], code: null };
    ws.on('message', (raw) => c.inbox.push(JSON.parse(raw.toString())));
    ws.on('close', (code) => (c.code = code));
    ws.on('error', reject);
    ws.on('open', () => resolve(c));
  });
}
async function until(pred) {
  for (let i = 0; i < 100 && !pred(); i++) await wait(50);
  return pred();
}
async function login(c) {
  await until(() => c.inbox.some((m) => m[0] === 'AUTH'));
  const ev = finalizeEvent(nip42.makeAuthEvent(RELAY, c.inbox.find((m) => m[0] === 'AUTH')[1]), generateSecretKey());
  c.ws.send(JSON.stringify(['AUTH', ev]));
  return until(() => c.inbox.some((m) => m[0] === 'OK' && m[1] === ev.id));
}
const notices = (c, text) => c.inbox.filter((m) => m[0] === 'NOTICE' && m[1] === text).length;
const closedTooLarge = async (c) => (await until(() => c.code !== null)) && c.code === 1009;

for (const [kind, make] of [['text', (n) => 'x'.repeat(n)], ['binary', (n) => Buffer.alloc(n, 'x')]]) {
  const small = await connect();
  small.ws.send(make(EVENT));
  check(`${kind}, before login: a message of an event's size is read`, (await until(() => notices(small, 'error: invalid json') === 1)) && small.code === null);
  small.ws.send(make(EVENT + 1));
  check(`${kind}, before login: one byte more closes with 1009`, await closedTooLarge(small));

  const c = await connect();
  check(`${kind}: logged in`, await login(c));
  for (let i = 1; i <= 3; i++) {
    c.ws.send(make(EVENT + 1));
    check(`${kind}, after login: a little too large gets a notice (${i})`, (await until(() => notices(c, 'error: message too large') === i)) && c.code === null);
  }
  c.ws.send(make(MIB));
  check(`${kind}, after login: 1 MiB still gets a notice`, (await until(() => notices(c, 'error: message too large') === 4)) && c.code === null);
  c.ws.send(make(MIB + 1));
  check(`${kind}, after login: above 1 MiB closes with 1009`, await closedTooLarge(c));

  const big = await connect();
  await login(big);
  for (let i = 0; i < 3 && big.ws.readyState === WebSocket.OPEN; i++) {
    big.ws.send(make(5 * MIB));
    await wait(700);
  }
  check(`${kind}: 5 MB is refused (close ${big.code}, notices ${notices(big, 'error: message too large')})`, await closedTooLarge(big));
}

// An envelope too large to take is answered by its id.
const c = await connect();
await login(c);
const signed = (length) => finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [['p', 'a'.repeat(64)]], content: 'x'.repeat(length) }, generateSecretKey());
const refusal = (id) => c.inbox.find((m) => m[0] === 'OK' && m[1] === id);
for (const [kind, encode] of [['text', (s) => s], ['binary', (s) => Buffer.from(s)]]) {
  const ev = signed(EVENT);
  c.ws.send(encode(JSON.stringify(['EVENT', ev])));
  check(`${kind}: an envelope that is too large gets OK false with its id`, (await until(() => refusal(ev.id))) && refusal(ev.id)[2] === false && refusal(ev.id)[3].startsWith('invalid:'));
}
const seen = notices(c, 'error: message too large');
const last = signed(EVENT);
const { id, ...rest } = last;
c.ws.send(JSON.stringify(['EVENT', { ...rest, id }]));
check('…also with the id after the content', (await until(() => refusal(id))) && refusal(id)[2] === false);
c.ws.send(JSON.stringify(['EVENT', { content: `{"id":"${'b'.repeat(64)}"}`.padEnd(EVENT, 'x') }]));
c.ws.send(JSON.stringify(['REQ', 'r', { ids: ['c'.repeat(64)], search: 'x'.repeat(EVENT), id: 'd'.repeat(64) }]));
check('without an id of its own, or not an envelope: a notice as before', (await until(() => notices(c, 'error: message too large') === seen + 2)) && !refusal('b'.repeat(64)) && !refusal('d'.repeat(64)) && c.code === null);
c.ws.close();

console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
