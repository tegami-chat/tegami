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
