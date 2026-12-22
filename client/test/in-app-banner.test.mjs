// Unit tests for the in-app banner's choice (src/lib/in-app-banner.ts).
// Run:  node test/in-app-banner.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const B = await import('../src/lib/in-app-banner.ts');

const NOW = 1_800_000_000_000;
const LIVE = NOW - 60_000;
const sec = (ms) => Math.floor(ms / 1000);
const msg = (id, over = {}) => ({ id, from: 'aoi', peer: 'aoi', at: sec(NOW), got: NOW - 1000, ...over });
const screen = (over = {}) => ({ path: '/chat/budo', wide: false, phoneList: 'chats', ...over });
const pick = (messages, over = {}) =>
  B.pickBanner(messages, { me: 'me', blocked: [], since: LIVE - 3_600_000, liveFrom: LIVE, now: NOW, done: new Set(), screen: screen(), ...over })?.id ?? null;

// From someone else, just now: shown.
assert.equal(pick([msg('1')]), '1');
// The newest one only; the same second: the one received later.
assert.equal(pick([msg('1', { at: sec(NOW) - 5 }), msg('2', { from: 'x', peer: 'x' })]), '2');
assert.equal(pick([msg('2', { at: sec(NOW) }), msg('1', { at: sec(NOW) - 5 })]), '2');
assert.equal(pick([msg('1', { got: NOW - 900 }), msg('2', { got: NOW - 500 })]), '2');

// My own (another device), a notice, a call.
assert.equal(pick([msg('1', { from: 'me' })]), null);
assert.equal(pick([msg('1', { notice: true })]), null);
assert.equal(pick([msg('1', { call: { result: 'missed' } })]), null);
// Blocked: the chat, or the person writing in a group.
assert.equal(pick([msg('1')], { blocked: ['aoi'] }), null);
assert.equal(pick([msg('1', { peer: 'g-1' })], { blocked: ['aoi'] }), null);
assert.equal(pick([msg('1', { peer: 'g-1' })], { blocked: ['other'] }), '1');
// No account yet.
assert.equal(pick([msg('1')], { me: null }), null);

// Received: needed, and after liveFrom. Before the relay has answered, nothing.
assert.equal(pick([msg('1', { got: undefined })]), null);
assert.equal(pick([msg('1', { got: LIVE })]), null);
assert.equal(pick([msg('1', { got: LIVE + 1 })]), '1');
assert.equal(pick([msg('1')], { liveFrom: null }), null);

// Written within ten minutes of now, either way.
assert.equal(pick([msg('1', { at: sec(NOW) - 600 })]), '1');
assert.equal(pick([msg('1', { at: sec(NOW) - 601 })]), null);
assert.equal(pick([msg('1', { at: sec(NOW) + 600 })]), '1');
assert.equal(pick([msg('1', { at: sec(NOW) + 601 })]), null);

// Written while the app was away: quiet, but for a minute of clock difference.
assert.equal(pick([msg('1', { at: sec(LIVE) - 61 })], { since: LIVE }), null);
assert.equal(pick([msg('1', { at: sec(LIVE) - 60 })], { since: LIVE }), '1');
assert.equal(pick([msg('1')], { since: null }), null);

// Once shown or let pass, never again.
assert.equal(pick([msg('1')], { done: new Set(['1']) }), null);
assert.equal(pick([msg('1', { at: sec(NOW) - 5 }), msg('2')], { done: new Set(['2']) }), '1');

// liveFrom: the first answer of the relay after coming to the front, not moved by later ones.
assert.equal(B.liveFromAfter({ since: 100, liveFrom: null }, 0), null, 'not answered yet');
assert.equal(B.liveFromAfter({ since: 100, liveFrom: null }, 99), null, 'an answer from before');
assert.equal(B.liveFromAfter({ since: 100, liveFrom: null }, 100), 100);
assert.equal(B.liveFromAfter({ since: 100, liveFrom: null }, 150), 150);
assert.equal(B.liveFromAfter({ since: 100, liveFrom: 150 }, 900), 150, 'a reconnect keeps it');
assert.equal(B.liveFromAfter({ since: null, liveFrom: null }, 900), null, 'away');

// Screens: not on that chat, not over the chat list, never in the desktop layout.
const hidden = (peer, over) => B.bannerHidden(peer, screen(over));
assert.equal(hidden('aoi', { path: '/chat/aoi' }), true);
assert.equal(hidden('aoi', { path: '/chat/budo' }), false);
assert.equal(hidden('aa,bb', { path: '/chat/aa%2Cbb' }), true, 'an encoded address');
assert.equal(hidden('aa,bb', { path: '/chat/aa,bb' }), true);
assert.equal(hidden('aoi', { path: '/chat/aoi/info' }), false, 'the details are not the chat');
assert.equal(hidden('aoi', { path: '/', phoneList: 'chats' }), true);
assert.equal(hidden('aoi', { path: '/', phoneList: 'friends' }), false);
assert.equal(hidden('aoi', { path: '/settings', phoneList: 'chats' }), false);
assert.equal(hidden('aoi', { path: '/settings', wide: true }), true);
// A hidden chat's message does not keep another chat's from showing.
assert.equal(pick([msg('1', { at: sec(NOW) - 5 }), msg('2', { from: 'budo', peer: 'budo' })]), '1');
assert.equal(pick([msg('1')], { screen: screen({ wide: true }) }), null);

console.log('ok  in-app-banner');
