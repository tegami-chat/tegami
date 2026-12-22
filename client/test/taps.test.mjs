// Unit tests for answering taps while the mailbox is read (src/lib/inbox.ts) and for one tap opening one screen
// (src/lib/one-move.ts).
// Run:  node test/taps.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const I = await import('../src/lib/inbox.ts');
const M = await import('../src/lib/one-move.ts');

// Envelopes of 5 ms each: a pause after every slice, and the order is kept
{
  let t = 0;
  const pauses = [];
  const done = [];
  const box = I.createInbox({ now: () => t, later: (fn) => pauses.push(fn) });
  for (let i = 0; i < 6; i++) box.add(() => { t += 5; done.push(i); if (i === 3) throw new Error('bad envelope'); });
  assert.ok(done.length < 6, 'everything was opened without a pause');
  let turns = 0;
  while (pauses.length) { pauses.shift()(); turns++; assert.ok(turns < 20); }
  assert.deepEqual(done, [0, 1, 2, 3, 4, 5]);
  assert.ok(turns >= 2);
  box.add(() => done.push('later'));
  assert.equal(done.at(-1), 'later', 'an empty line answers at once');
}
// Nobody looking: no pauses. Closed: nothing more is opened.
{
  let t = 0;
  let n = 0;
  const box = I.createInbox({ now: () => t, later: () => {}, hidden: () => true });
  for (let i = 0; i < 50; i++) box.add(() => { t += 50; n++; });
  assert.equal(n, 50);
  box.close();
  box.add(() => n++);
  assert.equal(n, 50);
}
// An envelope is skipped only while its message is here
{
  const opened = new Map();
  const wrap = 'a'.repeat(64), msg = 'b'.repeat(64);
  assert.equal(I.alreadyOpened(opened, wrap, I.shortIds([{ id: msg }])), false);
  I.rememberOpened(opened, wrap, msg);
  assert.equal(I.alreadyOpened(opened, wrap, I.shortIds([{ id: msg }])), true);
  assert.equal(I.alreadyOpened(opened, wrap, I.shortIds([])), false);
}
// Tapping again and again opens one screen
{
  let t = 0;
  const m = M.createOneMove(() => t);
  assert.equal(m.claim('list'), true);
  t = 300;
  assert.equal(m.claim('list'), false, 'a second tap before the chat is in front');
  m.arrived();
  t = 400;
  assert.equal(m.claim('list'), false, 'a late tap on the list below');
  assert.equal(m.claim('chat'), true, 'the new screen answers at once');
  m.arrived();
  // Back on the list: the next chat opens without a wait
  m.arrived();
  assert.equal(m.claim('list'), true);
  // A move that led nowhere stops blocking
  t += 2001;
  assert.equal(m.claim('list'), true);
}
console.log('taps: ok');
