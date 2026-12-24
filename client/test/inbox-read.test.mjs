// Unit tests for reading the mailbox (src/lib/inbox-read.ts and catch-up.ts), with the real pool of
// nostr-tools and a small relay of this file on a port of its own choosing.
// Run:  node test/inbox-read.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import { WebSocketServer } from 'ws';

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

const author = generateSecretKey();
const note = (at, n) => finalizeEvent({ kind: 1059, created_at: at, tags: [], content: `${n}` }, author);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

/** `refuse` returns why a REQ is refused; `size` is how many envelopes one answer holds; `silent` answers nothing. */
async function relay() {
  const r = { events: [], size: 2, refuse: null, silent: false, slow: false, untilId: false, asked: [] };
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((ok) => server.on('listening', ok));
  server.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const [type, id, f] = JSON.parse(String(raw));
      if (type !== 'REQ') return;
      r.asked.push(f);
      if (r.silent) return;
      const why = r.refuse?.(f);
      if (why) return ws.send(JSON.stringify(['CLOSED', id, why]));
      // With `pace`, one envelope at a time, in one line for the whole connection.
      const send = (m) => {
        if (!r.pace) return ws.send(m);
        ws.line = (ws.line ?? Promise.resolve()).then(
          () => new Promise((ok) => setTimeout(() => ok(ws.readyState === 1 && ws.send(m)), r.pace)),
        );
      };
      r.events
        .filter((e) => (f.since === undefined || e.created_at >= f.since) && (f.until === undefined || e.created_at <= f.until))
        // As relay.tegami.chat: until_id, with until, goes on after that envelope within its second.
        .filter((e) => !(r.untilId && f.until_id && e.created_at === f.until && e.id <= f.until_id))
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
        .slice(0, r.size)
        .forEach((e) => send(JSON.stringify(['EVENT', id, e])));
      // A slow line: the end of the first answer does not come in time.
      if (r.slow && f.until === undefined) return;
      send(JSON.stringify(['EOSE', id]));
    });
  });
  r.url = `ws://127.0.0.1:${server.address().port}`;
  r.close = () => {
    for (const c of server.clients) c.terminate();
    server.close();
  };
  return r;
}

/** One subscription as the app makes it: the first answer, or why there is none. */
async function once(pool, url, filter, got, ms) {
  const { hearAnswer } = await import('../src/lib/inbox-read.ts');
  return new Promise((resolve) => {
    const events = [];
    const heard = hearAnswer({
      ms,
      answered: () => {
        sub.close();
        resolve({ events, closed: null });
      },
      failed: (why) => resolve({ events, closed: why }),
    });
    const sub = pool.subscribe([url], filter, {
      onevent: (e) => {
        events.push({ id: e.id, created_at: e.created_at });
        got.add(e.content);
      },
      ...heard,
    });
  });
}

/** One connection of the app: ask, read the first answer, then the older pages. True when all was read. */
async function connect(reading, pool, url, got) {
  const ask = reading.ask();
  const range = (r) => ({ kinds: [1059], ...r });
  const head = await once(pool, url, range(ask.since === undefined ? {} : { since: ask.since }), got);
  if (head.closed !== null) return false;
  return ask.read(head.events, (r) => once(pool, url, range(r), got), { stopped: () => false, wait: async () => {} });
}

const read = async () => (await import('../src/lib/inbox-read.ts')).inboxReading();
const settled = async (p) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 50))]);

let failed = 0;
async function test(name, fn) {
  const r = await relay();
  const pool = new SimplePool();
  try {
    await fn(r, pool);
    console.log(`  ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${e.message.split('\n')[0]}`);
  } finally {
    pool.close([r.url]);
    r.close();
  }
}

await test('a relay without until_id: envelopes older than a full second are read, and reading ends', async () => {
  const { catchUp } = await import('../src/lib/catch-up.ts');
  const stored = [['a', 100], ['b', 100], ['c', 100], ['d', 100], ['e', 90], ['f', 80]].map(([id, created_at]) => ({ id, created_at }));
  const got = new Set(['a', 'b']);
  let pages = 0;
  await catchUp({
    seen: new Set(got),
    oldest: 100,
    past: true,
    page: async (until) => {
      assert.ok(++pages < 20, 'reading does not end');
      const events = stored.filter((e) => e.created_at <= until).slice(0, 2);
      for (const e of events) got.add(e.id);
      return { events, closed: null };
    },
  });
  assert.deepEqual([...got].sort(), ['a', 'b', 'e', 'f']);
});

await test('the first ask refused: the same range is asked again, old envelopes included', async (r, pool) => {
  r.events = [note(NOW - 10 * DAY, 'old')];
  const reading = await read();
  const got = new Set();
  r.refuse = () => 'rate-limited: slow down';
  assert.equal(await connect(reading, pool, r.url, got), false);
  assert.equal(await settled(reading.whenRead()), false, 'counted as read although refused');
  r.refuse = null;
  assert.equal(await connect(reading, pool, r.url, got), true);
  assert.deepEqual([...got], ['old']);
  assert.equal(await settled(reading.whenRead()), true);
});

await test('a page refused: reading goes on from where it stopped', async (r, pool) => {
  r.events = [0, 1, 2, 3, 4, 5].map((i) => note(NOW - 10 * DAY - i * 100, `old${i}`));
  const reading = await read();
  const got = new Set();
  r.refuse = (f) => (f.until !== undefined && f.until < NOW - 10 * DAY - 50 ? 'error: not now' : null);
  assert.equal(await connect(reading, pool, r.url, got), false);
  assert.equal(await settled(reading.whenRead()), false, 'counted as read although unfinished');
  const before = got.size;
  assert.ok(before >= 2 && before < 6, `read ${before} before the refusal`);
  r.refuse = null;
  r.events.push(note(NOW - 100, 'new'));
  const from = r.asked.length;
  assert.equal(await connect(reading, pool, r.url, got), true);
  assert.equal(got.size, 7);
  assert.ok(
    r.asked.slice(from).some((f) => f.until !== undefined && f.since === undefined && f.until <= NOW - 10 * DAY - 100),
    'did not go on from where it stopped',
  );
});

await test('after all was read, the next connection asks for the last 3 days only', async (r, pool) => {
  const reading = await read();
  assert.equal(await connect(reading, pool, r.url, new Set()), true);
  const from = r.asked.length;
  assert.equal(await connect(reading, pool, r.url, new Set()), true);
  assert.ok(Math.abs(r.asked[from].since - (NOW - 3 * DAY)) < 60, `since ${r.asked[from].since}`);
});

await test('a connection that fails is not an empty mailbox', async (r, pool) => {
  const url = r.url;
  r.close();
  const res = await once(pool, url, { kinds: [1059] }, new Set());
  assert.notEqual(res.closed, null);
});

await test('a relay that says nothing is not an empty mailbox', async (r, pool) => {
  r.silent = true;
  const ensure = pool.ensureRelay.bind(pool);
  pool.ensureRelay = async (u, o) => Object.assign(await ensure(u, o), { baseEoseTimeout: 300 });
  const res = await once(pool, r.url, { kinds: [1059] }, new Set(), 200);
  assert.equal(res.closed, 'no answer');
});

await test('a relay with until_id: a second that holds more than one answer is read whole', async (r, pool) => {
  const second = NOW - 10 * DAY;
  r.untilId = true;
  r.events = [0, 1, 2, 3, 4].map((i) => note(second, `same${i}`)).concat(note(second - 100, 'older'));
  const got = new Set();
  assert.equal(await connect(await read(), pool, r.url, got), true);
  assert.equal(got.size, 6, `read ${got.size} of 6`);
});

await test('a relay with until_id: reading stopped inside a second goes on inside it', async (r, pool) => {
  const second = NOW - 10 * DAY;
  r.untilId = true;
  r.events = [0, 1, 2, 3, 4, 5].map((i) => note(second, `same${i}`));
  let pages = 0;
  r.refuse = (f) => (f.until !== undefined && ++pages > 1 ? 'error: not now' : null);
  const reading = await read();
  const got = new Set();
  assert.equal(await connect(reading, pool, r.url, got), false);
  assert.equal(got.size, 4, `read ${got.size} before the refusal`);
  r.refuse = null;
  assert.equal(await connect(reading, pool, r.url, got), true);
  assert.equal(got.size, 6, `read ${got.size} of 6`);
});

/**
 * The pool's time limit as the app sets it: far behind ours. Before it had its own name it was ours, `ms`.
 * Returns the function it replaces.
 */
async function poolLimit(pool, ms) {
  const { POOL_ANSWER_MS } = await import('../src/lib/inbox-read.ts');
  const ensure = pool.ensureRelay.bind(pool);
  pool.ensureRelay = async (u, o) => Object.assign(await ensure(u, o), { baseEoseTimeout: POOL_ANSWER_MS ? 60_000 : ms });
  return ensure;
}

/** The app's own subscription: what `hearFirst` calls, after `after` ms of waiting. */
async function first(pool, url, after = 700) {
  const { hearFirst } = await import('../src/lib/inbox-read.ts');
  const heard = { answered: [], again: 0 };
  const ensure = await poolLimit(pool, 300);
  pool.subscribe([url], { kinds: [1059] }, hearFirst({ ms: 300, answered: (head) => heard.answered.push(head), silent: () => heard.again++, again: () => heard.again++ }));
  await new Promise((r) => setTimeout(r, after));
  pool.ensureRelay = ensure;
  return heard;
}

await test('a first answer that never comes: given up once, asked once more', async (r, pool) => {
  r.silent = true;
  const heard = await first(pool, r.url, 1000);
  assert.deepEqual([heard.answered.length, heard.again], [0, 1], `answered ${heard.answered.length}, asked again ${heard.again}`);
});

await test('an answer that stops half way: the subscription is closed once and asked once more', async (r, pool) => {
  r.events = [0, 1, 2].map((i) => note(NOW - 10 * DAY - i * 100, `old${i}`));
  r.size = 3;
  r.slow = true;
  const heard = await first(pool, r.url, 1000);
  assert.deepEqual([heard.answered.length, heard.again], [0, 1], `read on ${heard.answered.length}, asked again ${heard.again}`);
});

await test('closing a subscription stops its clock', async (r, pool) => {
  r.silent = true;
  const { hearFirst } = await import('../src/lib/inbox-read.ts');
  let gaveUp = 0;
  const sub = pool.subscribe([r.url], { kinds: [1059] }, hearFirst({ ms: 200, answered: () => {}, silent: () => gaveUp++, again: () => gaveUp++ }));
  await new Promise((ok) => setTimeout(ok, 50));
  sub.close();
  await new Promise((ok) => setTimeout(ok, 400));
  assert.equal(gaveUp, 0);
});

await test('a slow line that keeps delivering: the whole mailbox is read and the reading ends', async (r, pool) => {
  // One line for all subscriptions of the connection, one envelope every 20 ms: 100 take 2 s, and the
  // silence limit is 400 ms. What the relay has queued goes out before anything asked for later.
  const { hearAnswer, hearFirst } = await import('../src/lib/inbox-read.ts');
  r.events = Array.from({ length: 100 }, (_, i) => note(NOW - 10 * DAY - i * 100, `old${i}`));
  r.size = 1000;
  r.pace = 20;
  await poolLimit(pool, 400);
  const reading = await read();
  const got = new Set();
  const connectOnce = () =>
    new Promise((resolve) => {
      const ask = reading.ask();
      const page = (range) =>
        new Promise((answer) => {
          const events = [];
          const heard = hearAnswer({
            ms: 400,
            answered: () => (q.close(), answer({ events: events.slice(), closed: null })),
            failed: (why, late) => {
              if (late) q.close();
              answer(late && events.length ? { events: events.slice(), closed: null, partial: true } : { events: [], closed: why });
            },
          });
          const q = pool.subscribe([r.url], { kinds: [1059], ...range }, {
            ...heard,
            onevent: (e) => (events.push({ id: e.id, created_at: e.created_at }), got.add(e.id), heard.beat?.()),
          });
        });
      const giveUp = () => (sub.close(), resolve(false));
      const heard = hearFirst({ ms: 400, answered: (head) => void ask.read(head, page, { stopped: () => false }).then(resolve), silent: giveUp, again: giveUp });
      const sub = pool.subscribe([r.url], { kinds: [1059] }, { ...heard, onevent: (e) => (got.add(e.id), heard.onevent(e)) });
    });
  const until = Date.now() + 8000;
  let all = false;
  while (!all && Date.now() < until) {
    all = await Promise.race([connectOnce(), new Promise((ok) => setTimeout(() => ok(false), until - Date.now()))]);
    if (!all) await new Promise((ok) => setTimeout(ok, 500));
  }
  assert.equal(all, true, `not read to the end in 8 s (${got.size} of 100 arrived)`);
  assert.equal(got.size, 100);
});

await test('of two times to ask again, the earlier one stands', async () => {
  const { earliestTimer } = await import('../src/lib/inbox-read.ts');
  let ran = 0;
  const retry = earliestTimer(() => ran++);
  retry.after(50); // the subscription closed
  retry.after(5000); // then the page that was waiting on it
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(ran, 1, 'the later time took the place of the earlier one');
  retry.after(50);
  retry.clear();
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(ran, 1);
});

await test('waiting for the inbox: as long as it moves, given up when it stands still', async () => {
  const { whileMoving } = await import('../src/lib/inbox-read.ts');
  let moved = 0;
  const beat = setInterval(() => (moved = Date.now()), 50);
  const work = new Promise((ok) => setTimeout(() => ok('read'), 600));
  assert.equal(await whileMoving(work, () => moved, 200), 'read');
  clearInterval(beat);
  await assert.rejects(whileMoving(new Promise(() => {}), () => moved, 200), /inbox not read/);
});

await test('a page cut off with nothing new in it is not the end', async () => {
  const { catchUp } = await import('../src/lib/catch-up.ts');
  let ended = false;
  await catchUp({
    seen: new Set(['b']),
    oldest: 100,
    past: true,
    onEnd: () => (ended = true),
    page: async (until) => ({ events: until === 100 ? [{ id: 'b', created_at: 100 }] : [], closed: null, partial: true }),
  });
  assert.equal(ended, false, 'counted as read to the end');
});

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
