// Turning notifications on while the account changes or leaves the device (src/lib/push.ts, push.native.ts).
// Run:  node test/push-account.test.mjs

import assert from 'node:assert/strict';
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
const stubs = {
  'expo-notifications': 'const n = () => globalThis.notifications; export const getPermissionsAsync = () => n().permission(); export const requestPermissionsAsync = () => n().permission(); export const getDevicePushTokenAsync = () => n().token();',
  'react-native': 'export const Platform = { OS: "ios" }; export const AppState = {};',
};
export async function resolve(spec, ctx, next) {
  if (stubs[spec]) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]), shortCircuit: true };
  if (spec.startsWith('.') && !/\\\\.[a-z]+$/.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  return next(spec, ctx);
}`),
);

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};

// What the relay was told, and what happens while it answers.
let sent = [];
let meanwhile = () => {};
let meanwhileAfter = () => {};
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/push/key')) {
    meanwhile();
    return { ok: true, json: async () => ({ key: 'AAAA' }) };
  }
  sent.push(init.method);
  if (init.method === 'POST') meanwhileAfter();
  return { ok: true, status: 200, json: async () => ({}) };
};
const sub = { endpoint: 'https://push.example/one', toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }) };
const serviceWorker = { register: async () => ({ pushManager: { getSubscription: async () => sub } }), ready: Promise.resolve() };
Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker, userAgent: 'test' }, configurable: true });
globalThis.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
globalThis.window = { PushManager: true, Notification: globalThis.Notification };
globalThis.matchMedia = () => ({ matches: false });
globalThis.notifications = {
  permission: async () => ({ granted: true, status: 'granted' }),
  token: async () => {
    meanwhile();
    return { data: 'ab'.repeat(32) };
  },
};

const S = await import('../src/lib/storage.ts');
const web = await import('../src/lib/push.ts');
const native = await import('../src/lib/push.native.ts');

const SECRET = new Uint8Array(32).fill(7);
const ID = 'aa000001';
function fresh() {
  store.clear();
  sent = [];
  meanwhile = () => {};
  meanwhileAfter = () => {};
  S.setStorageAccount(ID);
  store.set(S.keyFor(ID, 'device'), '{}');
}
const remove = () => store.delete(S.keyFor(ID, 'device'));
const pushNames = () => [...store.keys()].filter((k) => k.endsWith('.push'));

let n = 0;
let failures = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    try {
      fresh();
      await fn();
      console.log(`ok ${++n} ${name}`);
    } catch (e) {
      failures++;
      console.log(`not ok ${++n} ${name}\n  ${e.message.split('\n').join(' ')}`);
    }
  });
}

for (const [kind, P] of [['web', web], ['iPhone', native]]) {
  test(`${kind}: an account removed before the relay is told is not registered`, async () => {
    meanwhile = remove;
    await P.enablePush(SECRET);
    assert.deepEqual(sent, []);
    assert.deepEqual(pushNames(), []);
  });

  test(`${kind}: an account removed while the relay is told is unregistered again`, async () => {
    meanwhileAfter = remove;
    await P.enablePush(SECRET);
    assert.deepEqual(sent, ['POST', 'DELETE']);
    assert.deepEqual(pushNames(), []);
  });
}

test('web: a switch of account keeps the registration with the account it was for', async () => {
  meanwhile = () => S.setStorageAccount('bb000002');
  await web.enablePush(SECRET);
  assert.deepEqual(pushNames(), [S.keyFor(ID, 'push')]);
});

await chain;
console.log(failures ? `${failures} failed` : `${n} passed`);
process.exitCode = failures ? 1 : 0;
