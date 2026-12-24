// Unit tests for sending the deletions of removed stamps (src/lib/stamp-delete.ts).
// Run:  node test/stamp-delete.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const { createStampDeletes } = await import('../src/lib/stamp-delete.ts');

let n = 0;
const test = async (name, run) => {
  await run();
  n++;
  console.log(`ok ${name}`);
};
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A queue whose waits end only when the test says so, and a relay whose answers it scripts. */
function setup() {
  const account = { open: true };
  const waits = [];
  const sleeps = [];
  const sent = [];
  const queue = createStampDeletes(
    () => account.open,
    (ms) => new Promise((r) => (waits.push(ms), sleeps.push(r))),
  );
  const send = (sha, ...answers) => async () => {
    sent.push(sha);
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (a === 'offline') throw new TypeError('fetch failed');
    return a;
  };
  const wake = async () => {
    sleeps.shift()();
    await settle();
  };
  return { account, waits, sent, queue, send, wake };
}

await test('one at a time, in the order removed', async () => {
  const { sent, queue } = setup();
  let answer;
  queue.add('a', () => (sent.push('a'), new Promise((r) => (answer = r))));
  queue.add('b', async () => (sent.push('b'), 204));
  await settle();
  assert.deepEqual(sent, ['a']);
  answer(204);
  await settle();
  assert.deepEqual(sent, ['a', 'b']);
});

await test('429 is sent again, the wait doubling up to a minute, then starting over', async () => {
  const { waits, sent, queue, send, wake } = setup();
  queue.add('a', send('a', 429, 429, 429, 429, 429, 429, 204));
  queue.add('b', send('b', 429, 204));
  await settle();
  for (let i = 0; i < 6; i++) await wake();
  assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000, 5000]);
  await wake();
  assert.deepEqual(sent, [...Array(7).fill('a'), 'b', 'b']);
});

await test('one that did not reach the relay is not sent again', async () => {
  const { waits, sent, queue, send } = setup();
  queue.add('a', send('a', 'offline', 204));
  queue.add('b', send('b', 204));
  await settle();
  assert.deepEqual(sent, ['a', 'b']);
  assert.deepEqual(waits, []);
});

await test('another refusal is not sent again', async () => {
  const { waits, sent, queue, send } = setup();
  queue.add('a', send('a', 401));
  queue.add('b', send('b', 404));
  await settle();
  assert.deepEqual(sent, ['a', 'b']);
  assert.deepEqual(waits, []);
});

await test('a stamp added again is not deleted any more', async () => {
  const { sent, queue, send, wake } = setup();
  queue.add('a', send('a', 429));
  queue.add('b', send('b', 204));
  await settle();
  await queue.cancel('a');
  await wake();
  assert.deepEqual(sent, ['a', 'b']);
});

await test('cancel waits for a request already on its way, and it is not sent again', async () => {
  const { sent, queue, wake } = setup();
  let answer;
  queue.add('a', () => (sent.push('a'), new Promise((r) => (answer = r))));
  await settle();
  let cancelled = false;
  void queue.cancel('a').then(() => (cancelled = true));
  await settle();
  assert.equal(cancelled, false);
  answer(429);
  await settle();
  assert.equal(cancelled, true);
  await wake();
  assert.deepEqual(sent, ['a']);
});

await test('removed again after being added again: deleted', async () => {
  const { sent, queue, send, wake } = setup();
  queue.add('a', send('a', 429));
  await settle();
  await queue.cancel('a');
  queue.add('a', send('a again', 204));
  await wake();
  assert.deepEqual(sent, ['a', 'a again']);
});

await test('after the account is left, nothing more is sent', async () => {
  const { account, sent, queue, send, wake } = setup();
  queue.add('a', send('a', 429, 204));
  queue.add('b', send('b', 204));
  await settle();
  account.open = false;
  await wake();
  assert.deepEqual(sent, ['a']);
});

console.log(`${n} tests passed`);
