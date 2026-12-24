// Unit tests for reading the mailbox (src/lib/inbox-read.ts and catch-up.ts), with the real pool of
// nostr-tools and a small relay of this file on a port of its own choosing.
// Run:  node test/inbox-read.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import WebSocket, { WebSocketServer } from 'ws';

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
const note = (at, n) => finalizeEvent({ kind: 1059, created_at: at, tags: [['p', 'me']], content: `${n}` }, author);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

/** `refuse` returns why a REQ is refused; `size` is how many envelopes one answer holds; `silent` answers nothing. */
async function relay() {
  const r = { events: [], size: 2, refuse: null, silent: false, slow: false, untilId: false, asked: [], connections: 0, stall: null, live: [], hang: false };
  // With `hang`, the handshake of a new connection is never answered.
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_info, done) => void (r.hang || done(true)) });
  await new Promise((ok) => server.on('listening', ok));
  server.on('connection', (ws) => {
    r.connections++;
    // With `stall`, each connection lets `after` envelopes through and then nothing for `ms` (0: for good).
    // What was held back then follows at once, and the count begins again.
    let passed = 0;
    let held = null;
    const through = (m) => {
      if (held) return held.push(m);
      if (ws.readyState !== 1) return;
      ws.send(m);
      if (!r.stall || !m.startsWith('["EVENT"') || ++passed < r.stall.after) return;
      held = [];
      if (r.stall.ms)
        setTimeout(() => {
          const rest = held;
          held = null;
          passed = 0;
          if (ws.readyState === 1) rest.forEach((x) => ws.send(x));
        }, r.stall.ms);
    };
    ws.on('message', (raw) => {
      const [type, id, f] = JSON.parse(String(raw));
      if (type !== 'REQ') return;
      r.asked.push(f);
      if (r.silent) return;
      const why = r.refuse?.(f);
      if (why) return through(JSON.stringify(['CLOSED', id, why]));
      r.live.push({ ws, f, send: (e) => through(JSON.stringify(['EVENT', id, e])) });
      // With `pace`, one envelope at a time, in one line for the whole connection.
      const send = (m) => {
        if (!r.pace) return through(m);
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
  /** A new envelope: stored, and passed on to every subscription that is open. */
  r.push = (e) => {
    r.events.push(e);
    for (const l of r.live) if (l.ws.readyState === 1 && l.f.until === undefined) l.send(e);
  };
  r.drop = () => {
    for (const c of server.clients) c.terminate();
  };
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
  const heard = { answered: [], silent: 0 };
  const ensure = await poolLimit(pool, 300);
  pool.subscribe([url], { kinds: [1059] }, hearFirst({ ms: 300, answered: (head) => heard.answered.push(head), silent: () => heard.silent++ }));
  await new Promise((r) => setTimeout(r, after));
  pool.ensureRelay = ensure;
  return heard;
}

await test('a first answer that never comes: given up once', async (r, pool) => {
  r.silent = true;
  const heard = await first(pool, r.url, 1000);
  assert.deepEqual([heard.answered.length, heard.silent], [0, 1], `answered ${heard.answered.length}, silent ${heard.silent}`);
});

await test('a first answer that stops half way: what arrived counts as a part of it, once', async (r, pool) => {
  r.events = [0, 1, 2].map((i) => note(NOW - 10 * DAY - i * 100, `old${i}`));
  r.size = 3;
  r.slow = true;
  const heard = await first(pool, r.url, 1000);
  assert.deepEqual([heard.answered.map((h) => h.length), heard.silent], [[3], 0], `read on ${heard.answered.length}, silent ${heard.silent}`);
});

await test('closing a subscription stops its clock', async (r, pool) => {
  r.silent = true;
  const { hearFirst } = await import('../src/lib/inbox-read.ts');
  let gaveUp = 0;
  const sub = pool.subscribe([r.url], { kinds: [1059] }, hearFirst({ ms: 200, answered: () => {}, silent: () => gaveUp++ }));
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
      const heard = hearFirst({ ms: 400, answered: (head) => void ask.read(head, page, { stopped: () => false }).then(resolve), silent: giveUp });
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
  // The clock of the device is set back an hour between the two.
  const real = Date.now;
  retry.after(50);
  Date.now = () => real() - 3600_000;
  try {
    retry.after(5000);
    await new Promise((ok) => setTimeout(ok, 200));
  } finally {
    Date.now = real;
    retry.clear();
  }
  assert.equal(ran, 2, 'the later time took the place of the earlier one after the clock was set back');
});

await test('waiting for the inbox: as long as it moves, given up when it stands still', async () => {
  const { whileMoving } = await import('../src/lib/inbox-read.ts');
  let moved = 0;
  const beat = setInterval(() => (moved = Date.now()), 50);
  const work = new Promise((ok) => setTimeout(() => ok('read'), 600));
  assert.equal(await whileMoving(work, () => moved, 200), 'read');
  clearInterval(beat);
  await assert.rejects(whileMoving(new Promise(() => {}), () => moved, 200), /inbox not read/);
  // Something keeps arriving and the work never ends: given up at the limit for the whole wait.
  const busy = setInterval(() => (moved = Date.now()), 50);
  const never = whileMoving(new Promise(() => {}), () => moved, 200, 500).then(() => 'read', (e) => e.message);
  assert.equal(await Promise.race([never, new Promise((ok) => setTimeout(() => ok('still waiting'), 1500))]), 'inbox not read');
  clearInterval(busy);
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

/** The app's own wiring (`inboxWire`) on a pool of its own, with short clocks. */
async function app(r, pool, { ms = 300 } = {}) {
  const { inboxWire, inboxReading } = await import('../src/lib/inbox-read.ts');
  await poolLimit(pool, 60_000);
  const got = new Set();
  const a = { got, synced: 0, held: false, closed: 0 };
  const close = pool.close.bind(pool);
  const wire = inboxWire({
    pool: { subscribe: pool.subscribe.bind(pool), close: (u) => (a.closed++, close(u)) },
    relays: [r.url],
    me: 'me',
    reading: inboxReading(),
    afterThese: (then) => queueMicrotask(then),
    take: (e) => got.add(e.content),
    retryMs: 60_000,
    ms,
    connected: () => {},
    hold: () => (a.held = true),
    synced: () => a.synced++,
    release: () => (a.held = false),
  });
  a.open = wire.open;
  a.dispose = wire.dispose;
  wire.open();
  return a;
}

async function until(ok, ms) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
}

/** 200 envelopes, the newest 150 within the last three days. */
const mailbox = () => Array.from({ length: 200 }, (_, i) => note(NOW - i * (i < 150 ? 1700 : 9000), `m${i}`));

// Passes without any of the changes for a quiet connection too. What it guards: giving up on an answer that
// goes quiet again and again (and taking what arrived as a part of it) still ends with the whole mailbox
// read, the asks released and no more asking.
await test('a line that stops longer than the limit every 48 envelopes: all is read, and asking ends', async (r, pool) => {
  r.events = mailbox();
  r.size = 1000;
  r.stall = { after: 48, ms: 450 };
  const a = await app(r, pool);
  try {
    assert.ok(await until(() => a.got.size === 200 && !a.held, 12_000), `${a.got.size} of 200, held ${a.held}`);
    const asked = r.asked.length;
    await new Promise((ok) => setTimeout(ok, 1500));
    assert.equal(r.asked.length, asked, 'asked again after all was read');
  } finally {
    a.dispose();
  }
});

await test('a line that stops for good half way: the connection is made anew and new envelopes arrive', async (r, pool) => {
  r.events = mailbox();
  r.size = 1000;
  r.stall = { after: 48, ms: 0 };
  const a = await app(r, pool);
  try {
    await new Promise((ok) => setTimeout(ok, 800));
    r.push(note(Math.floor(Date.now() / 1000), 'live'));
    assert.ok(await until(() => a.got.has('live'), 8000), `the new envelope did not arrive (${r.connections} connections)`);
  } finally {
    a.dispose();
  }
});

await test('a first answer of which nothing arrives: the connection is closed and made anew', async (r, pool) => {
  r.silent = true;
  const a = await app(r, pool);
  try {
    assert.ok(await until(() => r.connections >= 2, 6000), `${r.connections} connection(s), ${r.asked.length} asks`);
  } finally {
    a.dispose();
  }
});

/**
 * A pool that only notes: what was subscribed, and how long after the latest subscription the connection was
 * closed. Closing calls no `onclose`, as for a subscription that is not on a connection yet.
 */
function notingPool() {
  const p = { subs: [], waits: [] };
  p.subscribe = (_relays, f, h) => {
    p.subs.push({ f, h, at: performance.now() });
    return { close: () => {} };
  };
  p.close = () => p.waits.push(performance.now() - p.subs.at(-1).at);
  return p;
}

async function wired(pool, ms) {
  const { inboxWire, inboxReading } = await import('../src/lib/inbox-read.ts');
  return inboxWire({
    pool,
    relays: ['x'],
    me: 'me',
    reading: inboxReading(),
    afterThese: (then) => queueMicrotask(then),
    take: () => {},
    retryMs: 60_000,
    ms,
    connected: () => {},
    hold: () => {},
    synced: () => {},
    release: () => {},
  });
}

const about = (waited, ms) => assert.ok(waited > ms * 0.8 && waited < ms * 1.6, `waited ${Math.round(waited)} ms, not ${ms}`);

await test('each time the connection is closed for silence the next wait is longer, up to 4 times', async () => {
  const pool = notingPool();
  const wire = await wired(pool, 200);
  const gaveUp = async (n) => assert.ok(await until(() => pool.waits.length === n, 5000), `gave up ${pool.waits.length} times, not ${n}`);
  const asked = async (n) => assert.ok(await until(() => pool.subs.length === n, 5000), `asked ${pool.subs.length} times, not ${n}`);
  try {
    wire.open();
    await gaveUp(1);
    about(pool.waits[0], 200);
    // The next ask is the wire's own: the first answer comes, the page behind it says nothing.
    await asked(2);
    pool.subs[1].h.onevent({ id: 'a', created_at: NOW - 100 });
    pool.subs[1].h.oneose();
    await asked(3);
    await gaveUp(2);
    about(pool.waits[1], 400);
    pool.subs[1].h.onclose([{ reason: 'closed' }]);
    await asked(4);
    await gaveUp(3);
    about(pool.waits[2], 800);
    await asked(5);
    await gaveUp(4);
    about(pool.waits[3], 800);
    // Read to the end (the first answer and the pages behind it): back to the first wait.
    await asked(6);
    pool.subs[5].h.oneose();
    for (let k = 6; await until(() => pool.subs.length > k, 100); k++) {
      assert.ok(k < 10, 'reading does not end');
      pool.subs[k].h.oneose();
    }
    pool.subs[5].h.onclose([{ reason: 'closed' }]);
    await gaveUp(5);
    about(pool.waits[4], 200);
    // Longer again, and `open` from outside starts over.
    await gaveUp(6);
    about(pool.waits[5], 400);
    wire.open();
    await gaveUp(7);
    about(pool.waits[6], 200);
  } finally {
    wire.dispose();
  }
});

await test('open() while the library is stuck connecting again: asking goes on once the line is back', async (r) => {
  r.events = [note(NOW - 100, 'old')];
  // The `ws` client: it reports a drop as a close only, so the library connects again by itself.
  // A socket given up while connecting reports an error after its listeners are taken off.
  class Socket extends WebSocket {
    constructor(url) {
      super(url);
      this.on('error', () => {});
    }
  }
  const pool = new SimplePool({ enableReconnect: true, websocketImplementation: Socket });
  // The library connects again soon after a drop.
  const ensure = pool.ensureRelay.bind(pool);
  pool.ensureRelay = async (u, o) => Object.assign(await ensure(u, o), { resubscribeBackoff: [300] });
  const a = await app(r, pool);
  try {
    assert.ok(await until(() => a.got.has('old'), 3000), 'nothing read at first');
    r.hang = true;
    r.drop();
    // The library's own reconnect is under way by now; then the app comes back to the screen.
    await until(() => false, 700);
    a.open();
    await until(() => false, 1000);
    r.hang = false;
    r.push(note(Math.floor(Date.now() / 1000), 'new'));
    assert.ok(await until(() => a.got.has('new'), 8000), 'the new envelope did not arrive');
  } finally {
    a.dispose();
    pool.destroy();
  }
});

// After `dispose`, a clock that is still running must leave the connection alone: it may be another account's
// by then. One case for the clock of the first answer, one for the clock of a page.
for (const [which, begin] of [
  ['first answer', async () => {}],
  [
    'page',
    async (pool) => {
      pool.subs[0].h.onevent({ id: 'a', created_at: NOW - 100 });
      pool.subs[0].h.oneose();
      assert.ok(await until(() => pool.subs.length === 2, 1000), 'no page asked for');
    },
  ],
]) {
  await test(`after the account is closed, the clock of a ${which} does not close the connection`, async () => {
    const pool = notingPool();
    const wire = await wired(pool, 200);
    wire.open();
    await begin(pool);
    wire.dispose();
    const asked = pool.subs.length;
    await until(() => false, 600);
    assert.deepEqual([pool.waits.length, pool.subs.length], [0, asked]);
  });
}

/** Pages over a subscription that did not close: what it still sends must not move the place reached. */
await test('an envelope that comes between the end of a page and its opening does not move the place', async (r, pool) => {
  const { inboxWire, inboxReading } = await import('../src/lib/inbox-read.ts');
  const asked = [];
  let n = 0;
  const fake = {
    close: () => {},
    subscribe(_relays, f, h) {
      asked.push(f.until === undefined ? null : NOW - f.until);
      const k = n++;
      queueMicrotask(() => {
        if (k === 0) h.onevent({ id: 'a', created_at: NOW - 100 });
        if (k === 1) h.onevent({ id: 'b', created_at: NOW - 200 });
        h.oneose();
        if (k === 1) setTimeout(() => h.onevent({ id: 'late', created_at: NOW - 2 * DAY }), 5);
      });
      return { close: () => {} };
    },
  };
  const wire = inboxWire({
    pool: fake,
    relays: ['x'],
    me: 'me',
    reading: inboxReading(),
    afterThese: (then) => setTimeout(then, 20),
    take: () => {},
    retryMs: 60_000,
    connected: () => {},
    hold: () => {},
    synced: () => {},
    release: () => {},
  });
  wire.open();
  await new Promise((ok) => setTimeout(ok, 250));
  wire.dispose();
  assert.deepEqual(asked, [null, 100, 200], `asked until (seconds ago): ${asked.join(', ')}`);
});

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
