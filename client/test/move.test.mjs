// Unit tests for the move notice (src/lib/move.ts).
// Run:  node test/move.test.mjs   (Node 24 strips the TypeScript types)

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

const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');
const M = await import('../src/lib/move.ts');

const oldSk = generateSecretKey();
const newSk = generateSecretKey();
const otherSk = generateSecretKey();
const at = Math.floor(Date.now() / 1000);

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('a notice signed by both keys says who moved to whom', () => {
  const r = M.readMove(M.signMove(oldSk, newSk, at));
  assert.deepEqual(r, { old: getPublicKey(oldSk), new: getPublicKey(newSk), at });
});

test('a notice with only one honest signature is refused: a thief with the old key cannot name a new key of their own', () => {
  const good = JSON.parse(M.signMove(oldSk, newSk, at));
  // The new half signed by some other key.
  const forged = JSON.parse(M.signMove(oldSk, otherSk, at));
  assert.equal(M.readMove(JSON.stringify({ v: 1, o: good.o, n: forged.n })), null);
  // The old half missing or the same half twice.
  assert.equal(M.readMove(JSON.stringify({ v: 1, o: good.n, n: good.n })), null);
  assert.equal(M.readMove(JSON.stringify({ v: 1, o: good.o })), null);
});

test('a changed signed event or a wrong time is refused', () => {
  const good = JSON.parse(M.signMove(oldSk, newSk, at));
  assert.equal(M.readMove(JSON.stringify({ v: 1, o: { ...good.o, content: 'x' }, n: good.n })), null);
  assert.equal(M.readMove(JSON.stringify({ v: 1, o: good.o, n: { ...good.n, created_at: at + 1 } })), null);
  assert.equal(M.readMove('not json'), null);
});

console.log(`${n} passed`);
