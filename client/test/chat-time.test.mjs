// Unit tests for the time, the dates and the runs of a chat (src/lib/chat-time.ts) and the scroll
// state that decides when the floating date shows (src/lib/chat-scroll.ts).
// Run:  node test/chat-time.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const T = await import('../src/lib/chat-time.ts');
const S = await import('../src/lib/chat-scroll.ts');
const { clockText, dayKey, dayLabel, chatRuns, spaceAbove, msToMidnight } = T;

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok ${passed} ${name}`);
}
// Local time, whatever zone the test runs in.
const at = (y, mo, d, h = 12, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime() / 1000;

test('the clock is 24 hours and the hour is not padded', () => {
  assert.equal(clockText(at(2026, 12, 21, 0, 41)), '0:41');
  assert.equal(clockText(at(2026, 12, 21, 23, 7)), '23:07');
  assert.equal(clockText(at(2026, 12, 21, 9, 5)), '9:05');
  assert.equal(clockText(at(2026, 12, 21, 12, 0)), '12:00');
});

test('today and yesterday', () => {
  const now = at(2026, 12, 21, 0, 30);
  assert.equal(dayLabel(at(2026, 12, 21, 0, 1), now), '今日');
  assert.equal(dayLabel(at(2026, 12, 21, 23, 59), now), '今日');
  assert.equal(dayLabel(at(2026, 12, 20, 23, 59), now), '昨日');
  assert.equal(dayLabel(at(2026, 12, 20, 0, 0), now), '昨日');
});

test('an older day in this year has the month, the day and the weekday', () => {
  const now = at(2026, 12, 21);
  assert.equal(dayLabel(at(2026, 12, 19), now), '12/19(土)');
  assert.equal(dayLabel(at(2026, 1, 5), now), '1/5(月)');
});

test('another year has the year too', () => {
  const now = at(2026, 1, 3);
  assert.equal(dayLabel(at(2025, 12, 19), now), '2025/12/19(金)');
  assert.equal(dayLabel(at(2025, 12, 31), now), '2025/12/31(水)');
});

test('across the new year: yesterday is still yesterday', () => {
  const now = at(2026, 1, 1, 0, 10);
  assert.equal(dayLabel(at(2025, 12, 31, 23, 50), now), '昨日');
  assert.equal(dayLabel(at(2025, 12, 30, 23, 50), now), '2025/12/30(火)');
});

test('the label follows the time given, so a label made yesterday does not stay', () => {
  const posted = at(2026, 12, 20, 22);
  assert.equal(dayLabel(posted, at(2026, 12, 20, 23)), '今日');
  assert.equal(dayLabel(posted, at(2026, 12, 21, 0, 1)), '昨日');
  assert.equal(dayLabel(posted, at(2026, 12, 22, 0, 1)), '12/20(日)');
});

test('the next midnight is ahead of any moment by less than a day', () => {
  const ms = msToMidnight(new Date(2026, 11, 21, 23, 59, 0).getTime());
  assert.equal(ms, 60 * 1000);
  const noon = msToMidnight(new Date(2026, 11, 21, 12, 0, 0).getTime());
  assert.ok(noon > 11 * 3600 * 1000 && noon <= 12 * 3600 * 1000 + 1);
});

test('two times on one day share a key; midnight starts a new one', () => {
  assert.equal(dayKey(at(2026, 12, 21, 0, 0, 1)), dayKey(at(2026, 12, 21, 23, 59, 59)));
  assert.notEqual(dayKey(at(2026, 12, 21, 23, 59, 59)), dayKey(at(2026, 12, 22, 0, 0, 0)));
});

// A list newest first, as the chat holds it.
const msg = (id, from, when, extra = {}) => ({ id, from, at: when, ...extra });

test('the same sender in the same minute is one run; the first one (the oldest) gets the tail', () => {
  const list = [
    msg('c', 'a', at(2026, 12, 21, 0, 41, 50)),
    msg('b', 'a', at(2026, 12, 21, 0, 41, 20)),
    msg('a', 'a', at(2026, 12, 21, 0, 41, 1)),
  ];
  const r = chatRuns(list);
  assert.deepEqual(r.map((x) => x.first), [false, false, true]);
});

test('a new minute, or another sender, starts a new run', () => {
  const list = [
    msg('d', 'a', at(2026, 12, 21, 0, 43)),
    msg('c', 'b', at(2026, 12, 21, 0, 42, 50)),
    msg('b', 'a', at(2026, 12, 21, 0, 42, 10)),
    msg('a', 'a', at(2026, 12, 21, 0, 41, 59)),
  ];
  assert.deepEqual(chatRuns(list).map((x) => x.first), [true, true, true, true]);
});

test('a call or a notice between messages breaks the run', () => {
  const t = at(2026, 12, 21, 9, 0);
  const list = [msg('c', 'a', t + 20), msg('b', 'a', t + 10, { call: { result: 'missed' } }), msg('a', 'a', t)];
  assert.deepEqual(chatRuns(list).map((x) => x.first), [true, true, true]);
  const withNotice = [msg('c', 'a', t + 20), msg('b', 'a', t + 10, { notice: true }), msg('a', 'a', t)];
  assert.deepEqual(chatRuns(withNotice).map((x) => x.first), [true, true, true]);
});

test('a new day breaks the run even in the same minute of the clock, and the oldest message has a day', () => {
  const list = [msg('b', 'a', at(2026, 12, 21, 0, 41)), msg('a', 'a', at(2026, 12, 20, 0, 41))];
  const r = chatRuns(list);
  assert.deepEqual(r.map((x) => x.day), [true, true]);
  assert.deepEqual(r.map((x) => x.first), [true, true]);
});

test('only the first message of a day has the day label', () => {
  const list = [msg('c', 'b', at(2026, 12, 21, 10)), msg('b', 'a', at(2026, 12, 21, 9)), msg('a', 'a', at(2026, 12, 20, 23))];
  assert.deepEqual(chatRuns(list).map((x) => x.day), [false, true, true]);
});

test('an id listed in breaks always starts a run', () => {
  const t = at(2026, 12, 21, 9, 0);
  const list = [msg('b', 'a', t + 20), msg('a', 'a', t)];
  assert.deepEqual(chatRuns(list, new Set(['b'])).map((x) => x.first), [true, true]);
});

test('the space above: a day has the most, a new run 12, the same run 6', () => {
  assert.equal(spaceAbove({ day: true, first: true }), 14);
  assert.equal(spaceAbove({ day: false, first: true }), 12);
  assert.equal(spaceAbove({ day: false, first: false }), 6);
});

// ---- the scroll state ----

function clockBus() {
  let t = 1000;
  const bus = S.createScrollBus(() => t);
  return { bus, tick: (ms) => (t += ms) };
}

test('scrolling shows the floating date, and it is gone 0.8 s after it stops', async () => {
  const { bus, tick } = clockBus();
  bus.onScroll(0);
  assert.equal(bus.get().moving, false);
  tick(1000);
  bus.onScroll(40);
  assert.equal(bus.get().moving, true);
  await new Promise((r) => setTimeout(r, S.FLOAT_HIDE_MS + 100));
  assert.equal(bus.get().moving, false);
  bus.dispose();
});

test('the list settling when the chat opens or a new message comes is not a scroll', () => {
  const { bus, tick } = clockBus();
  bus.onScroll(60);
  assert.equal(bus.get().moving, false);
  tick(S.QUIET_MS + 50);
  bus.onScroll(200);
  assert.equal(bus.get().moving, true);
  bus.dispose();
  const next = clockBus();
  next.tick(S.QUIET_MS + 50);
  next.bus.quiet();
  next.tick(100);
  next.bus.onScroll(80);
  assert.equal(next.bus.get().moving, false);
  next.tick(S.QUIET_MS);
  next.bus.onScroll(300);
  assert.equal(next.bus.get().moving, true);
  next.bus.dispose();
});

test('the button to the bottom shows from 300 points up', () => {
  const { bus } = clockBus();
  bus.onScroll(299);
  assert.equal(bus.get().away, false);
  bus.onScroll(301);
  assert.equal(bus.get().away, true);
  bus.onScroll(0);
  assert.equal(bus.get().away, false);
  bus.dispose();
});

test('the topmost message in view is the largest index; it counts as full only when it is fully in view', () => {
  const { bus } = clockBus();
  bus.onAnyViewable([{ index: 2, isViewable: true }, { index: 5, isViewable: true }, { index: 7, isViewable: false }]);
  assert.equal(bus.get().top, 5);
  assert.equal(bus.get().topFull, false);
  bus.onFullViewable([{ index: 2, isViewable: true }, { index: 5, isViewable: true }]);
  assert.equal(bus.get().topFull, true);
  bus.onFullViewable([{ index: 2, isViewable: true }]);
  assert.equal(bus.get().topFull, false);
  bus.dispose();
});

test('listeners are told only when something changed', () => {
  const { bus, tick } = clockBus();
  tick(S.QUIET_MS + 1);
  let n = 0;
  const off = bus.subscribe(() => n++);
  bus.onScroll(10);
  assert.equal(n, 1);
  bus.onScroll(10);
  bus.onScroll(10);
  assert.equal(n, 1);
  bus.onScroll(500);
  assert.equal(n, 2);
  off();
  bus.dispose();
});

console.log(`${passed} passed`);
process.exit(0);
