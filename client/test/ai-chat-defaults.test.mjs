// Unit tests for the one-time move to "a chat follows the account" (src/lib/ai-chat-defaults.ts).
// Run:  node test/ai-chat-defaults.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';

// The app imports its own files without an extension ("./storage"); add ".ts" for Node.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  // A second copy of the app's modules (a second browser tab): everything it imports is a copy too.
  const r = await next(spec, ctx);
  if (ctx.parentURL && ctx.parentURL.includes('?tabB') && r.url.startsWith('file:') && !r.url.includes('node_modules')) return { ...r, url: r.url.split('?')[0] + '?tabB' };
  return r;
}`),
);

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const A = await import('../src/lib/at-rest.ts');
await A.openAtRest('main', new Uint8Array(32).fill(1));
const P = await import('../src/lib/ai-permissions.ts');
const O = await import('../src/lib/ai-optout.ts');
const M = await import('../src/lib/ai-chat-defaults.ts');

const X = 'a'.repeat(64);
const Y = 'b'.repeat(64);
const Z = 'c'.repeat(64);
const W = 'd'.repeat(64);

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('the move keeps what each chat had: no step of its own becomes 「使わない」, the account answer is written into chats, own answers stay', () => {
  P.setAiLevel({ layer: 'all' }, 'draft');
  P.setAiLevel({ layer: 'friend', id: Y }, 'read');
  O.setChatReadChoice(Z, 'allow');
  assert.equal(P.effectiveLevel(P.getAiPermissions(), { layer: 'friend', id: X }), 'draft', 'before the move a chat that picked nothing would follow');
  assert.equal(M.migrateChatDefaults([X, Y, Z], true), true);
  const p = P.getAiPermissions();
  assert.equal(P.effectiveLevel(p, { layer: 'friend', id: X }), 'none');
  assert.equal(P.effectiveLevel(p, { layer: 'friend', id: Y }), 'read');
  assert.equal(P.effectiveLevel(p, { layer: 'friend', id: Z }), 'none');
  assert.equal(O.chatReadChoice(X), 'deny');
  assert.equal(O.chatReadChoice(Y), 'deny');
  assert.equal(O.chatReadChoice(Z), 'allow', 'an answer the chat made itself is not changed');
  // A chat made later follows the account, for the step and for the first value.
  assert.equal(P.effectiveLevel(p, { layer: 'friend', id: W }), 'draft');
  assert.equal(O.chatReadChoice(W), 'follow');
});

test('it runs once: later chats and later changes are left alone', () => {
  assert.equal(M.migrateChatDefaults([W], true), false);
  assert.equal(O.chatReadChoice(W), 'follow');
});

test('an account brought from a device that made the move is left alone; one from an older version is moved here', () => {
  M.adoptChatDefaults(true);
  assert.equal(M.chatDefaultsDone(), true);
  assert.equal(M.migrateChatDefaults([W], true), false);
  assert.equal(O.chatReadChoice(W), 'follow');
  const V = 'e'.repeat(64);
  M.adoptChatDefaults(false);
  assert.equal(M.migrateChatDefaults([V], true), true);
  assert.equal(O.chatReadChoice(V), 'deny');
});

test('changing the account answer first writes it into the chats that follow it, so nothing refused opens up', () => {
  assert.equal(M.freezeBeforeAccountChange([X, W], true), true);
  assert.equal(O.chatReadChoice(W), 'deny');
  assert.equal(M.freezeBeforeAccountChange([X, W], true), false);
  O.setChatReadChoice(W, 'follow');
  const seen = [];
  const off = O.onChatReadChanged(() => seen.push(1));
  O.setChatReadChoice(W, 'deny');
  off();
  O.setChatReadChoice(W, 'allow');
  assert.equal(seen.length, 1);
  assert.deepEqual(O.chatReadTable()[W], false);
});

console.log(`${n} passed`);
