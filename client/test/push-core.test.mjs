// Unit tests for iPhone notification logic (src/lib/push-core.ts).
// Run:  node test/push-core.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const P = await import('../src/lib/push-core.ts');

const TAG_A = 'a'.repeat(32);
const TAG_B = 'b'.repeat(32);

// The saved pair
assert.deepEqual(P.parseSaved({ token: 'ab12', tag: TAG_A }), { token: 'ab12', tag: TAG_A });
assert.equal(P.parseSaved('https://web.push/endpoint'), null, 'the web address text is not a pair');
assert.equal(P.parseSaved({ token: 'ab12', tag: 'short' }), null);
assert.equal(P.parseSaved({ token: '', tag: TAG_A }), null);
assert.equal(P.parseSaved(null), null);

// The token
assert.equal(P.normalizeToken(' AB12cd '), 'ab12cd');
assert.equal(P.normalizeToken('not hex!'), null);
assert.equal(P.normalizeToken(undefined), null);

// A tag is 32 hex characters
assert.match(P.newTag(), /^[0-9a-f]{32}$/);
assert.notEqual(P.newTag(), P.newTag());

// Registration: a new account gets a tag; the tag stays; an old token is removed
let r = P.planRegistration(null, 't1', () => TAG_A);
assert.deepEqual(r, { next: { token: 't1', tag: TAG_A }, stale: null });
r = P.planRegistration({ token: 't1', tag: TAG_A }, 't1', () => TAG_B);
assert.deepEqual(r, { next: { token: 't1', tag: TAG_A }, stale: null }, 'the same token: register again, remove nothing');
r = P.planRegistration({ token: 't1', tag: TAG_A }, 't2', () => TAG_B);
assert.deepEqual(r, { next: { token: 't2', tag: TAG_A }, stale: { token: 't1', tag: TAG_A } }, 'a new token keeps the tag and drops the old pair');

// A notification's tag
const note = (payload, data) => ({ request: { trigger: { type: 'push', payload }, content: { data } } });
assert.equal(P.tagOfNotification(note({ aps: {}, a: TAG_A })), TAG_A);
assert.equal(P.tagOfNotification(note(undefined, { a: TAG_B })), TAG_B);
assert.equal(P.tagOfNotification(note({ a: 'nope' })), null);
assert.equal(P.tagOfNotification(null), null);

// Which account a tag is for
const entries = [
  { id: 'main', saved: { token: 't', tag: TAG_A } },
  { id: 'x1', saved: null },
  { id: 'y2', saved: { token: 't', tag: TAG_B } },
];
assert.equal(P.accountForTag(TAG_B, entries), 'y2');
assert.equal(P.accountForTag('c'.repeat(32), entries), null, 'an unknown tag does nothing');
assert.equal(P.accountForTag(null, entries), null);

// Shown while the app is open
assert.equal(P.shownWhileOpen(TAG_A, TAG_A), false, 'the open account stays quiet');
assert.equal(P.shownWhileOpen(TAG_B, TAG_A), true, 'another account is shown');
assert.equal(P.shownWhileOpen(null, TAG_A), true);
assert.equal(P.shownWhileOpen(TAG_A, null), true);

// The switch's state from iOS
assert.equal(P.stateFromPermission(true, 'granted', true), 'on');
assert.equal(P.stateFromPermission(true, 'granted', false), 'off');
assert.equal(P.stateFromPermission(false, 'denied', true), 'denied');
assert.equal(P.stateFromPermission(false, 'denied', false), 'denied');
assert.equal(P.stateFromPermission(false, 'undetermined', false), 'off');

console.log('push-core: all passed');

// The time of a notification: iOS gives seconds, the rest is ms
assert.equal(P.notificationTimeMs(1_766_300_000), 1_766_300_000_000, 'seconds become ms');
assert.equal(P.notificationTimeMs(1_766_300_000.5), 1_766_300_000_500);
assert.equal(P.notificationTimeMs(1_766_300_000_000), 1_766_300_000_000, 'ms stay');
assert.equal(P.notificationTimeMs(undefined, 42), 42);
assert.equal(P.notificationTimeMs(NaN, 42), 42);
assert.equal(P.notificationTimeMs(0, 42), 42);

// The kind of a notification, from its sentence
assert.equal(P.kindOfNotification({ request: { content: { body: '着信があります' } } }), 'call');
assert.equal(P.kindOfNotification({ request: { content: { body: '新しいメッセージがあります' } } }), 'message');
assert.equal(P.kindOfNotification(null), 'message');

// Choosing the chat of a tapped notification
{
  const ME = 'e'.repeat(64);
  const F1 = '1'.repeat(64);
  const F2 = '2'.repeat(64);
  const AT = 1_766_300_000; // seconds
  const tap = { at: AT * 1000, kind: 'message' };
  const o = { me: ME, blocked: [], readAt: {}, setupAt: 0, caughtUp: false };
  const msg = (from, at, extra = {}) => ({ from, peer: from === ME ? F1 : from, at, got: AT * 1000 + 60_000, ...extra });

  assert.equal(P.pickChat(tap, [msg(F1, AT - 4)], o), F1, 'within 10 s while catching up');
  assert.equal(P.pickChat(tap, [msg(F1, AT + 10)], o), F1, 'exactly 10 s');
  assert.equal(P.pickChat(tap, [msg(F1, AT - 11)], o), null, 'beyond 10 s while catching up');
  assert.equal(P.pickChat(tap, [msg(F1, AT - 6), msg(F2, AT - 2)], o), F2, 'the closer friend wins');
  assert.equal(P.pickChat(tap, [msg(F2, AT - 2), msg(F1, AT - 6)], o), F2, 'whatever the order');
  assert.equal(P.pickChat(tap, [], o), null, 'nothing');
  assert.equal(P.pickChat(tap, [msg(F1, AT)], { ...o, me: null }), null, 'no account');

  // The sender's clock is wrong: only once caught up, the nearest unread
  const off = [msg(F1, AT - 3600), msg(F2, AT - 600)];
  assert.equal(P.pickChat(tap, off, o), null, 'no fallback while catching up');
  assert.equal(P.pickChat(tap, off, { ...o, caughtUp: true }), F2, 'fallback to the nearest unread');
  assert.equal(P.pickChat(tap, [msg(F1, AT + 7200)], { ...o, caughtUp: true }), F1, 'a clock running ahead');

  // Not candidates
  assert.equal(P.pickChat(tap, [msg(ME, AT)], { ...o, caughtUp: true }), null, 'my own message');
  assert.equal(P.pickChat(tap, [msg(F1, AT)], { ...o, blocked: [F1] }), null, 'blocked');
  assert.equal(P.pickChat(tap, [msg(F1, AT, { notice: true })], { ...o, caughtUp: true }), null, 'a group notice');
  assert.equal(P.pickChat(tap, [msg(F1, AT, { call: { result: 'missed' } })], { ...o, caughtUp: true }), null, 'a call record for a message');

  // Already read: matches by time, not by fallback
  const read = { [F1]: AT * 1000 + 120_000 };
  assert.equal(P.pickChat(tap, [msg(F1, AT - 2)], { ...o, readAt: read }), F1, 'read, but the time matches');
  assert.equal(P.pickChat(tap, [msg(F1, AT - 3600)], { ...o, readAt: read, caughtUp: true }), null, 'read, no fallback');
  assert.equal(P.pickChat(tap, [msg(F1, AT - 3600)], { ...o, setupAt: AT, caughtUp: true }), null, 'before this account was set up counts as read');

  // A call: only missed-call records, no fallback
  const call = { at: AT * 1000, kind: 'call' };
  assert.equal(P.pickChat(call, [msg(F1, AT, { call: { result: 'missed' } })], o), F1, 'a missed call');
  assert.equal(P.pickChat(call, [msg(F1, AT), msg(F2, AT, { call: { result: 'done' } })], o), null, 'text and answered calls are not it');
  assert.equal(P.pickChat(call, [msg(F1, AT - 3600, { call: { result: 'missed' } })], { ...o, caughtUp: true }), null, 'no fallback for a call');
}
