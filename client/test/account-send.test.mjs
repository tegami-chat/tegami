// Unit tests for a send that outlives its account (src/lib/outbox.ts, leaveSend; at-rest.ts,
// changeClosed): it lands in the account it began in, under that account's key, and nowhere else.
// Run:  node test/account-send.test.mjs   (Node 24 strips the TypeScript types)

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
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');
const O = await import('../src/lib/outbox.ts');
const { k, load, save, setStorageAccount } = S;

const SECRET = new Uint8Array(32).fill(7);
const OTHER = new Uint8Array(32).fill(8);

let n = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    await fn();
    n++;
    console.log(`ok ${n} ${name}`);
  });
}

async function open(id, secret) {
  A.closeAtRest();
  setStorageAccount(id);
  await A.openAtRest(id, secret);
}

const item = (id, at = 2) => ({ id, peer: 'friend', at, wraps: [], done: [], photo: { type: 'image/jpeg', size: 1 } });
const message = (id, at = 2) => ({ id, from: 'me', peer: 'friend', text: '', at, pending: 'unsent' });
const ids = (name) => load(k(name), []).map((x) => x.id);

/** Opens `id`, writes one older message and returns the handle a send would take. */
async function started(id, secret = SECRET) {
  await open(id, secret);
  save(k('messages'), [message('old', 1)]);
  save(k('outbox'), []);
  return A.holdAtRest(id);
}

test('a send left behind is added to its own account and key, the photo first', async () => {
  const held = await started('aa000001');
  await open('bb000001', OTHER);
  const seen = [];
  await O.leaveSend(held, item('local:1'), message('local:1'), async () => {
    seen.push(store.get('tegami-store:tegami@aa000001.outbox'));
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(ids('messages'), []);
  assert.deepEqual(ids('outbox'), []);
  await open('aa000001', SECRET);
  assert.notEqual(store.get('tegami-store:tegami@aa000001.outbox'), seen[0]);
  assert.deepEqual(ids('messages'), ['old', 'local:1']);
  assert.deepEqual(ids('outbox'), ['local:1']);
});

test('two sends left at once are both kept, and opening the account waits for them', async () => {
  const held = await started('aa000002');
  await open('bb000001', OTHER);
  const both = Promise.all([O.leaveSend(held, item('local:2', 3), message('local:2', 3)), O.leaveSend(held, item('local:1'), message('local:1'))]);
  await open('aa000002', SECRET);
  assert.deepEqual(ids('messages'), ['old', 'local:1', 'local:2']);
  assert.deepEqual(ids('outbox').sort(), ['local:1', 'local:2']);
  await both;
});

test('nothing is added when the photo cannot be kept', async () => {
  const held = await started('aa000003');
  await open('bb000001', OTHER);
  await O.leaveSend(held, item('local:1'), message('local:1'), async () => {
    throw new Error('full');
  });
  await open('aa000003', SECRET);
  assert.deepEqual(ids('messages'), ['old']);
  assert.deepEqual(ids('outbox'), []);
});

test('nothing is written for a removed account, also one removed while writing', async () => {
  const held = await started('aa000004');
  await open('bb000001', OTHER);
  const removing = O.leaveSend(held, item('local:1'), message('local:1'));
  await A.forgetAccountRecords('aa000004');
  await removing;
  await O.leaveSend(held, item('local:2'), message('local:2'), async () => assert.fail('the photo is not kept either'));
  assert.equal(await A.sealHeld(held, 'x', new Uint8Array(1)), null);
  assert.deepEqual([...store.keys()].filter((key) => key.includes('aa000004')), []);
});

test('an account opened again takes the send on its screen, keeping what is newer there', async () => {
  const held = await started('aa000005');
  await open('bb000001', OTHER);
  await open('aa000005', SECRET);
  save(k('messages'), [message('old', 1), message('newer', 5)]);
  await O.leaveSend(held, item('local:1'), message('local:1'));
  assert.deepEqual(ids('messages'), ['old', 'newer']);
  const got = [];
  const stop = O.receiveLateSends('aa000005', (i) => got.push(i.id) > 0);
  assert.deepEqual(got, ['local:1']);
  await O.leaveSend(held, item('local:2'), message('local:2'));
  assert.deepEqual(got, ['local:1', 'local:2']);
  stop();
});

test('an old handle adds to what the account holds now, not to what it saw', async () => {
  const held = await started('aa000006');
  await open('aa000006', SECRET);
  await open('bb000001', OTHER);
  await open('aa000006', SECRET);
  save(k('messages'), [message('old', 1), message('newer', 5)]);
  await open('bb000001', OTHER);
  await O.leaveSend(held, item('local:1'), message('local:1'));
  await open('aa000006', SECRET);
  assert.deepEqual(ids('messages'), ['old', 'local:1', 'newer']);
});

test('a photo still uploading is not tried by the outbox, and the others are', () => {
  const list = [item('local:1'), item('text'), item('local:2')];
  assert.deepEqual(
    O.readyToSend(list, new Set(['local:1'])).map((o) => o.id),
    ['text', 'local:2'],
  );
  assert.deepEqual(O.readyToSend([item('local:1')], new Set(['local:1'])), []);
});

await chain;
A.closeAtRest();
