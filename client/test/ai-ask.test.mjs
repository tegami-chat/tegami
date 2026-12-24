// The window that asks before an AI goes ahead (src/lib/ai-permissions.ts, askAi) and a switch of account.
// Run:  node test/ai-ask.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
const react = 'export const useSyncExternalStore = (subscribe, get) => { subscribe(() => {}); return get(); }; export const useEffect = () => {}; export const useState = (v) => [v, () => {}];';
export async function resolve(spec, ctx, next) {
  if (spec === 'react') return { url: 'data:text/javascript,' + encodeURIComponent(react), shortCircuit: true };
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) {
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
};
process.env.EXPO_PUBLIC_TEGAMI_AI_STAGE = '3';

const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');
await A.openAtRest('main', new Uint8Array(32).fill(1));
const P = await import('../src/lib/ai-permissions.ts');

const AI = 'a'.repeat(64);
const peer = { pubkey: 'b'.repeat(64), name: 'テストB', owner: 'c'.repeat(64) };
const request = { ai: AI, model: 'Anthropic Claude', action: 'otherAi', peer };
P.setAiSwitch({ layer: 'all' }, 'otherAi', true);
P.useAiAsk(); // the window is on screen

const first = P.askAi(request, () => true);
const second = P.askAi(request, () => true);
await new Promise((r) => setTimeout(r, 10));
assert.ok(P.useAiAsk(), 'preparation: the window asks');
S.setStorageAccount('ab12cd34');
assert.equal(P.useAiAsk(), null, 'the other account still sees the window of the one before');
const late = setTimeout(() => assert.fail('the waiting requests never ended'), 2000);
assert.deepEqual(await Promise.all([first, second]), [false, false]);
clearTimeout(late);
assert.equal(P.useAiAsk(), null);
console.log('ok 1 a switch of account closes the window and refuses what was waiting');

// An answer that comes after another account was opened: nothing of it is written on the device.
S.setStorageAccount('main');
await A.openAtRest('main', new Uint8Array(32).fill(1));
const third = P.askAi(request, () => true);
await new Promise((r) => setTimeout(r, 10));
const shown = P.useAiAsk();
assert.ok(shown, 'preparation: the window asks again');
S.setStorageAccount('cd34ef56');
await A.openAtRest('cd34ef56', new Uint8Array(32).fill(2));
await A.flushAtRest();
const everything = () => JSON.stringify([...store.entries()].sort());
const before = everything();
shown.answer('day');
assert.equal(await third, false);
await new Promise((r) => setTimeout(r, 10));
await A.flushAtRest();
assert.equal(everything(), before, 'something was written for the account opened since');
console.log('ok 2 an answer that comes after a switch of account writes nothing');
