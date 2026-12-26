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
let offline = null; // set: a DELETE runs it and then fails
let unsubscribed = 0;
// Held answers (a slow relay or iOS), and what the relay keeps: it takes a request when it answers it.
let keyGate = null;
let postGate = null;
let permissionGate = null;
const relay = new Set();
// A relay that takes the request and never answers.
let lostPost = false;
let lostDelete = false;
const never = new Promise(() => {});
// The app gives a request up after 10 seconds: half a second here.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realTimeout(fn, ms === 10_000 ? 500 : ms, ...rest);
const registration = (init) => JSON.parse(init.body).tag ?? JSON.parse(atob(init.headers.Authorization.slice(6))).pubkey;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/push/key')) {
    meanwhile();
    await keyGate;
    return { ok: true, json: async () => ({ key: 'AAAA' }) };
  }
  sent.push(init.method);
  if (init.method === 'DELETE' && offline) {
    offline();
    throw new Error('offline');
  }
  if (init.method === 'POST') {
    meanwhileAfter();
    await postGate;
    relay.add(registration(init));
    if (lostPost) await never;
  } else {
    if (lostDelete) await never;
    relay.delete(registration(init));
  }
  return { ok: true, status: 200, json: async () => ({}) };
};
const sub = { unsubscribe: async () => void unsubscribed++, endpoint: 'https://push.example/one', toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }) };
const serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: async () => sub } }), register: async () => ({ pushManager: { getSubscription: async () => sub } }), ready: Promise.resolve() };
Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker, userAgent: 'test' }, configurable: true });
globalThis.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
globalThis.window = { PushManager: true, Notification: globalThis.Notification };
globalThis.matchMedia = () => ({ matches: false });
globalThis.notifications = {
  permission: async () => {
    await permissionGate;
    return { granted: true, status: 'granted' };
  },
  token: async () => {
    meanwhile();
    return { data: 'ab'.repeat(32) };
  },
};

const S = await import('../src/lib/storage.ts');
const accounts = await import('../src/lib/accounts.ts');
const web = await import('../src/lib/push.ts');
const native = await import('../src/lib/push.native.ts');

const SECRET = new Uint8Array(32).fill(7);
const ID = 'aa000001';
function fresh() {
  store.clear();
  sent = [];
  meanwhile = () => {};
  meanwhileAfter = () => {};
  offline = null;
  unsubscribed = 0;
  keyGate = postGate = permissionGate = null;
  relay.clear();
  lostPost = lostDelete = false;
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

// Turning notifications off while offline (the relay cannot be told), with a switch of account meanwhile.
async function turnOffOfflineAndSwitch(otherHasPush) {
  const OTHER = 'bb000002';
  for (const id of [ID, OTHER]) store.set(S.keyFor(id, 'device'), '{}');
  accounts.addAccount(ID);
  accounts.addAccount(OTHER);
  accounts.switchAccount(ID);
  store.set(S.keyFor(ID, 'push'), JSON.stringify(sub.endpoint));
  if (otherHasPush) store.set(S.keyFor(OTHER, 'push'), JSON.stringify(sub.endpoint));
  offline = () => accounts.switchAccount(OTHER);
  await web.disablePush(SECRET);
  assert.deepEqual(sent, ['DELETE']);
  assert.equal(S.storageAccount(), OTHER);
}

test('web: turned off offline, then a switch to an account with notifications on: its subscription stays', async () => {
  await turnOffOfflineAndSwitch(true);
  assert.equal(unsubscribed, 0);
});

test('web: turned off offline, then a switch, and nobody else has notifications on: the subscription stops', async () => {
  await turnOffOfflineAndSwitch(false);
  assert.equal(unsubscribed, 1);
});

// Turning notifications off (or off and on again) while an earlier "on" is still on its way.
function gate() {
  let open;
  const held = new Promise((r) => (open = r));
  return { held, open };
}
/** Lets everything that is not held run to its end. */
const settle = () => new Promise((r) => setTimeout(r, 50));
async function turnedOn(P) {
  await P.enablePush(SECRET);
  assert.equal(relay.size, 1);
  sent = [];
}

for (const [kind, P] of [['web', web], ['iPhone', native]]) {
  // What the refresh on opening waits for before it tells the relay.
  const holdBefore = (g) => (kind === 'web' ? (keyGate = g.held) : (permissionGate = g.held));

  test(`${kind}: turned off before the refresh on opening tells the relay: nothing is registered or saved`, async () => {
    await turnedOn(P);
    const g = gate();
    holdBefore(g);
    const refresh = P.refreshPush(SECRET);
    await settle();
    await P.disablePush(SECRET);
    g.open();
    await refresh;
    assert.equal(relay.size, 0, 'the relay still has the device');
    assert.deepEqual(pushNames(), []);
    assert.deepEqual(sent, ['DELETE']);
  });

  test(`${kind}: turned off while the relay is being told: the removal comes after it`, async () => {
    await turnedOn(P);
    const g = gate();
    postGate = g.held;
    const refresh = P.refreshPush(SECRET);
    await settle();
    const off = P.disablePush(SECRET);
    await settle();
    g.open();
    await Promise.all([refresh, off]);
    assert.equal(relay.size, 0, 'the relay still has the device');
    assert.deepEqual(pushNames(), []);
  });

  test(`${kind}: turned off and on again while an earlier refresh is on its way: stays on`, async () => {
    await turnedOn(P);
    const g = gate();
    postGate = g.held;
    const refresh = P.refreshPush(SECRET);
    await settle();
    const off = P.disablePush(SECRET);
    const on = P.enablePush(SECRET);
    await settle();
    g.open();
    assert.equal(await on, 'on');
    await Promise.all([refresh, off]);
    assert.equal(relay.size, 1, 'the relay does not have exactly the new registration');
    assert.equal(pushNames().length, 1);
  });

  test(`${kind}: turning one account off leaves another account's registration on its way`, async () => {
    await turnedOn(P);
    const OTHER = 'bb000002';
    S.setStorageAccount(OTHER);
    store.set(S.keyFor(OTHER, 'device'), '{}');
    const g = gate();
    postGate = g.held;
    const other = P.enablePush(new Uint8Array(32).fill(9));
    await settle();
    S.setStorageAccount(ID);
    await P.disablePush(SECRET);
    g.open();
    await other;
    assert.equal(relay.size, 1);
    assert.deepEqual(pushNames(), [S.keyFor(OTHER, 'push')]);
  });
}

/** Fails when `promise` has not ended after 2 seconds (of this test's short time limits). */
function ends(promise) {
  let timer;
  const late = new Promise((_, reject) => (timer = realTimeout(() => reject(new Error('it did not end')), 2000)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

for (const [kind, P] of [['web', web], ['iPhone', native]]) {
  test(`${kind}: turned off while a registration gets no answer: ends in time and the relay forgets the device`, async () => {
    await turnedOn(P);
    lostPost = true;
    const refresh = P.refreshPush(SECRET);
    await settle();
    await ends(P.disablePush(SECRET));
    await ends(refresh);
    assert.equal(relay.size, 0, 'the relay still has the device');
    assert.deepEqual(pushNames(), []);
  });

  test(`${kind}: a first registration that gets no answer fails in time and leaves nothing on the relay`, async () => {
    lostPost = true;
    await assert.rejects(ends(P.enablePush(SECRET)), (e) => e.message !== 'it did not end');
    assert.equal(relay.size, 0, 'the relay still has the device');
    assert.deepEqual(pushNames(), []);
  });

  test(`${kind}: a refresh that gets no answer keeps the registration it already had`, async () => {
    await turnedOn(P);
    lostPost = true;
    await ends(P.refreshPush(SECRET));
    assert.equal(relay.size, 1);
    assert.equal(pushNames().length, 1);
    assert.deepEqual(sent, ['POST']);
  });
}

test('web: neither the registration nor its removal is answered: the subscription is stopped', async () => {
  lostPost = lostDelete = true;
  await assert.rejects(ends(web.enablePush(SECRET)), (e) => e.message !== 'it did not end');
  assert.equal(unsubscribed, 1);
});

test('iPhone: neither the registration nor its removal is answered: the pair is kept to be removed later', async () => {
  lostPost = lostDelete = true;
  await assert.rejects(ends(native.enablePush(SECRET)), (e) => e.message !== 'it did not end');
  assert.equal(JSON.parse(store.get('tegami.pushGone')).length, 1);
});

await chain;
console.log(failures ? `${failures} failed` : `${n} passed`);
process.exitCode = failures ? 1 : 0;
