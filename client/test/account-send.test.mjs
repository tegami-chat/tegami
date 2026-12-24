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
  key: (i) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};

const held = new Map();
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    async request(name, options, callback) {
      if (typeof options === 'function') [callback, options] = [options, {}];
      const aborted = new Promise((_, no) => options.signal?.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))));
      aborted.catch(() => {});
      while (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        await Promise.race([held.get(name), aborted]);
      }
      let free;
      held.set(name, new Promise((r) => (free = r)));
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
        free();
      }
    },
  },
});

globalThis.BroadcastChannel ??= class { postMessage() {} };
const A = await import('../src/lib/at-rest.ts');
const S = await import('../src/lib/storage.ts');
const O = await import('../src/lib/outbox.ts');
const { k, load, save, setStorageAccount } = S;
const F = await import('../src/lib/file-cache.ts');

const SECRET = new Uint8Array(32).fill(7);
const OTHER = new Uint8Array(32).fill(8);

let n = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    held.clear(); // a job left hanging by an earlier test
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

/** What another tab hears while `fn` runs. */
async function heard(fn) {
  const other = new BroadcastChannel('tegami-outbox');
  const got = [];
  other.onmessage = (e) => got.push(e.data);
  await fn();
  for (let i = 0; i < 20 && !got.length; i++) await new Promise((res) => setTimeout(res, 10));
  other.close();
  return got;
}

test('the other tabs are told of a send once it is written, with the entry and its message', async () => {
  const held = await started('aa000011');
  await open('bb000001', OTHER);
  const got = await heard(() => O.leaveSend(held, item('local:1'), message('local:1')));
  assert.deepEqual(got.map((c) => [c.account, c.added]), [['aa000011', ['local:1']]]);
  assert.deepEqual(got[0].items, [{ item: item('local:1'), message: message('local:1') }]);
});

test('nothing is told from here about a send the open screen still has to write', async () => {
  const held = await started('aa000012');
  assert.deepEqual(await heard(() => O.leaveSend(held, item('local:1'), message('local:1'))), []);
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
  assert.deepEqual(ids('messages'), ['old', 'local:1', 'newer']);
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

test('one holder of a photo lock at a time, per account and entry', async () => {
  const name = O.photoLock('aa', 'local:1');
  assert.equal(name, 'tegami-photo:aa:local:1');
  const release = await O.holdLock(name);
  assert.equal(await O.holdLock(name, true), null);
  const other = await O.holdLock(O.photoLock('bb', 'local:1'), true);
  assert.ok(other);
  await other();
  await release();
  await release(); // twice is harmless
  const again = await O.holdLock(name, true);
  assert.ok(again);
  await again();
});

test('another tab is told which message an entry became, and nothing else is taken', async () => {
  const got = [];
  const stop = O.onPhotoTaken((t) => got.push(t));
  const other = new BroadcastChannel('tegami-outbox');
  const told = { account: 'aa', localId: 'local:9', rumorId: 'r9' };
  other.postMessage({ localId: 'local:8' });
  other.postMessage(told);
  for (let i = 0; i < 100 && !got.length; i++) await new Promise((res) => setTimeout(res, 10));
  other.close();
  stop();
  assert.deepEqual(got, [told]);
  assert.deepEqual(O.takenPhoto('local:9'), told);
  assert.equal(O.takenPhoto('local:8'), undefined);
});

test('an entry that cannot be sent is passed over, and one that cannot be sent now stops the round', async () => {
  const list = [item('local:1'), item('two'), item('three'), item('four')];
  const tried = [];
  const stuck = new Set();
  const results = { 'local:1': 'never', two: 'sent', three: 'later' };
  const round = () =>
    O.sendRound(
      () => list,
      () => stuck,
      async (o) => (tried.push(o.id), results[o.id]),
      (id) => stuck.add(id),
    );
  assert.equal(await round(), false);
  assert.deepEqual(tried, ['local:1', 'two', 'three']);
  results.three = 'elsewhere';
  results.four = 'sent';
  tried.length = 0;
  assert.equal(await round(), true);
  assert.deepEqual(tried, ['two', 'three', 'four']); // the stuck one is not tried again by itself
});

test('a photo that cannot be read now does not hold back what was written after it', async () => {
  const list = [item('local:1'), item('two')];
  const tried = [];
  const results = { 'local:1': 'aside', two: 'sent' };
  const ok = await O.sendRound(
    () => list,
    () => new Set(),
    async (o) => {
      tried.push(o.id);
      if (o.id === 'two') list.push(item('three'));
      return results[o.id] ?? 'sent';
    },
    () => assert.fail('nothing is given up'),
  );
  assert.equal(ok, false); // the photo is tried again later
  assert.deepEqual(tried, ['local:1', 'two', 'three']);
  assert.deepEqual(list.map((o) => o.id), ['local:1', 'two', 'three']);
});

test('a kept copy that cannot be read is put aside, and one that is not there is given up', async () => {
  assert.equal(await O.readCopy(async () => null), 'never');
  assert.equal(await O.readCopy(async () => Promise.reject(new Error('read'))), 'aside');
  assert.deepEqual([...(await O.readCopy(async () => new Blob([new Uint8Array([4])])))], [4]);
});

const keep = () => false;

test('a tab takes in what another tab stored, and not what it took out itself', () => {
  const mine = [item('b', 3)];
  const stored = [item('a', 1), item('sent here', 2)];
  const next = O.followedOutbox(mine, stored, new Set(['sent here']), keep);
  assert.deepEqual(next.map((o) => o.id), ['a', 'b']);
  assert.deepEqual(O.followedMessages([message('b', 3)], [message('a', 1), message('sent here', 2)], [], (m) => m.id === 'sent here').map((m) => m.id), ['a', 'b']);
  // In a chat deleted here since it was written: it stays deleted.
  assert.deepEqual(O.followedOutbox(mine, stored, new Set(), (o) => o.at <= 2).map((o) => o.id), ['b']);
});

test('what another tab sent loses its mark, and what it gave up leaves the screen', () => {
  const next = O.followedOutbox([item('sent'), item('given up'), item('mine')], [], new Set(['sent', 'given up']), keep);
  assert.deepEqual(next.map((o) => o.id), ['mine']);
  const stored = [{ ...message('sent'), pending: undefined }, message('mine')];
  const shown = O.followedMessages([message('sent'), message('given up'), message('mine')], stored, ['sent', 'given up'], keep);
  assert.deepEqual(shown.map((m) => [m.id, m.pending]), [['sent', undefined], ['mine', 'unsent']]);
  // Written and sent before this tab heard of it.
  assert.deepEqual(O.followedMessages([], stored, ['sent'], keep).map((m) => m.id), ['sent', 'mine']);
});

test('a cancelled message leaves the screen although its row is still stored', () => {
  const stored = [message('given up')];
  assert.deepEqual(O.followedMessages([message('given up')], stored, ['given up'], keep, ['given up']), []);
  assert.deepEqual(O.followedMessages([], stored, ['given up'], keep, ['given up']), []);
});

test('a notice that does not say what was cancelled leaves a message stored as waiting as it is', () => {
  const stored = [message('a')];
  assert.deepEqual(O.followedMessages([message('a')], stored, ['a'], keep).map((m) => m.pending), ['unsent']);
});

test('a row only the other tab has is taken in, whether or not it was waiting to be sent', () => {
  const stored = [message('moved', 1), message('received', 2), message('here', 3)];
  assert.deepEqual(O.followedMessages([message('here', 3)], stored, [], keep, []).map((m) => m.id), ['moved', 'received', 'here']);
  assert.deepEqual(O.followedMessages([], stored, [], (m) => m.id !== 'received', []).map((m) => m.id), ['received']);
});

test('of two rows with one id, the sent one and the one with its file is kept', () => {
  const sent = { ...message('a'), pending: undefined };
  assert.equal(O.followedMessages([message('a')], [sent], [], keep, [])[0].pending, undefined);
  assert.equal(O.followedMessages([sent], [message('a')], [], keep, [])[0].pending, undefined);
  assert.deepEqual(O.followedMessages([sent], [{ ...sent, file: { url: 'u' } }], [], keep, [])[0].file, { url: 'u' });
});

test('a change to the outbox is told apart from a photo notice, and both are read', async () => {
  const changes = [];
  const photos = [];
  const stops = [O.onOutboxChange((c) => changes.push(c)), O.onPhotoTaken((t) => photos.push(t))];
  const other = new BroadcastChannel('tegami-outbox');
  const change = { account: 'aa', added: ['x'], gone: [] };
  const photo = { account: 'aa', localId: 'local:7', rumorId: 'r7' };
  other.postMessage(change);
  other.postMessage(photo);
  for (let i = 0; i < 100 && !photos.length; i++) await new Promise((res) => setTimeout(res, 10));
  other.close();
  for (const stop of stops) stop();
  assert.deepEqual(changes, [change]);
  assert.deepEqual(photos, [photo]);
});

test('a write that failed is reported, so the only copy of a photo is not dropped', async () => {
  await started('aa000009');
  save(k('outbox'), [item('one')]);
  assert.equal(await A.written(k('outbox'), k('messages')), true);
  const set = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => {
    throw new Error('full');
  };
  try {
    save(k('outbox'), [item('two')]);
    assert.equal(await A.written(k('outbox')), false);
    assert.equal(await A.written(k('messages')), true);
  } finally {
    globalThis.localStorage.setItem = set;
  }
  assert.equal(await A.written(k('outbox')), true);
});

test('a name saved again while it is being written still counts as written', async () => {
  await started('aa000011');
  save(k('outbox'), [item('one')]);
  const set = globalThis.localStorage.setItem;
  let again = true;
  globalThis.localStorage.setItem = (key, value) => {
    set(key, value);
    if (again && key.includes('outbox')) ((again = false), save(k('outbox'), [item('one'), item('two')])); // as that write ends
  };
  try {
    assert.equal(await A.written(k('outbox')), true);
    assert.equal(again, false);
  } finally {
    globalThis.localStorage.setItem = set;
  }
  assert.equal(await A.written(k('outbox')), true);
});

test('the other tabs are told also when the write does not answer in time, not when it failed', async () => {
  assert.equal(await O.writtenOrLate(new Promise(() => {}), 10), true);
  assert.equal(await O.writtenOrLate(Promise.resolve(false), 10), false);
  assert.equal(await O.writtenOrLate(Promise.resolve(true), 10), true);
});

test('a photo copy that could not be read is told apart from one that is not there', async () => {
  await open('aa000010', SECRET);
  const records = new Map();
  let broken = false;
  const later = (fn) => queueMicrotask(fn);
  const request = (result, fails = false) => {
    const r = {};
    later(() => (fails ? ((r.error = new Error('read')), r.onerror()) : ((r.result = result), r.onsuccess())));
    return r;
  };
  const transaction = () => {
    const tx = {
      objectStore: () => ({
        get: (key) => request(records.get(key), broken),
        put: (value, key) => {
          records.set(key, value);
          later(() => tx.oncomplete());
        },
      }),
    };
    return tx;
  };
  globalThis.indexedDB = { open: () => request({ close() {}, transaction }) };
  try {
    assert.equal(await F.findKept('local:1'), null);
    await F.keepSent('local:1', new Uint8Array([1, 2, 3]), 'image/jpeg');
    assert.equal((await F.findKept('local:1')).size, 3);
    broken = true;
    await assert.rejects(F.findKept('local:1'), /read/);
    assert.equal(await F.keptFile('local:1'), undefined);
  } finally {
    delete globalThis.indexedDB;
  }
});

// ---------- notices from another tab, and sending ----------

/** A tab's screen over records shared with the other tabs (`disk`), with a queue of notices and a sender. */
function screenTab(disk, box = [], rows = [], limits = {}) {
  const t = {
    lockWait: limits.lock,
    rows,
    sent: [],
    flushes: 0,
    writes: 0,
    account: 'main',
    alive: () => true,
    peek: async (name) => disk[name] ?? null,
    written: async () => true,
    outbox: { current: box },
    tookOut: new Set(),
    dropped: new Set(),
    deleted: { current: new Set() },
    cleared: { current: {} },
    sure: new Set(),
    pressed: new Set(),
    ask: (ids) => t.keep(t.outbox.current.map((o) => (ids.includes(o.id) ? { ...o, ask: true } : o)), false),
    read: (list) => (t.there = list),
    keep: (list, write = true, others = []) => {
      t.outbox.current = list;
      // As saveBox() does, in its form before storedBox too.
      const kept = O.storedBox ? O.storedBox(list, t.wait?.held ?? new Set(), t.rows) : list.filter((o) => !t.wait?.held.has(o.id));
      kept.push(...others.filter((o) => !list.some((mine) => mine.id === o.id) && !t.tookOut.has(o.id) && !t.dropped.has(o.id)));
      kept.sort((a, b) => a.at - b.at);
      if (write) (t.writes++, (disk.outbox = JSON.stringify(kept)), kept.forEach((o) => t.stored.add(o.id)));
    },
    release: (ids) => t.wait.release(ids),
    settled: (ids) => t.wait.done(ids),
    // What this tab has seen written to the device.
    stored: new Set(box.map((o) => o.id)),
    lookWait: limits.look,
    box: () => t.outbox.current,
    show: async (update, write = () => true) => {
      t.rows = update(t.rows);
      if (write(t.rows)) (t.writes++, (disk.messages = JSON.stringify(t.rows)));
    },
  };
  // As flush() in lib/tegami.tsx does (an entry is sent once).
  t.flush = async () => {
    if (t.queue.hold()) return;
    t.flushes++;
    const unseen = await O.lookBeforeSend(t);
    t.wait.add(unseen);
    if (unseen.length && O.storedBox) {
      const out = (id) => t.tookOut.has(id) || t.dropped.has(id);
      const others = O.storedElsewhere ? await O.storedElsewhere(() => t.peek('outbox'), t.box, out) : t.there;
      if (others) t.keep(t.outbox.current, true, others);
    }
    // The form before storedBox, so these tests say the same of it.
    if (unseen.length) await O.unstoreHeld?.(t.wait.held, () => t.peek('outbox'), t.written, (list) => (disk.outbox = JSON.stringify(list)));
    if (!t.queue.hold()) t.sent.push(...t.outbox.current.filter((o) => !o.ask && !t.wait.held.has(o.id) && !t.sent.includes(o.id)).map((o) => o.id));
  };
  // As retrySend() does.
  t.retry = (id) => {
    t.sure.add(id);
    t.pressed.add(id);
    t.keep(t.outbox.current.map((o) => (o.id === id ? (({ ask: _, ...rest }) => rest)(o) : o)));
  };
  t.wait = O.unseenWait(
    (waited) =>
      void t.take(notice({ waited })).then(() => {
        const ids = new Set(waited.map((w) => w.id));
        t.word = O.judgedNotice?.('main', ids, t.outbox.current, t.wait.held, t.rows) ?? null;
        t.wait.again([...ids]);
        return t.flush();
      }),
    () => t.queue.hold(),
    limits.tick ?? 100,
  );
  t.queue = O.noticeQueue(t.flush, limits.job);
  t.take = (told) => t.queue.add(told, () => O.followNotice(told, t));
  return t;
}
const notice = (more) => ({ account: 'main', added: [], gone: [], cancelled: [], ...more });
const added = (id) => notice({ added: [id], items: [{ item: item(id), message: message(id) }] });
const opening = (...list) => notice({ opening: list });
const disk = (box = [], rows = []) => ({ outbox: JSON.stringify(box), messages: JSON.stringify(rows) });

test('a message added and cancelled in one go is not sent', async () => {
  const t = screenTab(disk());
  const one = t.take(added('x'));
  const two = t.take(notice({ gone: ['x'], cancelled: ['x'] }));
  t.flush(); // something else asks to send meanwhile
  await Promise.all([one, two]);
  assert.deepEqual(t.sent, []);
});

test('several notices are followed by one send', async () => {
  const t = screenTab(disk([item('a'), item('b')], [message('a'), message('b')]));
  await Promise.all([t.take(added('a')), t.take(added('b'))]);
  await sleep(20); // the send looks at the device first
  assert.equal(t.flushes, 1);
  assert.deepEqual(t.sent, ['a', 'b']);
});

test('what was sent or cancelled elsewhere while a screen loaded is not sent again', async () => {
  const sentRow = { ...message('sent'), pending: undefined };
  const t = screenTab(disk([], [sentRow]), [item('sent'), item('cancelled')], [message('sent'), message('cancelled')]);
  const first = t.take(opening('sent', 'cancelled'));
  t.outbox.current = [...t.outbox.current, item('new', 3)]; // written on this screen meanwhile
  t.flush();
  await first;
  await sleep(20); // the send looks at the device first
  assert.deepEqual(t.sent, ['new']);
  assert.deepEqual(t.rows.map((m) => [m.id, m.pending]), [['sent', undefined]]);
});

test('sending goes on when the first look at the records fails', async () => {
  const t = screenTab(disk(), [item('x')], [message('x')]);
  t.peek = async () => {
    throw new Error('cannot read');
  };
  const first = t.take(opening('x'));
  t.flush();
  await first;
  await sleep(20); // the send looks at the device first
  assert.deepEqual(t.sent, ['x']);
});

test('nothing is written when a notice changes nothing stored', async () => {
  const t = screenTab(disk([item('a')], [message('a')]), [item('a')], [message('a')]);
  await t.take(added('a'));
  assert.equal(t.writes, 0);
});

test('two tabs following at once keep the rows of both', async () => {
  const shared = disk([], []);
  const one = screenTab(shared, [], [{ ...message('one'), pending: undefined }]);
  const two = screenTab(shared, [], [{ ...message('two', 3), pending: undefined }]);
  for (const t of [one, two]) {
    // Writing takes a moment, as the encrypted records do.
    const show = t.show;
    t.show = async (update, write) => {
      await new Promise((r) => setTimeout(r, 20));
      await show(update, write);
    };
  }
  await Promise.all([one.take(notice({ added: ['two'] })), two.take(notice({ added: ['one'] }))]);
  assert.deepEqual(JSON.parse(shared.messages).map((m) => m.id), ['one', 'two']);
});

// ---------- a tab that stands still does not stop the sending of the others ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});
const short = { lock: 30, job: 80, look: 30, tick: 20 };

test('sending goes on while another tab holds the lock and stands still', async () => {
  let release;
  void navigator.locks.request('tegami-follow:main', () => new Promise((r) => (release = r)));
  const t = screenTab(disk(), [], [], short);
  void t.take(added('x'));
  t.flush();
  await sleep(300);
  const sent = [...t.sent];
  release();
  await sleep(20);
  // The wait was given up: nothing takes the lock later and keeps it.
  const free = await navigator.locks.request('tegami-follow:main', { ifAvailable: true }, (lock) => !!lock);
  assert.deepEqual(sent, ['x']);
  assert.equal(free, true);
});

test('sending goes on when a read never returns, without what was cancelled', async () => {
  const t = screenTab(disk(), [item('x'), item('y')], [message('x'), message('y')], short);
  t.peek = never;
  void t.take(notice({ gone: ['x'], cancelled: ['x'] }));
  t.flush();
  await sleep(300);
  assert.deepEqual(t.sent, ['y']);
});

test('a cancelled message leaves the screen when this device cannot be read', async () => {
  const t = screenTab(disk(), [item('x'), item('y')], [message('x'), message('y')]);
  t.peek = async () => {
    throw new Error('cannot read');
  };
  await t.take(notice({ gone: ['x'], cancelled: ['x'] }));
  assert.deepEqual(t.outbox.current.map((o) => o.id), ['y']);
  assert.deepEqual(t.rows.map((m) => m.id), ['y']);
  assert.equal(t.writes, 0);
});

test('sending goes on when a write is never done', async () => {
  const t = screenTab(disk(), [item('x')], [message('x')], short);
  t.written = never;
  void t.take(added('x'));
  t.flush();
  await sleep(600) // the entry is judged twice over, then let go;
  assert.deepEqual(t.sent, ['x']);
});

test('a job that ends after its time was up is not counted twice', async () => {
  let flushes = 0;
  const queue = O.noticeQueue(() => flushes++, 40);
  void queue.add(notice({}), () => sleep(60));
  void queue.add(notice({}), never);
  await sleep(70);
  assert.equal(queue.hold(), true);
  await sleep(100);
  assert.equal(queue.hold(), false);
  assert.equal(flushes, 1);
});

// ---------- a send that runs before the notice is here ----------

test('a message cancelled in another tab is not sent though its notice has not arrived', async () => {
  const shared = disk([item('x'), item('y')], [message('x'), message('y')]);
  const t = screenTab(shared, [item('x'), item('y')], [message('x'), message('y')]);
  Object.assign(shared, disk([item('y')], [message('y')])); // cancelled there while this one was offline
  await t.flush();
  assert.deepEqual(t.sent, ['y']); // the others do not wait
  await sleep(100);
  await t.take(notice({ gone: ['x'], cancelled: ['x'] })); // within the wait
  await sleep(500);
  assert.deepEqual(t.sent, ['y']);
  assert.deepEqual(t.rows.map((m) => m.id), ['y']);
});

// What another tab left on the device without a word of it reaching this one, and what this one then does.
async function missed(there, box = [item('x')], rows = [message('x')]) {
  const shared = disk(box, rows);
  const t = screenTab(shared, [...box], [...rows], short);
  for (const key of Object.keys(shared)) delete shared[key];
  Object.assign(shared, there);
  await t.flush();
  await sleep(10);
  assert.deepEqual(t.sent, []);
  await sleep(300);
  await t.flush();
  await sleep(20);
  return { t, shared, stored: () => JSON.parse(shared.outbox).map((o) => o.id), shown: () => t.rows.map((m) => [m.id, m.pending]) };
}

test('an entry another tab saved an older list over is written back and sent once', async () => {
  const r = await missed(disk([], [message('x')]));
  assert.deepEqual(r.t.sent, ['x']);
  assert.deepEqual(r.stored(), ['x']);
});

test('one that another tab stored again is sent as it is', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk());
  await t.flush();
  Object.assign(shared, disk([item('x')], [message('x')]));
  await sleep(300);
  assert.deepEqual(t.sent, ['x']);
});

test('one deleted or cleared in another tab is not sent', async () => {
  for (const extra of [{ deleted: '["x"]' }, { cleared: '{"friend":2}' }]) {
    const r = await missed({ ...disk(), ...extra });
    assert.deepEqual(r.t.sent, []);
    assert.deepEqual(r.t.outbox.current, []);
    assert.deepEqual(r.shown(), []);
    assert.deepEqual(r.stored(), []);
  }
});

test('one another tab sent is shown as sent, and not sent again', async () => {
  const r = await missed(disk([], [{ ...message('x'), pending: undefined }]));
  assert.deepEqual(r.t.sent, []);
  assert.deepEqual(r.t.outbox.current, []);
  assert.deepEqual(r.shown(), [['x', undefined]]);
});

test('one with nothing left of it on the device is sent only when the person asks', async () => {
  const r = await missed(disk());
  assert.deepEqual(r.t.sent, []);
  assert.deepEqual(r.shown(), [['x', 'unsent']]);
  // Read again from the device: still not sent, and not looking sent.
  const again = screenTab(r.shared, JSON.parse(r.shared.outbox), JSON.parse(r.shared.messages), short);
  await again.take(opening('x'));
  await again.flush();
  assert.deepEqual(again.sent, []);
  assert.deepEqual(again.rows.map((m) => [m.id, m.pending]), [['x', 'unsent']]);
  assert.deepEqual(again.outbox.current.map((o) => o.id), ['x']);
});

test('one with nothing left of it and no bubble either goes', async () => {
  const r = await missed(disk(), [item('x')], []);
  assert.deepEqual(r.t.sent, []);
  assert.deepEqual(r.t.outbox.current, []);
});

test('leaving a group, which has no message, is sent all the same', async () => {
  const leave = { ...item('x'), peer: 'g-1#leave' };
  const r = await missed(disk(), [leave], []);
  assert.deepEqual(r.t.sent, ['x']);
  assert.deepEqual(r.stored(), ['x']);
});

test('what this tab saves during the wait does not bring the missed one back', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk()); // cancelled in a tab that closed
  t.outbox.current = [...t.outbox.current, item('y', 3)];
  t.rows = [...t.rows, message('y', 3)];
  const look = t.peek;
  t.peek = async (name) => {
    const text = await look(name);
    if (name === 'outbox') {
      t.peek = look;
      shared.outbox = JSON.stringify(t.outbox.current); // the save queued before lands just after the look
    }
    return text;
  };
  await t.flush();
  // It stays on the device, marked so that nothing sends it by itself.
  assert.deepEqual(JSON.parse(shared.outbox).map((o) => [o.id, o.ask]), [['x', true], ['y', undefined]]);
  shared.messages = JSON.stringify(t.rows); // the messages are saved whole
  await sleep(300);
  assert.deepEqual(t.sent, ['y']);
});

test('a photo that got its real id elsewhere is not sent under the old one too', async () => {
  const taken = { ...item('r'), was: 'local:1' };
  const r = await missed(disk([taken], [{ ...message('r'), was: 'local:1' }]), [item('local:1')], [message('local:1')]);
  assert.deepEqual(r.t.sent, ['r']);
  assert.deepEqual(r.shown(), [['r', 'unsent']]);
  const gone = await missed(disk([], [{ ...message('r'), pending: undefined, was: 'local:1' }]), [item('local:1')], [message('local:1')]);
  assert.deepEqual(gone.t.sent, []);
  assert.deepEqual(gone.shown(), [['r', undefined]]);
});

test('a cancel told before it is written is not undone by the older records', async () => {
  const shared = disk([item('x'), item('y')], [message('x'), message('y')]);
  const t = screenTab(shared, [item('x'), item('y')], [message('x'), message('y')], short);
  await t.take(notice({ gone: ['x'], cancelled: ['x'] }));
  await t.flush();
  assert.deepEqual(t.sent, ['y']);
  assert.deepEqual(t.rows.map((m) => m.id), ['y']);
});

test('the bubble and entry of a renamed photo stay when this device cannot be read', async () => {
  const t = screenTab(disk(), [item('local:1')], [message('local:1')], short);
  t.peek = async () => {
    throw new Error('cannot read');
  };
  await t.take(notice({ added: ['r'], gone: ['local:1'], cancelled: ['local:1'], items: [{ item: item('r'), message: message('r') }] }));
  assert.deepEqual(t.outbox.current.map((o) => o.id), ['r']);
  assert.deepEqual(t.rows.map((m) => m.id), ['r']);
});

test('one that cannot be judged waits once more, and is then sent', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk());
  await t.flush();
  t.peek = async () => {
    throw new Error('cannot read');
  };
  await sleep(90);
  assert.deepEqual(t.sent, []);
  await sleep(300);
  assert.deepEqual(t.sent, ['x']);
});

test('one that was written back waits again the next time it is missed', async () => {
  const r = await missed(disk([], [message('x')]));
  r.t.sent.length = 0;
  Object.assign(r.shared, disk([], [{ ...message('x'), pending: undefined }])); // sent elsewhere later on
  await r.t.flush();
  await sleep(10);
  assert.deepEqual(r.t.sent, []);
  await sleep(300);
  assert.deepEqual(r.t.outbox.current, []);
});

test('the wait ends in a tab whose timers run far apart', async () => {
  const over = [];
  const wait = O.unseenWait((ids) => over.push(...ids), () => false, 20);
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => real(fn, ms + 80); // as a tab in the background
  try {
    wait.add(['x'].map((id) => ({ id, before: 'none' })));
    await new Promise((r) => real(r, 800));
  } finally {
    globalThis.setTimeout = real;
    wait.close();
  }
  assert.equal(over.length, 1);
});

test('an entry waits once, and the wait starts again for a tab that was stopped', async () => {
  const over = [];
  const wait = O.unseenWait((got) => over.push(...got.map((w) => w.id ?? w)), () => false, 50);
  const one = (id) => [{ id, before: 'pending' }];
  wait.add(one('x'));
  await sleep(10);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); // the tab stands still past the whole wait
  await sleep(80);
  assert.deepEqual(over, []);
  assert.equal(wait.held.has('x'), true);
  await sleep(300);
  assert.deepEqual(over, ['x']);
  assert.equal(wait.held.has('x'), true); // until it is judged
  wait.release(['x']);
  wait.add(one('x'));
  assert.equal(wait.held.has('x'), false);
  wait.add(one('y'));
  wait.close();
  await sleep(250);
  assert.deepEqual(over, ['x']);
});

test('an entry not yet written is sent, and so is everything when the device cannot be read', async () => {
  const t = screenTab(disk(), [item('x')], [message('x')]);
  t.stored.clear(); // never seen written
  await t.flush();
  await sleep(50);
  assert.deepEqual(t.sent, ['x']);
  const u = screenTab(disk(), [item('y')], [message('y')], { look: 30 });
  u.peek = never;
  void u.flush();
  await sleep(150);
  assert.deepEqual(u.sent, ['y']);
  const v = screenTab(disk(), [item('z')], [message('z')]);
  v.peek = async () => {
    throw new Error('cannot read');
  };
  await v.flush();
  assert.deepEqual(v.sent, ['z']);
});

test('what was loaded stays when this device could not write it', async () => {
  // The writes failed: the stored outbox does not have the entry this screen read.
  const t = screenTab(disk(), [item('x')], [message('x')], short);
  t.written = async () => false;
  await t.take(opening('x'));
  assert.deepEqual(t.outbox.current.map((o) => o.id), ['x']);
  assert.deepEqual(t.rows.map((m) => [m.id, m.pending]), [['x', 'unsent']]);
});

// ---------- between the reading of a screen and its being ready ----------

test('a cancel told while a screen loads is taken once it is ready', async () => {
  const shared = disk([item('x'), item('y')], [message('x'), message('y')]);
  const inbox = O.collectNotices(); // before the screen reads the device
  const t = screenTab(shared, [item('x'), item('y')], [message('x'), message('y')]);
  Object.assign(shared, disk([item('y')], [message('y')])); // cancelled in another tab
  const other = new BroadcastChannel('tegami-outbox');
  other.postMessage(notice({ gone: ['x'], cancelled: ['x'] }));
  await sleep(100);
  const detach = inbox.take(t.take);
  await sleep(100);
  // Something new is written, and sent.
  t.keep([...t.outbox.current, item('z')]);
  t.flush();
  await sleep(100);
  detach();
  inbox.close();
  other.close();
  assert.deepEqual(t.sent, ['y', 'z']);
  assert.deepEqual(JSON.parse(shared.outbox).map((o) => o.id), ['y', 'z']);
});

test('what was collected for a screen that closed is dropped', async () => {
  const inbox = O.collectNotices();
  const other = new BroadcastChannel('tegami-outbox');
  other.postMessage(notice({ gone: ['x'], cancelled: ['x'] }));
  await sleep(100);
  inbox.close();
  const got = [];
  inbox.take((n) => got.push(n))();
  other.postMessage(notice({ gone: ['y'], cancelled: ['y'] }));
  await sleep(100);
  other.close();
  assert.deepEqual(got, []);
});

test('the same rows in another order compare as the same, and a changed one does not', () => {
  const a = [item('x'), item('y')];
  const turned = [...a].reverse().map((o) => Object.fromEntries(Object.entries(o).reverse()));
  assert.equal(O.sameRows(a, turned), true);
  assert.equal(O.sameRows(a, [item('x'), item('z')]), false);
  assert.equal(O.sameRows(a, [item('x'), { ...item('y'), at: 1 }]), false);
  assert.equal(O.sameRows(a, [item('x')]), false);
  assert.equal(O.sameRows([item('x'), item('x')], [item('x'), item('x')]), false); // doubled ids are written again
});

// ---------- what can be asked about, what waits, and what a retry undoes ----------

test('a change to a group that is missed is not held for asking, and goes', async () => {
  const line = { ...message('x'), notice: true };
  const r = await missed(disk(), [{ ...item('x'), peer: 'g-1' }], [{ ...line, peer: 'g-1' }]);
  assert.deepEqual(r.t.outbox.current.map((o) => [o.id, o.ask]), [['x', undefined]]);
  assert.deepEqual(r.t.sent, ['x']);
});

test('sending goes on when one that is waited for cannot be written', async () => {
  const shared = disk([item('x'), item('y')], [message('x'), message('y')]);
  const t = screenTab(shared, [item('x'), item('y')], [message('x'), message('y')], short);
  Object.assign(shared, disk([item('y')], [message('y')]));
  t.written = never;
  void t.flush();
  await sleep(50);
  assert.deepEqual(t.sent, ['y']);
});

test('a try that never ends does not hold back the round after its time', async () => {
  const tried = [];
  const late = { ids: new Set(), over: () => tried.push('over'), ms: 30 };
  let finish;
  const attempt = (o) => (tried.push(o.id), o.id === 'x' ? new Promise((res) => (finish = res)) : Promise.resolve('sent'));
  let done = false;
  void O.sendRound(() => [item('x'), item('y')], () => late.ids, attempt, () => {}, late).then(() => (done = true));
  await sleep(150);
  assert.equal(done, true);
  assert.deepEqual(tried, ['x', 'y']);
  assert.deepEqual([...late.ids], ['x']);
  finish?.('sent');
  await sleep(20);
  assert.deepEqual([...late.ids], []);
  assert.deepEqual(tried, ['x', 'y', 'over']);
});

test('one waited for stays stored, as to be asked about, while other things are saved', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk([], [message('x')]));
  await t.flush();
  t.rows = [...t.rows, message('y', 3)];
  t.keep([...t.outbox.current, item('y', 3)]);
  // The tab is closed here: this is what the next one reads.
  assert.deepEqual(JSON.parse(shared.outbox).map((o) => [o.id, o.ask]), [['x', true], ['y', undefined]]);
  assert.equal(t.outbox.current[0].ask, undefined);
  t.wait.close();
});

test('the mark written while waiting does not stop this tab from sending it', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk([], [message('x')]));
  await t.flush();
  // A notice about something else is taken in during the wait, and reads the mark.
  await t.take(added('z'));
  assert.equal(t.outbox.current.find((o) => o.id === 'x').ask, undefined);
  await sleep(300);
  assert.equal(t.sent.includes('x'), true);
  assert.equal(JSON.parse(shared.outbox).find((o) => o.id === 'x')?.ask, undefined);
});

test('a tab with an older copy does not send what is stored as to be asked about, until told it is live', async () => {
  const shared = disk([{ ...item('x'), ask: true }], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  await t.flush();
  assert.deepEqual(t.sent, []);
  assert.equal(t.outbox.current[0].ask, true);
  assert.equal(t.rows[0].pending, 'unsent');
  // The tab that waited for it judged it live.
  shared.outbox = JSON.stringify([item('x')]);
  await t.take(added('x'));
  await t.flush();
  assert.deepEqual(t.sent, ['x']);
  t.wait.close();
});

test('one retried here is sent although an older copy stored it as asked again', async () => {
  const shared = disk([{ ...item('x'), ask: true }], [message('x')]);
  const t = screenTab(shared, [{ ...item('x'), ask: true }], [message('x')], short);
  t.retry('x');
  shared.outbox = JSON.stringify([{ ...item('x'), ask: true }]); // another tab saves its older list
  await t.take(added('z'));
  await t.flush();
  assert.equal(t.sent.includes('x'), true);
  assert.equal(t.outbox.current.find((o) => o.id === 'x').ask, undefined);
  t.wait.close();
});

test('one asked to be sent again during its wait is not marked as to be asked about after it', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk());
  await t.flush();
  assert.equal(t.wait.held.has('x'), true);
  t.retry('x'); // pressed while it waits
  await sleep(600);
  assert.equal(t.outbox.current[0].ask, undefined);
  assert.equal(t.sent.includes('x'), true);
  t.wait.close();
});

test('a retry in another tab takes the mark off here too', async () => {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [{ ...item('x'), ask: true }], [message('x')], short);
  shared.outbox = JSON.stringify([{ ...item('x'), ask: true }]); // as a third tab saved it since
  await t.take(added('x'));
  await t.flush();
  assert.deepEqual(t.sent, ['x']);
  assert.equal(JSON.parse(shared.outbox)[0].ask, undefined);
  t.wait.close();
});

test('an older copy in a third tab is marked by word of the judgement, before it saves or sends', async () => {
  const shared = disk([item('x')], [message('x')]);
  const a = screenTab(shared, [item('x')], [message('x')], short);
  const c = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk());
  await a.flush();
  await sleep(600);
  assert.deepEqual(a.outbox.current.map((o) => [o.id, o.ask]), [['x', true]]);
  assert.deepEqual(a.word?.added, ['x']);
  await c.take(a.word);
  // It writes a message of its own.
  c.rows = [...c.rows, message('y', 3)];
  c.keep([...c.outbox.current, item('y', 3)]);
  await c.flush();
  assert.deepEqual(c.sent, ['y']);
  assert.deepEqual(JSON.parse(shared.outbox).map((o) => [o.id, o.ask]), [['x', true], ['y', undefined]]);
  a.wait.close();
  c.wait.close();
});

test("a try past its time that ends as 'later' waits its turn", async () => {
  const ids = new Set();
  let over = 0;
  let free;
  const attempt = () => new Promise((res) => setTimeout(res, 30, 'later'));
  await O.sendRound(() => [item('x')], () => ids, attempt, () => {}, { ids, ms: 5, over: () => over++, rest: (id, f) => (free = f) });
  await sleep(80);
  assert.deepEqual([[...ids], over], [['x'], 0]);
  free();
  assert.deepEqual([[...ids], over], [[], 1]);
});

test('a try past its time that ends any other way is let go at once', async () => {
  const ids = new Set();
  let over = 0;
  const attempt = () => new Promise((res) => setTimeout(res, 30, 'sent'));
  await O.sendRound(() => [item('x')], () => ids, attempt, () => {}, { ids, ms: 5, over: () => over++, rest: () => assert.fail('rest') });
  await sleep(80);
  assert.deepEqual([[...ids], over], [[], 1]);
});

// The rests, on a clock that moves only when `tick` is called.
function resting(ids, body) {
  const real = [globalThis.setTimeout, globalThis.clearTimeout];
  let now = 0;
  const due = new Map();
  let next = 0;
  globalThis.setTimeout = (fn, ms) => (due.set(++next, [now + ms, fn]), next);
  globalThis.clearTimeout = (n) => due.delete(n);
  const tick = (ms) => {
    now += ms;
    for (const [n, [at, fn]] of due) if (at <= now) due.delete(n), fn();
  };
  try {
    const marked = [];
    const freed = [];
    const rests = O.lateRests((id) => ids.has(id), (id) => marked.push(id));
    body({ tick, marked, freed, rests, rest: (id) => rests.rest(id, () => freed.push(id)) });
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout] = real;
  }
}

test('an entry another tab already sent is not marked, and does not wait', () =>
  resting(new Set(), (r) => {
    r.rest('x');
    assert.deepEqual([r.marked, r.freed], [[], ['x']]);
  }));

test('each entry waits longer each time its late try ends as later', () =>
  resting(new Set(['x', 'y']), (r) => {
    for (const n of [1, 2, 3]) {
      r.freed.length = 0;
      r.rest('x');
      r.tick(O.backoff(n) - 1);
      assert.deepEqual(r.freed, [], `try ${n}`);
      r.tick(1);
      assert.deepEqual(r.freed, ['x'], `try ${n}`);
    }
    // Another entry has its own count.
    r.freed.length = 0;
    r.rest('y');
    r.tick(O.backoff(1));
    assert.deepEqual(r.freed, ['y']);
  }));

test('asking to send again ends the wait and starts the count again', () =>
  resting(new Set(['x']), (r) => {
    r.rest('x');
    r.tick(O.backoff(1));
    r.rest('x');
    r.freed.length = 0;
    r.rests.now();
    assert.deepEqual(r.freed, ['x']);
    r.freed.length = 0;
    r.rest('x');
    r.tick(O.backoff(1));
    assert.deepEqual(r.freed, ['x']);
  }));

// A tab that misses `x`, while another stores `z` between its look and its writing back.
async function storedMeanwhile(reads) {
  const shared = disk([item('x')], [message('x')]);
  const t = screenTab(shared, [item('x')], [message('x')], short);
  Object.assign(shared, disk([], [message('x')]));
  let looked = 0;
  t.peekRows = async () => async () => {
    Object.assign(shared, disk([item('z', 3)], [message('x'), message('z', 3)]));
    return shared.messages;
  };
  const peek = t.peek;
  t.peek = async (name) => {
    if (name === 'outbox' && ++looked > 1) await reads();
    return peek(name);
  };
  await t.flush();
  t.wait.close();
  return JSON.parse(shared.outbox).map((o) => o.id);
}

test('what another tab stored since the look is kept when the held ones are written back', async () => {
  assert.deepEqual(await storedMeanwhile(async () => {}), ['x', 'z']);
});

test('nothing is written back when the stored outbox cannot be read again', async () => {
  assert.deepEqual(await storedMeanwhile(async () => { throw new Error('read'); }), ['z']);
});

// ---------- a send left behind that cannot be written at once ----------

/** `fn` with no record taken by the storage. */
async function full(fn) {
  const set = localStorage.setItem;
  localStorage.setItem = () => {
    throw new Error('full');
  };
  try {
    return await fn();
  } finally {
    localStorage.setItem = set;
  }
}

test('a send left behind that could not be written is written once it can be', async () => {
  const held = await started('dd000001');
  await A.flushAtRest();
  await open('bb000001', OTHER);
  await full(() => O.leaveSend(held, item('local:1'), message('local:1')));
  await sleep(2600);
  await open('dd000001', SECRET);
  assert.deepEqual(ids('messages'), ['old', 'local:1']);
  assert.deepEqual(ids('outbox'), ['local:1']);
});

test('one not written yet goes to the screen of its account when that is opened', async () => {
  const held = await started('dd000002');
  await A.flushAtRest();
  await open('bb000001', OTHER);
  await full(() => O.leaveSend(held, item('local:1'), message('local:1')));
  await open('dd000002', SECRET);
  const got = [];
  O.receiveLateSends('dd000002', (i) => got.push(i.id) > 0)();
  assert.deepEqual(got, ['local:1']);
});

test('one that ends while its account is being opened is on the device before a screen takes it', async () => {
  const held = await started('dd000003');
  await A.flushAtRest();
  await open('bb000001', OTHER);
  A.closeAtRest();
  setStorageAccount('dd000003');
  const opened = A.openAtRest('dd000003', SECRET);
  await O.leaveSend(held, item('local:1'), message('local:1'));
  await opened;
  await open('bb000001', OTHER); // closed again with no screen
  await open('dd000003', SECRET);
  assert.deepEqual(ids('messages'), ['old', 'local:1']);
  assert.deepEqual(ids('outbox'), ['local:1']);
});

test('a photo that could not be kept is tried again before anything is added', async () => {
  const held = await started('dd000004');
  await A.flushAtRest();
  await open('bb000001', OTHER);
  let tries = 0;
  await O.leaveSend(held, item('local:1'), message('local:1'), async () => {
    if (!tries++) throw new Error('full');
  });
  await sleep(2600);
  assert.equal(tries, 2);
  await open('dd000004', SECRET);
  assert.deepEqual(ids('outbox'), ['local:1']);
});

test('nothing is tried again for a removed account', async () => {
  const held = await started('dd000005');
  await A.flushAtRest();
  await open('bb000001', OTHER);
  await full(() => O.leaveSend(held, item('local:1'), message('local:1')));
  await A.forgetAccountRecords('dd000005');
  await sleep(2600);
  assert.deepEqual([...store.keys()].filter((key) => key.includes('dd000005')), []);
});

await chain;
A.closeAtRest();

// ---------- entries cancelled ----------

/** A screenTab that reads the marks (`marks`) as the screen does. */
function markedTab(marks, ...args) {
  const t = screenTab(...args);
  t.cancelled = (list) => O.cancelledOf(list, async (wanted) => new Set(wanted.filter((id) => marks.has(id))));
  return t;
}

test('a marked entry that a tab saved again, or was told of late, is not shown or sent', async () => {
  const marks = new Set(['x']);
  const t = markedTab(marks, disk([item('x'), item('y')], [message('x'), message('y')]), [item('x'), item('y')], [message('x'), message('y')]);
  await t.take(opening('x', 'y'));
  assert.deepEqual(t.outbox.current.map((o) => o.id), ['y']);
  assert.deepEqual(t.rows.map((m) => m.id), ['y']);
  await t.take(added('x'));
  await t.flush();
  assert.deepEqual(t.sent, ['y']);
});

test('a photo is known by the id it had before; marks that cannot be read in time stop nothing', async () => {
  const list = [{ id: 'new', was: 'local:1' }, { id: 'other' }];
  assert.deepEqual([...(await O.cancelledOf(list, async () => new Set(['local:1'])))], ['new']);
  assert.deepEqual([...(await O.cancelledOf(list, never, 20))], []);
  assert.deepEqual([...(await O.cancelledOf(list, async () => Promise.reject(new Error('read'))))], []);
});

test('a mark is one record each, is read back after opening again, and can be taken away', async () => {
  await open('cc000001', SECRET);
  A.markCancelled(['x']);
  A.markCancelled(['y']);
  assert.deepEqual([...(await A.cancelledStored(['x', 'y', 'z']))], ['x', 'y']);
  assert.equal([...store.keys()].filter((key) => key.includes('cc000001.cancelled:')).length, 2);
  await open('bb000001', OTHER);
  assert.deepEqual([...(await A.cancelledStored(['x']))], []);
  await open('cc000001', SECRET);
  assert.equal(A.cancelledHere('x'), true);
  A.unmarkCancelled(['x']); // asked for again
  assert.deepEqual([...(await A.cancelledStored(['x', 'y']))], ['y']);
  assert.equal(A.cancelledHere('x'), false);
});

test('a mark another tab wrote or took away is read from the device', async () => {
  await open('cc000002', SECRET);
  A.markCancelled(['x']);
  await A.flushAtRest();
  const name = [...store.keys()].find((key) => key.includes('cc000002.cancelled:x'));
  const record = store.get(name);
  A.unmarkCancelled(['x']);
  await A.flushAtRest();
  assert.equal(store.has(name), false);
  store.set(name, record); // the other tab
  assert.deepEqual([...(await A.cancelledStored(['x']))], ['x']);
  store.delete(name);
  assert.deepEqual([...(await A.cancelledStored(['x']))], []);
});

test('a mark that could not be written still holds in this tab', async () => {
  await open('cc000003', SECRET);
  const set = localStorage.setItem;
  localStorage.setItem = () => {
    throw new Error('full');
  };
  try {
    A.markCancelled(['x']);
    assert.deepEqual([...(await A.cancelledStored(['x']))], ['x']);
  } finally {
    localStorage.setItem = set;
  }
});

test('marks older than 30 days go at the start, and all go with the account', async () => {
  await open('cc000004', SECRET);
  const now = Date.now;
  Date.now = () => now() - 31 * 24 * 3600_000;
  A.markCancelled(['old']);
  Date.now = now;
  A.markCancelled(['fresh']);
  await A.flushAtRest();
  await open('bb000001', OTHER);
  await open('cc000004', SECRET);
  await A.flushAtRest();
  const left = () => [...store.keys()].filter((key) => key.includes('cc000004.cancelled:'));
  assert.deepEqual(left().map((key) => key.split('cancelled:')[1]), ['fresh']);
  A.closeAtRest();
  await A.forgetAccountRecords('cc000004');
  assert.deepEqual(left(), []);
});

test('without Web Locks the marks are still read', async () => {
  const locks = navigator.locks;
  Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: undefined });
  try {
    const turn = await O.holdLock('tegami-follow:main', false, 2000);
    await open('cc000005', SECRET);
    A.markCancelled(['x']);
    assert.deepEqual([...(await O.cancelledOf([item('x'), item('y')], A.cancelledStored))], ['x']);
    await turn();
  } finally {
    Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: locks });
  }
});
