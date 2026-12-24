// Unit test for a connection that logs in again as another key while the relay holds no list of connections
// per key yet (as after it wakes from sleep). Runs the real src/index.ts on stand-ins.
// Usage: node --experimental-transform-types test/relogin.unit.test.mjs
import { register } from 'node:module';
import * as nip42 from 'nostr-tools/nip42';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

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

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
globalThis.WebSocket.READY_STATE_OPEN = 1; // the runtime's name for it

let attachment = { challenge: 'c0ffee', ip: '192.0.2.1', subs: {} };
const ws = {
  readyState: 1,
  serializeAttachment: (a) => void (attachment = structuredClone(a)),
  deserializeAttachment: () => structuredClone(attachment),
  send() {},
  close() {},
};
const relay = Object.create(Relay.prototype);
Object.assign(relay, { ctx: { getWebSockets: () => [ws] }, devLocal: true, stats: { add() {}, async addKey() {} } });
const login = (sk) => relay.onAuth(ws, ws.deserializeAttachment(), finalizeEvent(nip42.makeAuthEvent('ws://localhost:8787', attachment.challenge), sk));

const a = generateSecretKey();
const b = generateSecretKey();
login(a);
check('logged in as the first key', attachment.pubkey === getPublicKey(a));
relay.byKey = undefined; // memory is gone, the attachment stays
login(b);
check('logged in as the second key', attachment.pubkey === getPublicKey(b));
check('the connection is no longer listed under the first key', !relay.byKey.get(getPublicKey(a))?.has(ws));
check('it is listed under the second key', relay.byKey.get(getPublicKey(b))?.has(ws) === true);
await relay.webSocketClose(ws, 1000);
check('after it closes, no key lists it', relay.byKey.size === 0);

console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
