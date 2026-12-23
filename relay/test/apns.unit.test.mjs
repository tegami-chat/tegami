// Unit tests for the APNs token's life (src/apns.ts) with a clock that can be moved.
// Usage: node --experimental-transform-types test/apns.unit.test.mjs
import { Apns } from '../src/apns.ts';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;
const env = { APNS_KEY: pem, APNS_KEY_ID: 'KEY0000001', APNS_TEAM_ID: 'TEAM000001', APNS_HOST: 'http://evil.example' };
const kept = new Map();
const storage = { get: async (k) => kept.get(k), put: async (k, v) => void kept.set(k, v) };
let clock = 1_800_000_000_000;
Date.now = () => clock;
const sent = [];
let answer = () => new Response(null, { status: 200 });
globalThis.fetch = async (url, init) => {
  sent.push({ url, jwt: init.headers.authorization });
  return answer();
};
const send = async (a) => {
  await a.send('ab'.repeat(32), 'cd'.repeat(16), 'message');
  return sent.at(-1).jwt;
};

check('no key, no sender', Apns.from({}, storage, false) === null);
const a = Apns.from(env, storage, false);
const first = await send(a);
check('outside tests APNS_HOST is ignored', sent[0].url.startsWith('https://api.push.apple.com/3/device/'));
clock += 49 * 60_000;
check('the same JWT after 49 minutes', (await send(a)) === first);
check('a relay that slept reads the stored JWT', (await send(Apns.from(env, storage, false))) === first);
clock += 2 * 60_000;
const second = await send(a);
check('a new JWT after 51 minutes', second !== first);
clock += 51 * 60_000;
const [x, y] = await Promise.all([send(a), send(a)]);
check('two sends at once make one new JWT', x === y && x !== second);
check('another key id makes a new JWT', (await send(Apns.from({ ...env, APNS_KEY_ID: 'KEY0000002' }, storage, false))) !== x);

const expired = () => Response.json({ reason: 'ExpiredProviderToken' }, { status: 403 });
answer = expired;
let n = sent.length;
const b = Apns.from({ ...env, APNS_KEY_ID: 'KEY0000002' }, storage, false);
await send(b);
check('refused as expired within 20 minutes: not made again', sent.length === n + 1);
clock += 21 * 60_000;
n = sent.length;
await send(b);
check('refused as expired after 20 minutes: made again, sent once more', sent.length === n + 2 && sent[n].jwt !== sent[n + 1].jwt);

// The signing key replaced under the same key id: the stored JWT was made with the old one.
answer = () => new Response(null, { status: 200 });
const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const otherPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', other.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;
kept.clear();
const old = await send(Apns.from(env, storage, false));
const replaced = await send(Apns.from({ ...env, APNS_KEY: otherPem }, storage, false));
check('a replaced key under the same key id makes a new JWT', replaced !== old);
check('...which is then reused', (await send(Apns.from({ ...env, APNS_KEY: otherPem }, storage, false))) === replaced);
const stored = kept.get('apns_jwt');
kept.set('apns_jwt', { jwt: stored.jwt, iat: stored.iat, kid: stored.kid, team: stored.team });
check('a JWT stored without a key fingerprint is used until its normal end', (await send(Apns.from(env, storage, false))) === replaced);

answer = () => Response.json({ reason: 'InvalidProviderToken' }, { status: 403 });
kept.clear();
const c = Apns.from(env, storage, false);
n = sent.length;
await send(c);
check('refused as invalid within 20 minutes: not made again', sent.length === n + 1);
clock += 21 * 60_000;
n = sent.length;
await send(c);
check('refused as invalid after 20 minutes: made again, sent once more', sent.length === n + 2 && sent[n].jwt !== sent[n + 1].jwt);

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
