// The AI settings are on the screen only once they are on the device (src/lib/ai-permissions.ts, at-rest.ts).
// Run:  node test/ai-settings-write.test.mjs

import assert from 'node:assert/strict';
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  return next(spec, ctx);
}`),
);

const store = new Map();
let full = false;
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    if (full && k.startsWith('tegami-store:')) throw new Error('QuotaExceededError');
    store.set(k, String(v));
  },
  removeItem: (k) => store.delete(k),
};

const A = await import('../src/lib/at-rest.ts');
const P = await import('../src/lib/ai-permissions.ts');
const C = await import('../src/lib/ai-custom.ts');

const SECRET = new Uint8Array(32).fill(7);
const ALL = { layer: 'all' };
const shown = () => (P.shownAiPermissions ?? P.getAiPermissions)();
const level = (p) => P.setLevel(p, ALL);
const settled = () => new Promise((r) => setTimeout(r, 50));

let n = 0;
let failures = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    try {
      full = false;
      await fn();
      console.log(`ok ${++n} ${name}`);
    } catch (e) {
      failures++;
      console.log(`not ok ${++n} ${name}\n  ${e.message.split('\n')[0]}`);
    }
  });
}

test('the screen keeps the old value until the new one is written', async () => {
  await A.openAtRest('main', SECRET);
  const before = level(shown());
  P.setAiLevel(ALL, 'read');
  assert.equal(level(P.getAiPermissions()), 'read', 'the gate uses it at once');
  assert.equal(level(shown()), before, 'the screen showed it before it was written');
  await settled();
  assert.equal(level(shown()), 'read');
  assert.ok(store.has('tegami-store:tegami.ai.permissions'));
});

test('the write starts with the press, not a timer later', async () => {
  P.setAiLevel(ALL, 'read');
  await settled();
  P.setAiLevel(ALL, 'none');
  // Nothing new is written after this: only what is already under way.
  A.closeAtRest(true);
  await settled();
  await A.openAtRest('main', SECRET);
  assert.equal(level(P.getAiPermissions()), 'none', 'the press was lost');
});

test('a write that fails is said, and the screen does not go back', async () => {
  full = true;
  P.setAiLevel(ALL, 'read');
  await settled();
  assert.equal(level(shown()), 'read');
  assert.equal(P.aiSaveFailed?.(), true, 'nothing said');
  full = false;
  P.setAiLevel(ALL, 'none');
  await settled();
  assert.equal(P.aiSaveFailed(), false, 'still said after a write that worked');
});

test('a term picked on a screen that still shows the old step does not bring it back', async () => {
  P.setAiLevel(ALL, 'send');
  await settled();
  P.setAiLevel(ALL, 'none');
  P.pickAiTerm(ALL, 'today');
  assert.equal(level(P.getAiPermissions()), 'none', 'the lowered step was widened again');
  P.setAiLevel(ALL, 'send');
  await settled();
  P.setAiLevel(ALL, 'none');
  P.pickAiLevel(ALL, 'read');
  assert.equal(P.levelTerm(P.getAiPermissions(), ALL), 'always');
  await settled();
});

test('giving every AI and chat back covers one set a moment ago', async () => {
  P.setAiLevel({ layer: 'friend', id: 'f' }, 'read');
  C.resetCustom();
  assert.equal(P.setLevel(P.getAiPermissions(), { layer: 'friend', id: 'f' }), undefined);
  await settled();
});

test('switching the account while the settings are written is not a failure', async () => {
  P.setAiLevel(ALL, 'read');
  A.closeAtRest();
  await settled();
  assert.equal(P.aiSaveFailed(), false, 'said although it was written');
  await A.openAtRest('main', SECRET);
  assert.equal(level(P.getAiPermissions()), 'read');
});

await chain;
console.log(failures ? `${failures} failed` : `${n} passed`);
process.exitCode = failures ? 1 : 0;
A.closeAtRest();
