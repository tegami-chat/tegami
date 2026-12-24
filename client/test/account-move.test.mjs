// Unit tests for moving an account to a new key (src/lib/move.ts): the order of the second half, what a
// failure leaves behind, running it again, the history that is carried over, and reading it back from the
// encrypted records (at-rest.ts).
// Run:  node test/account-move.test.mjs   (Node 24 strips the TypeScript types)

import { createHash } from 'node:crypto';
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

const M = await import('../src/lib/move.ts');
const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');

let n = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    await fn();
    n++;
    console.log(`ok ${n} ${name}`);
  });
}

const msg = (id, extra) => ({ id, peer: 'friend', from: 'old', content: id, at: 100, ...extra });
const empty = { messages: [], cleared: {}, deleted: [] };

function newJob(friends = ['f1', 'f2', 'f3']) {
  M.setPendingMove({ oldSecret: new Uint8Array(32).fill(1), oldId: 'main', newId: 'bb000002', bundle: {}, newPub: 'new', friends, history: empty });
  return M.getPendingMove('bb000002');
}

/** Steps that log their names; `fail` names the ones that do not succeed. */
function steps(log, fail = new Set()) {
  const step = (name) => async () => {
    log.push(name);
    if (fail.has(name)) throw new Error(name);
  };
  const answer = (name) => async () => {
    log.push(name);
    return !fail.has(name);
  };
  return {
    copy: step('copy'),
    verify: step('verify'),
    files: step('files'),
    ready: step('ready'),
    stamps: step('stamps'),
    tell: (friend) => answer(`tell ${friend}`)(),
    // Nothing more has arrived.
    collect: async () => (await step('collect')(), 0),
    deleteRelay: answer('deleteRelay'),
    deleteBackups: step('deleteBackups'),
    removeHere: step('removeHere'),
  };
}
const run = (job, s, alive = () => true) => M.runMove(job, s, alive, async () => {});

const ALL = ['copy', 'verify', 'files', 'ready', 'stamps', 'tell f1', 'tell f2', 'tell f3', 'collect', 'deleteRelay', 'deleteBackups', 'verify', 'removeHere'];

test('the steps run in order', async () => {
  const log = [];
  assert.equal(await run(newJob(), steps(log)), 'done');
  assert.deepEqual(log, ALL);
});

test('a step that fails stops the move there, and nothing of the old account is removed', async () => {
  for (const name of ['copy', 'verify', 'files', 'ready', 'stamps', 'tell f1', 'tell f2', 'collect', 'deleteRelay']) {
    const log = [];
    const job = newJob();
    assert.equal(await run(job, steps(log, new Set([name]))), 'failed', name);
    assert.equal(log.at(-1), name);
    assert.ok(!log.includes('deleteBackups') && !log.includes('removeHere'), name);
    assert.equal(job.relayGone, false);
  }
  const log = [];
  assert.equal(await run(newJob(), steps(log, new Set(['removeHere']))), 'failed');
  assert.equal(log.at(-1), 'removeHere');
});

test('running it again does not tell anyone twice', async () => {
  const job = newJob();
  assert.equal(await run(job, steps([], new Set(['tell f2']))), 'failed');
  const log = [];
  assert.equal(await run(job, steps(log)), 'done');
  assert.deepEqual(log.filter((x) => x.startsWith('tell')), ['tell f2', 'tell f3']);
});

test('running it again after the relay account is gone does not ask the relay or the friends again', async () => {
  const job = newJob();
  assert.equal(await run(job, steps([], new Set(['removeHere']))), 'failed');
  const log = [];
  assert.equal(await run(job, steps(log)), 'done');
  assert.deepEqual(log, ['copy', 'verify', 'files', 'ready', 'stamps', 'verify', 'removeHere']); // no mailbox left to read
});

test('what came to the old key meanwhile is stored and read back before the old account goes', async () => {
  const job = newJob([]);
  const stored = new Set();
  const s = steps([]);
  let rounds = 0;
  s.collect = async () => (++rounds > 1 ? 0 : ((job.history = { ...job.history, messages: [...job.history.messages, msg('late')] }), 1));
  s.copy = async () => job.history.messages.forEach((m) => stored.add(m.id));
  s.deleteRelay = async () => stored.has('late');
  assert.equal(await run(job, s), 'done');
});

test('a friend whose mailbox is full holds nobody back: asked once more after the others, then left', async () => {
  const log = [];
  const job = newJob();
  const s = steps(log);
  s.tell = async (friend) => (log.push(`tell ${friend}`), friend === 'f1' ? 'full' : true);
  assert.equal(await run(job, s), 'done');
  assert.deepEqual(log.filter((x) => x.startsWith('tell')), ['tell f1', 'tell f2', 'tell f3', 'tell f1']);
  assert.deepEqual([...job.told].sort(), ['f1', 'f2', 'f3']);
});

test('no answer on the second try stops the move, and that friend is asked again next time', async () => {
  const job = newJob(['f1', 'f2']);
  let f1 = 0;
  const s = steps([]);
  s.tell = async (friend) => (friend === 'f1' ? (++f1 === 1 ? 'full' : false) : true);
  assert.equal(await run(job, s), 'failed');
  assert.deepEqual([...job.told], ['f2']);
  assert.equal(job.relayGone, false);
});

test('what arrives while the collected part is read back is brought over by the next round', async () => {
  const log = [];
  const job = newJob([]);
  const mailbox = ['first'];
  const stored = new Set();
  const s = steps(log);
  s.collect = async () => {
    log.push('collect');
    const fresh = mailbox.splice(0);
    job.history = { ...job.history, messages: [...job.history.messages, ...fresh.map((id) => msg(id))] };
    return fresh.length;
  };
  s.copy = async () => (log.push('copy'), void job.history.messages.forEach((m) => stored.add(m.id)));
  s.verify = async () => {
    log.push('verify');
    if (stored.has('first') && !stored.has('second')) mailbox.push('second');
  };
  s.deleteRelay = async () => (log.push('deleteRelay'), stored.has('second') && !mailbox.length);
  assert.equal(await run(job, s), 'done');
  assert.deepEqual(log.slice(log.indexOf('collect'), log.indexOf('deleteRelay') + 1), ['collect', 'copy', 'files', 'verify', 'collect', 'copy', 'files', 'verify', 'collect', 'deleteRelay']);
});

test('a mailbox that keeps filling stops the move after ten rounds, and the old account stays', async () => {
  const log = [];
  const job = newJob([]);
  const s = steps(log);
  s.collect = async () => (log.push('collect'), 1);
  assert.equal(await run(job, s), 'failed');
  assert.equal(log.filter((x) => x === 'collect').length, 10);
  assert.ok(!log.includes('deleteRelay') && !log.includes('removeHere'));
  assert.equal(job.relayGone, false);
});

/** A relay with these envelopes that asks for a login and hands out `most` per request, newest first. */
function fakeRelay(events, { most = 2, eose = true, refuse = 0, reason = 'rate-limited: slow down', late = null, untilId = true } = {}) {
  const asked = [];
  const subs = [];
  const closed = new Set();
  const open = () => {
    const ws = {
      close() {},
      send(text) {
        const [type, a, filter] = JSON.parse(text);
        const say = (...m) => queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify(m) }));
        if (type === 'AUTH') return say('OK', a.id, true, '');
        if (type === 'CLOSE') closed.add(a);
        if (type !== 'REQ') return;
        subs.push(a);
        asked.push(filter);
        if (refuse && refuse--) return say('CLOSED', a, reason);
        // One more arrives while the second page is asked for: it goes to the first subscription, if open.
        if (late && asked.length === 2 && !closed.has(subs[0])) say('EVENT', subs[0], late);
        // Newest first; with until_id, those of the second `until` come from after that envelope on.
        const sorted = [...events].sort((x, y) => y.created_at - x.created_at);
        const from = untilId ? sorted.findIndex((e) => e.id === filter.until_id) : -1;
        const match = (e, i) => e.created_at <= (filter.until ?? Infinity) && !(e.created_at === filter.until && i <= from);
        for (const e of sorted.filter(match).slice(0, most)) say('EVENT', a, e);
        if (eose) say('EOSE', a);
      },
    };
    queueMicrotask(() => ws.onmessage({ data: JSON.stringify(['AUTH', 'challenge']) }));
    return ws;
  };
  return { asked, open };
}
const envelopes = [1, 2, 3, 4, 5].map((i) => ({ id: `e${i}`, created_at: i }));
const key = new Uint8Array(32).fill(5);
const noWait = async () => {};

test('more envelopes of one second than one answer holds are all read', async () => {
  const same = Array.from({ length: 600 }, (_, i) => ({ id: `s${String(i).padStart(3, '0')}`, created_at: 5 }));
  const all = [...same, { id: 'older', created_at: 4 }];
  const relay = fakeRelay(all, { most: 500 });
  const got = await M.readMailbox('wss://relay.test', key, { open: relay.open });
  assert.equal(got.length, 601);
});

test('a relay without until_id that keeps answering with the same second is not taken as read to the end', async () => {
  const same = Array.from({ length: 600 }, (_, i) => ({ id: `s${String(i).padStart(3, '0')}`, created_at: 5 }));
  const relay = fakeRelay([...same, { id: 'older', created_at: 4 }], { most: 500, untilId: false });
  await assert.rejects(M.readMailbox('wss://relay.test', key, { open: relay.open }), /not read to the end/);
  // A small mailbox is read to its end there too.
  const small = await M.readMailbox('wss://relay.test', key, { open: fakeRelay(envelopes, { untilId: false }).open });
  assert.equal(small.length, 5);
});

test("a friend's notice of a move is taken from the old mailbox too", () => {
  for (const kind of [14, 15, M.MOVE_KIND]) assert.equal(M.readFromOldMailbox(kind), true, `kind ${kind}`);
  assert.equal(M.readFromOldMailbox(1059), false);
});

test('the old mailbox is read to its end, page by page, waiting while the relay is rate-limited', async () => {
  const relay = fakeRelay(envelopes, { refuse: 1 });
  const got = await M.readMailbox('wss://relay.test', key, { open: relay.open, wait: noWait });
  assert.deepEqual(got.map((e) => e.id).sort(), ['e1', 'e2', 'e3', 'e4', 'e5']);
});

test('reading the old mailbox fails when the relay sends no EOSE, refuses, or cannot be reached', async () => {
  const silent = fakeRelay(envelopes, { eose: false });
  await assert.rejects(M.readMailbox('wss://relay.test', key, { open: silent.open, silence: 50 }), /no answer/);
  const refusing = fakeRelay(envelopes, { refuse: 1, reason: 'error: broken' });
  await assert.rejects(M.readMailbox('wss://relay.test', key, { open: refusing.open }), /refused/);
  const gone = () => {
    const ws = { close() {}, send() {} };
    queueMicrotask(() => ws.onclose());
    return ws;
  };
  await assert.rejects(M.readMailbox('wss://relay.test', key, { open: gone }), /connection lost/);
});

test('reading the old mailbox fails when the limit of pages is reached before its end', async () => {
  await assert.rejects(M.readMailbox('wss://relay.test', key, { open: fakeRelay(envelopes).open, maxPages: 2 }), /not read to the end/);
  const all = await M.readMailbox('wss://relay.test', key, { open: fakeRelay(envelopes).open, maxPages: 10 });
  assert.equal(all.length, 5);
});

test('an envelope that arrives while the later pages are read is read too', async () => {
  const relay = fakeRelay(envelopes, { late: { id: 'late', created_at: 9 } });
  const got = await M.readMailbox('wss://relay.test', key, { open: relay.open });
  assert.deepEqual(got.map((e) => e.id).sort(), ['e1', 'e2', 'e3', 'e4', 'e5', 'late']);
});

test('the deletion names the envelopes read, and a relay that holds others keeps the account', async () => {
  const sent = [];
  const answer = (status, obj) => async (body) => (sent.push(JSON.parse(body)), new Response(JSON.stringify(obj), { status }));
  assert.equal(await M.deleteMailbox(['b', 'a', 'b'], answer(409, { error: 'new-messages' })), 'more');
  assert.equal(await M.deleteMailbox([], answer(200, { deleted: true })), true);
  assert.equal(await M.deleteMailbox([], answer(500, {})), false);
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(sent.slice(0, 2), [{ delete: 'account', seen: sha('a\nb') }, { delete: 'account', seen: sha('') }]);
});

test('when the relay holds more, the mailbox is read again before the deletion is asked again', async () => {
  const log = [];
  const job = newJob([]);
  const s = steps(log);
  let asked = 0;
  s.deleteRelay = async () => (log.push('deleteRelay'), ++asked < 3 ? 'more' : true);
  assert.equal(await run(job, s), 'done');
  assert.deepEqual(log.slice(log.indexOf('collect'), log.indexOf('deleteBackups')), ['collect', 'deleteRelay', 'collect', 'deleteRelay', 'collect', 'deleteRelay']);
  assert.equal(job.relayGone, true);
});

test('a relay that always holds more stops the move after ten rounds', async () => {
  const log = [];
  const job = newJob([]);
  const s = steps(log);
  s.deleteRelay = async () => (log.push('deleteRelay'), 'more');
  assert.equal(await run(job, s), 'failed');
  assert.equal(log.filter((x) => x === 'deleteRelay').length, 10);
  assert.ok(!log.includes('removeHere'));
  assert.equal(job.relayGone, false);
});

test('a recovery backup that cannot be deleted is tried a few times and does not hold the rest back', async () => {
  const log = [];
  const job = newJob([]);
  assert.equal(await run(job, steps(log, new Set(['deleteBackups']))), 'done');
  assert.equal(log.filter((x) => x === 'deleteBackups').length, 3);
  assert.equal(log.at(-1), 'removeHere');
  assert.equal(job.backupsGone, false);
});

test('a switch to another account stops the move before the next step', async () => {
  for (let at = 0; at < ALL.length - 1; at++) {
    const log = [];
    const result = await run(newJob(), steps(log), () => log.length <= at);
    assert.equal(result, 'stopped', ALL[at]);
    assert.deepEqual(log, ALL.slice(0, at + 1));
  }
});

test('the job is only for the new account, and opening the old one drops it', async () => {
  newJob();
  assert.equal(M.getPendingMove('main'), null);
  assert.equal(M.getPendingMove('cc000003'), null);
  M.discardMoveFrom('cc000003');
  const job = M.getPendingMove('bb000002');
  assert.ok(job);
  const log = [];
  const s = steps(log);
  s.stamps = async () => M.discardMoveFrom('main'); // the old account is opened while this step runs
  assert.equal(await run(job, s), 'stopped');
  assert.deepEqual(log, ['copy', 'verify', 'files', 'ready']);
  assert.equal(M.getPendingMove('bb000002'), null);
});

test('the history is carried over under the new key, without what was never sent', () => {
  const out = M.movedHistory(
    {
      messages: [msg('a'), msg('b', { pending: 'unsent' }), msg('local:c'), msg('d', { from: 'friend' }), msg('e', { peer: 'old' })],
      cleared: { friend: 5, old: 6 },
      deleted: ['x'],
    },
    'old',
    'new',
  );
  assert.deepEqual(out.messages.map((m) => [m.id, m.from, m.peer]), [
    ['a', 'new', 'friend'],
    ['d', 'friend', 'friend'],
    ['e', 'new', 'new'],
  ]);
  assert.deepEqual(out.cleared, { friend: 5, new: 6 });
  assert.deepEqual(out.deleted, ['x']);
});

test('merging adds no message twice and keeps what arrived in the new account', () => {
  const moved = { messages: [msg('a', { at: 1 }), msg('b', { at: 3 })], cleared: {}, deleted: [] };
  const none = { deleted: new Set(), cleared: {} };
  const once = M.mergeMoved([msg('z', { at: 2 })], moved, none);
  assert.deepEqual(once.map((m) => m.id), ['a', 'z', 'b']);
  assert.deepEqual(M.mergeMoved(once, moved, none).map((m) => m.id), ['a', 'z', 'b']);
});

test('trying again does not bring back what was deleted in the new account meanwhile', () => {
  const moved = { messages: [msg('a', { at: 1 }), msg('b', { at: 3 }), msg('c', { at: 4, peer: 'other' })], cleared: {}, deleted: [] };
  assert.deepEqual(M.mergeMoved([msg('a', { at: 1 })], moved, { deleted: new Set(['b']), cleared: { other: 9 } }).map((m) => m.id), ['a']);
});

test('every moved id has to be in what was read back', () => {
  const moved = { messages: [msg('a'), msg('b'), msg('c', { peer: 'other' })], cleared: {}, deleted: [] };
  assert.deepEqual(M.missingMoved(moved, moved), []);
  assert.deepEqual(M.missingMoved(moved, { ...moved, messages: [msg('a'), msg('new one')] }), ['b', 'c']);
  // Deleted or cleared in the new account after it was copied: not missing.
  assert.deepEqual(M.missingMoved(moved, { messages: [msg('a')], cleared: { other: 200 }, deleted: ['b'] }), []);
});

test('a history over 32 MB is written and read back from the encrypted records', async () => {
  S.setStorageAccount('bb000002');
  const secret = new Uint8Array(32).fill(2);
  await A.openAtRest('bb000002', secret);
  const long = 'x'.repeat(64 * 1024);
  const messages = Array.from({ length: 600 }, (_, i) => msg(`m${i}`, { content: long, at: i }));
  const moved = M.movedHistory({ messages, cleared: {}, deleted: [] }, 'old', 'new');
  S.save(S.k('messages'), moved.messages);
  const raw = await A.readStored(S.k('messages'));
  assert.ok(raw.length > 32 * 1024 * 1024);
  assert.deepEqual(M.missingMoved(moved, { ...empty, messages: JSON.parse(raw) }), []);
});

test('reading back fails when the record could not be written', async () => {
  const real = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => {
    throw new Error('full');
  };
  try {
    S.save(S.k('messages'), [msg('late')]);
    await assert.rejects(A.readStored(S.k('messages')));
  } finally {
    globalThis.localStorage.setItem = real;
    A.closeAtRest(true);
  }
});

test('bytes sealed under the old key are read with the old secret only', async () => {
  const old = new Uint8Array(32).fill(3);
  await A.openAtRest('cc000003', old);
  const sealed = await A.sealBytes('file:cc000003|p', new Uint8Array([1, 2, 3]), 'cc000003');
  A.closeAtRest();
  assert.deepEqual([...(await A.openBytesWith(old, 'file:cc000003|p', sealed))], [1, 2, 3]);
  assert.equal(await A.openBytesWith(new Uint8Array(32).fill(4), 'file:cc000003|p', sealed), null);
});

await chain;
