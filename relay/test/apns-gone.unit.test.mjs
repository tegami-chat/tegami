// Unit test for which registrations an Apple 410 removes. Runs the real push() of src/index.ts and src/apns.ts
// on Node's SQLite, with a small local server standing in for Apple.
// Usage: node --experimental-transform-types test/apns-gone.unit.test.mjs   (APNS_PORT for another port)
import { createServer } from 'node:http';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true };
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) return next(spec + '.ts', ctx);
  return next(spec, ctx);
}`),
);
const { Relay } = await import('../src/index.ts');
const { Apns } = await import('../src/apns.ts');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const PORT = Number(process.env.APNS_PORT ?? 9921);
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;

const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE push_devices (endpoint TEXT, pubkey TEXT, created_at INTEGER, keys TEXT, PRIMARY KEY (endpoint, pubkey))');
const sql = {
  exec: (query, ...args) => {
    const rows = /^\s*SELECT/i.test(query) ? db.prepare(query).all(...args) : (db.prepare(query).run(...args), []);
    return { toArray: () => rows };
  },
};

// What Apple answers for the token it is asked about.
const answers = new Map(); // token -> () => [status, body]
const apple = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const [status, body] = answers.get(req.url.replace('/3/device/', ''))();
    res.writeHead(status, { 'content-type': 'application/json' }).end(body ? JSON.stringify(body) : '');
  });
});
await new Promise((ok) => apple.listen(PORT, '127.0.0.1', ok));

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;
const kept = new Map();
const apns = Apns.from(
  { APNS_KEY: pem, APNS_KEY_ID: 'KEY0000001', APNS_TEAM_ID: 'TEAM000001', APNS_HOST: `http://127.0.0.1:${PORT}` },
  { get: async (k) => kept.get(k), put: async (k, v) => void kept.set(k, v) },
  true,
);
const relay = Object.create(Relay.prototype);
Object.assign(relay, { sql, apns, vapid: null, lastPush: new Map(), pendingMessages: new Map() });

const PUB = 'ab'.repeat(32);
let next = 0;
/** A registration made `age` seconds ago, and Apple's answer for it. */
function device(age, answer) {
  const token = (++next).toString(16).padStart(64, '0');
  db.prepare('INSERT INTO push_devices VALUES (?, ?, ?, ?)').run(`apns:${token}`, PUB, now() - age, JSON.stringify({ tag: 'cd'.repeat(16) }));
  answers.set(token, () => answer(token));
  return token;
}
const has = (token) => db.prepare('SELECT 1 FROM push_devices WHERE endpoint = ?').all(`apns:${token}`).length === 1;
const gone = (ago) => () => [410, { reason: 'Unregistered', ...(ago === undefined ? {} : { timestamp: Date.now() - ago * 1000 }) }];

const oldEarlier = device(2 * DAY, gone(3 * DAY));
const dayEarlier = device(DAY + 100, gone(2 * DAY));
const almostDay = device(DAY - 100, gone(2 * DAY));
const freshEarlier = device(10, gone(3600));
const later = device(100, gone(0));
const noTime = device(100, gone(undefined));
const again = device(2 * DAY, (token) => {
  db.prepare('UPDATE push_devices SET created_at = ? WHERE endpoint = ?').run(now() + 1, `apns:${token}`);
  return gone(3 * DAY)();
});
const fine = device(2 * DAY, () => [200]);
await relay.push(PUB, 'message');

check('registered two days ago, invalid since before that: removed', !has(oldEarlier));
check('just over a day old: removed', !has(dayEarlier));
check('just under a day old, invalid since before it: kept', has(almostDay));
check('registered just now, invalid since before it: kept', has(freshEarlier));
check('invalid since after the registration: removed', !has(later));
check('a 410 without a time: removed', !has(noTime));
check('registered again while the notification was on its way: kept', has(again));
check('a device Apple accepts is kept', has(fine));

apple.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
