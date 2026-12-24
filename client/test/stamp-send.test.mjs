// The note that a list was sent to my other devices (src/lib/outbox.ts, publishNoted): it is made only
// when a relay took the envelope, so a list that did not go is sent again the next time the app opens.
// Run:  node test/stamp-send.test.mjs   (Node 24 strips the TypeScript types)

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
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 };

const { publishNoted } = await import('../src/lib/outbox.ts');

const pool = (answer) => ({ publish: () => [answer()] });
const run = async (answer, ms) => {
  let noted = 0;
  await publishNoted(pool(answer), ['r'], {}, undefined, () => noted++, ms);
  return noted;
};

assert.equal(await run(() => Promise.resolve('')), 1, 'taken by the relay: noted');
console.log('ok 1 noted when the relay took it');
assert.equal(await run(() => Promise.reject(new Error('blocked: no'))), 0, 'refused: noted as sent');
console.log('ok 2 not noted when the relay refused it');
assert.equal(await run(() => new Promise(() => {}), 50), 0, 'no answer: noted as sent');
console.log('ok 3 not noted when no answer came');
