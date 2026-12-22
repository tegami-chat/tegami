// Crash reports in the iPhone app (src/lib/crash.ts, the native side).
// Run:  node test/crash.test.mjs   (Node 24 strips the TypeScript types; no server is used)

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The app's modules that need a phone are replaced by small stand-ins.
const STUBS = {
  'react-native': 'export const Platform = { OS: "ios" };',
  './files': 'export const FILE_SERVER = "http://relay.test";',
  'expo-constants': 'export default { expoConfig: { version: "1.2.3" } };',
  'expo-updates': 'export const updateId = "abcdef12-3456-7890-abcd-ef1234567890";',
};
registerHooks({
  resolve: (spec, context, next) =>
    spec in STUBS ? { url: `data:text/javascript,${encodeURIComponent(STUBS[spec])}`, shortCircuit: true } : next(spec, context),
});

const posts = [];
let answer = () => Promise.resolve(new Response(null, { status: 204 }));
globalThis.fetch = (url, init) => {
  posts.push({ url, ...JSON.parse(init.body) });
  return answer();
};

// React Native's handler, as it is before Tegami: the previous one must always be called.
const passed = [];
let handler = (error, isFatal) => passed.push([error.message, !!isFatal]);
let installs = 0;
globalThis.ErrorUtils = {
  getGlobalHandler: () => handler,
  setGlobalHandler: (h) => {
    installs++;
    handler = h;
  },
};
let tracker = null;
globalThis.HermesInternal = { enablePromiseRejectionTracker: (o) => (tracker = o) };
globalThis.__DEV__ = false;

const { setCrashReports, report } = await import('../src/lib/crash.ts');
const tick = () => new Promise((r) => setImmediate(r));

// Off: nothing is changed and nothing is sent.
setCrashReports(false);
assert.equal(installs, 0, 'the handler was replaced while reports are off');
assert.equal(tracker, null);
report(new Error('off'));
handler(new Error('off-global'), true);
assert.deepEqual(passed.pop(), ['off-global', true]);
assert.equal(posts.length, 0);

// On: installed once.
setCrashReports(true);
setCrashReports(true);
assert.equal(installs, 1);
assert.ok(tracker?.allRejections);

// An ordinary error: sent scrubbed, and passed on at once.
const key = 'f'.repeat(64);
const nsec = `nsec1${'q'.repeat(58)}`;
const e = new Error(`bad "secret words" ${key} ${nsec}`);
e.stack = `Error: bad 'text' ${key}\n    at send (file:///var/mobile/Containers/Data/Application/1B2C3D4E-1111-2222-3333-444455556666/Library/Application Support/.expo-internal/main.jsbundle:10:20)`;
handler(e, false);
assert.equal(passed.length, 1, 'the previous handler was not called');
assert.equal(posts.length, 1);
const [p] = posts;
assert.equal(p.url, 'http://relay.test/crash');
assert.equal(p.platform, 'ios');
assert.equal(p.version, '1.2.3 abcdef12');
for (const s of ['secret words', 'text\'', key, nsec, '1B2C3D4E', '/var/']) assert.ok(!JSON.stringify(p).includes(s), `the report holds ${s}`);
assert.ok(p.stack.includes('main.jsbundle:10:20'), 'the place in the code is gone');

// The same crash goes once, and is still passed on each time.
handler(e, false);
report(e);
assert.equal(posts.length, 1);
assert.equal(passed.length, 2);

// Unhandled promises.
tracker.onUnhandled(1, new Error('rejected "body"'));
assert.equal(posts.length, 2);
assert.equal(posts[1].message, 'Error: rejected "…"');

// A fatal error: the previous handler waits for the report, then runs exactly once.
let release;
answer = () => new Promise((r) => (release = r));
passed.length = 0;
const fatal = new Error('fatal');
handler(fatal, true);
handler(fatal, true); // again while the report is still on its way
await tick();
assert.equal(passed.length, 0, 'the app would close before the report left');
release(new Response(null, { status: 204 }));
await tick();
assert.deepEqual(passed, [['fatal', true], ['fatal', true]]);
assert.equal(posts.length, 3);

// No network: the previous handler still runs, after the wait.
answer = () => new Promise(() => {});
passed.length = 0;
handler(new Error('offline'), true);
assert.equal(passed.length, 0);
await new Promise((r) => setTimeout(r, 2200));
assert.deepEqual(passed, [['offline', true]]);

// Switched off again: nothing is sent, and errors pass straight through.
setCrashReports(false);
const before = posts.length;
passed.length = 0;
handler(new Error('later'), true);
tracker.onUnhandled(2, new Error('later rejection'));
assert.equal(posts.length, before);
assert.deepEqual(passed, [['later', true]]);

console.log('crash: all passed');
