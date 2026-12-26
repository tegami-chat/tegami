// Unit tests for syncing my own devices (src/lib/own-sync.ts) and the history files (src/lib/history.ts).
// Run:  node test/own-sync.test.mjs   (Node 24 strips the TypeScript types)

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

import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const S = await import('../src/lib/own-sync.ts');
const { wrapQuiet } = await import('../src/lib/signal.ts');
const H = await import('../src/lib/history.ts');
const T = await import('../src/lib/transfer.ts');

const X = 'a'.repeat(64);
const Y = 'b'.repeat(64);
const Z = 'c'.repeat(64);
const EMPTY_AI = { all: {}, models: {}, ais: {}, friends: {}, peerAis: {} };
const lists = (o = {}) => ({ contacts: [], groups: [], blocked: [], ai: EMPTY_AI, ...o });
const all = (ledger, l, at) => S.stampAll(ledger, l, at);
/** Sends A's ledger to B as an envelope would carry it, and returns B's lists after merging. */
function deliver(from, toLedger, toLists, at) {
  let remote = {};
  for (const part of S.syncParts(from, 0)) Object.assign(remote, S.readSyncPart(part));
  const { ledger, changed } = S.merge(all(toLedger, toLists, at), remote);
  return { ledger, changed, lists: S.materialize(ledger, toLists) };
}

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('an account from before syncing starts at the oldest time, so any real change wins', () => {
  const l = all(null, lists({ contacts: [{ pubkey: X, name: 'えっくす' }] }), 5000);
  assert.equal(l[`c:${X}`].at, S.BASELINE_AT);
  const again = S.stamp(l, 'c', lists({ contacts: [{ pubkey: X, name: 'えっくす' }] }), 6000);
  assert.equal(again.changed, false);
});

test('a friend added on one device appears on the other', () => {
  const a = all(null, lists(), 1000);
  const a2 = S.stamp(a, 'c', lists({ contacts: [{ pubkey: X, name: 'えっくす', model: 'Anthropic Claude' }] }), 2000).ledger;
  const b = deliver(a2, null, lists(), 2500);
  assert.deepEqual(b.lists.contacts, [{ pubkey: X, name: 'えっくす', model: 'Anthropic Claude' }]);
  assert(b.changed.has('c'));
});

test('a friend renamed after being added carries no guessed time of adding to the other device', () => {
  const DAY = 86_400_000;
  const added = S.stamp(all(null, lists(), 1000), 'c', lists({ contacts: [{ pubkey: X, name: 'えっくす' }] }), DAY).ledger;
  const renamed = S.stamp(added, 'c', lists({ contacts: [{ pubkey: X, name: 'X さん' }] }), 2 * DAY).ledger;
  // The messages of the day in between must not be taken as written before the friend was added.
  const b = deliver(renamed, null, lists(), 3 * DAY);
  assert.deepEqual(b.lists.contacts, [{ pubkey: X, name: 'X さん' }]);
});

test('two devices that change different things at the same time keep both', () => {
  const base = lists({ contacts: [{ pubkey: X, name: 'えっくす' }] });
  let a = all(null, base, 1000);
  let b = all(null, base, 1000);
  a = S.stamp(a, 'c', lists({ contacts: [{ pubkey: X, name: 'えっくす' }, { pubkey: Y, name: 'わい' }] }), 2000).ledger;
  b = S.stamp(b, 'c', lists({ contacts: [{ pubkey: X, name: 'X さん' }] }), 2001).ledger;
  const atB = deliver(a, b, lists({ contacts: [{ pubkey: X, name: 'X さん' }] }), 3000);
  const atA = deliver(b, a, lists({ contacts: [{ pubkey: X, name: 'えっくす' }, { pubkey: Y, name: 'わい' }] }), 3000);
  const names = (l) => l.contacts.map((c) => `${c.pubkey[0]}:${c.name}`).sort();
  assert.deepEqual(names(atB.lists), ['a:X さん', 'b:わい']);
  assert.deepEqual(names(atA.lists), names(atB.lists));
});

test('a removed friend stays removed: a device that has not heard of it does not bring it back', () => {
  const base = lists({ contacts: [{ pubkey: X, name: 'えっくす' }] });
  let a = S.stamp(all(null, lists(), 1), 'c', base, 1000).ledger;
  const b = deliver(a, null, lists(), 1100).ledger; // B learns of X at 1000
  a = S.stamp(a, 'c', lists(), 2000).ledger; // A removes X
  assert.equal(a[`c:${X}`].v, undefined);
  // B still has X and sends its (older) ledger to A: X stays gone on A.
  const atA = deliver(b, a, lists(), 2100);
  assert.deepEqual(atA.lists.contacts, []);
  // A's ledger reaches B: X goes there too.
  const atB = deliver(a, b, base, 2200);
  assert.deepEqual(atB.lists.contacts, []);
});

test('blocks and unblocks move between devices', () => {
  let a = all(null, lists(), 1);
  a = S.stamp(a, 'b', lists({ blocked: [Z] }), 1000).ledger;
  let atB = deliver(a, null, lists(), 1001);
  assert.deepEqual(atB.lists.blocked, [Z]);
  a = S.stamp(a, 'b', lists({ blocked: [] }), 2000).ledger;
  atB = deliver(a, atB.ledger, atB.lists, 2001);
  assert.deepEqual(atB.lists.blocked, []);
});

test('a group is shared, but deleting a chat stays on this device', () => {
  const id = [X, Y].sort().join(',');
  let a = all(null, lists(), 1);
  a = S.stamp(a, 'g', lists({ groups: [{ id, name: '家族', members: id.split(',') }] }), 1000).ledger;
  const atB = deliver(a, null, lists(), 1001);
  assert.deepEqual(atB.lists.groups, [{ id, name: '家族', members: id.split(',') }]);
  // A deletes the chat: its tombstone is local and never sent.
  a = S.stamp(a, 'g', lists(), 2000).ledger;
  assert(a[`g:${id}`].local);
  assert(!(`g:${id}` in S.shareable(a, 0)));
  // B's older group entry does not bring it back on A.
  const atA = deliver(atB.ledger, a, lists(), 2100);
  assert.deepEqual(atA.lists.groups, []);
});

test('AI switches are synced one by one: turning one off on one device stops it on the other', () => {
  const on = { ...EMPTY_AI, all: { read: true, draft: true }, friends: { [X]: { read: true } } };
  let a = all(null, lists({ ai: on }), 1);
  let b = deliver(a, null, lists(), 2);
  assert.deepEqual(b.lists.ai.all, { read: true, draft: true });
  assert.deepEqual(b.lists.ai.friends, { [X]: { read: true } });
  // A turns reading off; at the same time B turns drafting to "ask".
  a = S.stamp(a, 'a', lists({ ai: { ...on, all: { read: false, draft: true } } }), 1000).ledger;
  const bLedger = S.stamp(b.ledger, 'a', lists({ ai: { ...on, all: { read: true, draft: 'ask' } } }), 1001).ledger;
  const atB = deliver(a, bLedger, lists({ ai: { ...on, all: { read: true, draft: 'ask' } } }), 1100);
  assert.deepEqual(atB.lists.ai.all, { read: false, draft: 'ask' });
});

test('tombstones older than a year are no longer sent; live entries always are', () => {
  const now = Date.now();
  const l = { [`c:${X}`]: { at: now - S.TOMBSTONE_MS - 1 }, [`c:${Y}`]: { at: now - 1000 }, [`b:${Z}`]: { at: 1, v: 1 } };
  assert.deepEqual(Object.keys(S.shareable(l, now)), [`b:${Z}`, `c:${Y}`]);
});

test('broken entries from outside are dropped', () => {
  const got = S.cleanEntries({
    [`c:${X}`]: [5, { n: 'ok' }],
    'c:nothex': [5, { n: 'bad' }],
    [`b:${Y}`]: [5, 2],
    'a:["all","fly"]': [5, true],
    'a:["all","read"]': [5, 'maybe'],
    'a:["all","send"]': [5, { until: 99 }],
    '#c': [5, 1],
    [`g:${X}`]: [5, { n: 'one member' }],
  });
  assert.deepEqual(Object.keys(got), [`c:${X}`, 'a:["all","send"]']);
});

test('a large ledger is split into envelopes that each fit', () => {
  // Japanese names are 3 bytes a character: the limit counts bytes, and each part really wraps.
  const contacts = Array.from({ length: 2000 }, (_, i) => ({ pubkey: i.toString(16).padStart(64, '0'), name: `とてもながいなまえのともだち${i}`.padEnd(40, 'あ') }));
  const l = all(null, lists({ contacts }), 1);
  const parts = S.syncParts(l);
  assert(parts.length > 1, `parts: ${parts.length}`);
  const sk = generateSecretKey();
  const me = getPublicKey(sk);
  for (const p of parts) {
    assert(new TextEncoder().encode(p).length <= S.SYNC_PART_BYTES + 400, `part of ${p.length}`);
    const rumor = nip59.createRumor({ kind: S.ACCOUNT_SYNC_KIND, content: p, tags: [['p', me]], created_at: 1 }, sk);
    const wrap = wrapQuiet(rumor, sk, me);
    assert(JSON.stringify(wrap).length < 128 * 1024, 'envelope over the relay limit');
    assert.equal(nip59.unwrapEvent(wrap, sk).content, p);
  }
  const back = {};
  for (const p of parts) Object.assign(back, S.readSyncPart(p));
  assert.equal(Object.keys(back).length, 2000);
});

test('a bundle carries the ledger and the history files; too big, the ledger goes first after the stamps', () => {
  const ref = { url: 'https://relay.tegami.chat/' + 'd'.repeat(64), type: 'application/gzip', key: '1'.repeat(64), nonce: '2'.repeat(24), sha256: 'd'.repeat(64) };
  const raw = { v: 1, secretHex: '3'.repeat(64), myName: 'えー', contacts: [], groups: [], sync: { [`c:${X}`]: [9, { n: 'えっくす' }] }, history: [ref, { url: 'x' }] };
  const b = T.cleanBundle(raw);
  assert.deepEqual(b.sync, { [`c:${X}`]: [9, { n: 'えっくす' }] });
  assert.equal(b.history.length, 1);
  const big = { ...b, sync: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`b:${i.toString(16).padStart(64, '0')}`, [1, 1]])) };
  const fit = T.fitBundle(big, 46_000);
  assert.equal(fit.sync, undefined);
  assert(JSON.stringify(fit).length <= 46_000);
});

test('history: newest messages first, the oldest are left out when the files are full', () => {
  const msgs = Array.from({ length: 100 }, (_, i) => ({ id: `${i}`.padStart(64, '0'), from: X, peer: X, text: 'あ'.repeat(40), at: 1000 + i }));
  msgs.push({ id: 'local:1', from: Y, peer: X, text: 'まだ', at: 5000 });
  msgs.push({ id: 'e'.repeat(64), from: Y, peer: X, text: '送信中', at: 5001, pending: 'unsent' });
  const { parts, left } = H.historyParts({ messages: msgs, cleared: { [X]: 10 }, deleted: ['q'] }, 2000, 2);
  assert.equal(parts.length, 2);
  const got = parts.flatMap((p) => H.readHistoryPart(p).messages);
  assert.equal(got.length + left, 100);
  assert(got.every((m) => m.at >= 1000 + left), 'the oldest were not the ones left out');
  assert(!got.some((m) => m.id === 'local:1' || m.pending), 'unsent messages went along');
  assert.deepEqual(H.readHistoryPart(parts[0]).cleared, { [X]: 10 });
  const all1 = H.historyParts({ messages: msgs, cleared: {}, deleted: [] });
  assert.equal(all1.left, 0);
  assert.equal(all1.parts.length, 1);
});

test('history: broken messages are dropped', () => {
  const part = JSON.stringify({
    v: 1,
    messages: [
      { id: 'f'.repeat(64), from: X, peer: `${X},${Y}`, text: 'ok', at: 1, call: { video: true, result: 'done', seconds: 3 }, pending: 'unsent' },
      { id: 'x', from: 'me', peer: X, text: 'bad', at: 1 },
      { id: 'y', from: X, peer: X, text: 'bad file', at: 1, file: { url: 'javascript:1' } },
    ],
  });
  const h = H.readHistoryPart(part);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].pending, undefined);
  assert.deepEqual(h.messages[0].call, { video: true, result: 'done', seconds: 3 });
});

test('a Tegami group (g-<gid>) is not in the ledger: its state comes only from signed group changes', () => {
  const g = { id: `g-${'1'.repeat(32)}`, gid: '1'.repeat(32), name: '家族', members: [X, Y], mode: 'admin', admins: [X], v: 5, vid: 'f'.repeat(64) };
  const a = S.stamp(all(null, lists(), 1), 'g', lists({ groups: [g] }), 1000).ledger;
  assert(!Object.keys(a).some((key) => key.startsWith('g:g-')), 'a Tegami group went into the ledger');
  // A device that has the group keeps it as it is, whatever the other device's ledger says.
  const old = [X, Z].sort().join(',');
  let other = S.stamp(all(null, lists(), 1), 'g', lists({ groups: [{ id: old, name: '古い', members: old.split(',') }] }), 1500).ledger;
  const atB = deliver(other, null, lists({ groups: [g] }), 2000);
  assert.deepEqual(atB.lists.groups.find((x) => x.id === g.id), g);
  assert(atB.lists.groups.some((x) => x.id === old));
  // An entry for a g- group from outside is dropped.
  assert.deepEqual(S.cleanEntries({ [`g:${g.id}`]: [9, { n: 'にせもの' }] }), {});
});

test('history: messages of a Tegami group, group lines and AI-written messages make the move', () => {
  const room = `g-${'2'.repeat(32)}`;
  const part = JSON.stringify({
    v: 1,
    messages: [
      { id: 'e'.repeat(64), from: X, peer: room, text: 'グループで', at: 1 },
      { id: 'd'.repeat(64), from: X, peer: room, text: 'えーがグループを作りました。', at: 2, notice: true },
      { id: 'c'.repeat(64), from: X, peer: Y, text: 'AIが書いた', at: 3, ai: { pubkey: Z, model: 'Anthropic Claude', name: 'クロード' } },
      { id: 'b'.repeat(64), from: X, peer: 'g-xyz', text: 'bad room', at: 4 },
    ],
    cleared: { [room]: 1 },
  });
  const h = H.readHistoryPart(part);
  assert.equal(h.messages.length, 3);
  assert.equal(h.messages[1].notice, true);
  assert.deepEqual(h.messages[2].ai, { pubkey: Z, model: 'Anthropic Claude', name: 'クロード' });
  assert.equal(h.cleared[room], 1);
});

test('"my AI" mark: set on one device, reaches the other; taken off, goes there too; a broken mark is dropped', () => {
  const ai = { pubkey: Z, name: 'クロード', model: 'Anthropic Claude' };
  const a0 = all(null, lists({ contacts: [ai] }), 1000);
  const b0 = all(null, lists({ contacts: [ai] }), 1000);
  const a1 = S.stamp(a0, 'c', lists({ contacts: [{ ...ai, mine: true }] }), 2000).ledger;
  let got = deliver(a1, b0, lists({ contacts: [ai] }), 2100);
  assert.equal(got.lists.contacts[0].mine, true);
  const a2 = S.stamp(a1, 'c', lists({ contacts: [ai] }), 3000).ledger;
  got = deliver(a2, got.ledger, got.lists, 3100);
  assert.equal(got.lists.contacts[0].mine, undefined);
  assert.deepEqual(S.cleanEntries({ [`c:${Z}`]: [5, { n: 'x', y: true }] })[`c:${Z}`].v, { n: 'x' });
  assert.deepEqual(S.cleanEntries({ [`c:${Z}`]: [5, { n: 'x', y: 1 }] })[`c:${Z}`].v, { n: 'x', y: 1 });
});

test('the AI mark setting goes to my other device; turning it back on goes too; an older version keeps the entries', () => {
  const on = { all: true, ais: {}, friends: {} };
  const off = { all: false, ais: { [Z]: true }, friends: { [X]: false } };
  const a0 = all(null, lists({ aiMark: on }), 1000);
  const b0 = all(null, lists({ aiMark: on }), 1000);
  const a1 = S.stamp(a0, 'm', lists({ aiMark: off }), 2000).ledger;
  let got = deliver(a1, b0, lists({ aiMark: on }), 2100);
  assert(got.changed.has('m'));
  assert.deepEqual(got.lists.aiMark, off);
  const a2 = S.stamp(a1, 'm', lists({ aiMark: on }), 3000).ledger;
  got = deliver(a2, got.ledger, got.lists, 3100);
  assert.deepEqual(got.lists.aiMark, on);
  assert.deepEqual(S.cleanEntries({ 'm:all': [5, 1], 'm:f:nobody': [5, 1], [`m:a:${Z}`]: [5, true], 'm:all ': [5] }), { 'm:all ': { at: 5 } });
});

test('limits on AI sending reach my other device, kept in range', () => {
  const a = S.stamp(null, 'a', lists({ ai: { ...EMPTY_AI, limits: { minute: 3 } } }), 1000).ledger;
  const b = S.stamp(a, 'a', lists({ ai: { ...EMPTY_AI, limits: { minute: 2, day: 40 } } }), 2000).ledger;
  const got = deliver(b, null, lists(), 2100);
  assert.deepEqual(got.lists.ai.limits, { minute: 2, day: 40 });
  assert.equal(S.cleanEntries({ 'a:["limits","minute"]': [5, 0] })['a:["limits","minute"]'].v, 1);
  assert.equal(S.cleanEntries({ 'a:["limits","fly"]': [5, 3] })['a:["limits","fly"]'], undefined);
});

const P = await import('../src/lib/ai-permissions.ts');
test('the app works at stage 2 unless a build says otherwise', () => {
  assert.equal(process.env.EXPO_PUBLIC_TEGAMI_AI_STAGE, undefined);
  assert.equal(P.AI_STAGE, 2);
  assert.equal(P.aiStageAllows('autosend'), false);
});

test('my「AIに読ませない」goes to my other device, and turning it off goes too', () => {
  const a = all(null, lists(), 1000);
  const on = S.stamp(a, 'p', lists({ noai: true }), 2000).ledger;
  const b = deliver(on, null, lists(), 2500);
  assert.equal(b.lists.noai, true);
  assert(b.changed.has('p'));
  const off = S.stamp(on, 'p', lists({ noai: false }), 3000).ledger;
  const b2 = deliver(off, b.ledger, lists({ noai: true }), 3500);
  assert.equal(b2.lists.noai, false);
  // It also rides in the bundle (the link to another device, the recovery backup).
  assert.equal(S.cleanEntries(S.ledgerForBundle(on))['p:noai'].v, 1);
});

test('stopping my AIs is one entry: the other device follows, and resuming is a removal that wins when later', () => {
  const a = all(null, lists(), 1000);
  const stopped = S.stamp(a, 'p', lists({ stopped: true }), 2000).ledger;
  assert.equal(stopped['p:stopped'].v, 1);
  const b = deliver(stopped, all(null, lists(), 1000), lists(), 2500);
  assert.equal(b.lists.stopped, true);
  assert.ok(b.changed.has('p'));
  // Resumed on the other device later: the removal wins, and a device that still says stopped is overruled.
  const resumed = S.stamp(b.ledger, 'p', lists({ stopped: false }), 3000).ledger;
  const c = deliver(resumed, stopped, lists({ stopped: true }), 3500);
  assert.equal(c.lists.stopped, false);
  // Bad values are dropped, and it rides in the bundle.
  assert.equal(S.cleanEntries({ 'p:stopped': [5, 'yes'] })['p:stopped'], undefined);
  assert.equal(S.cleanEntries(S.ledgerForBundle(stopped))['p:stopped'].v, 1);
});

test("a friend's「AIに読ませない」(from their profile card) stays when the ledger is applied", () => {
  const here = lists({ contacts: [{ pubkey: X, name: 'えっくす', noai: true }] });
  const l = all(null, here, 1000);
  const renamed = S.stamp(l, 'c', lists({ contacts: [{ pubkey: X, name: 'X さん' }] }), 2000).ledger;
  const b = deliver(renamed, l, here, 2500);
  assert.deepEqual(b.lists.contacts, [{ pubkey: X, name: 'X さん', noai: true }]);
});

test('each chat\'s own answer to 「相手のAIに読ませない」 goes to my other device; the later change wins; following the account removes it', () => {
  const G2 = `g-${'d'.repeat(16)}`;
  const a = all(null, lists(), 1000);
  const set = S.stamp(a, 'p', lists({ noaiChats: { [X]: true, [Y]: false, [G2]: true } }), 2000).ledger;
  const b = deliver(set, null, lists(), 2500);
  assert.deepEqual(b.lists.noaiChats, { [X]: true, [Y]: false, [G2]: true });
  assert(b.changed.has('p'));
  assert.deepEqual(S.chatReadFromLedger(set), { [X]: true, [Y]: false, [G2]: true });
  // B changes X on its own later, A has not heard: B's later change wins on A.
  const bSet = S.stamp(b.ledger, 'p', lists({ noaiChats: { [X]: false, [Y]: false, [G2]: true } }), 4000).ledger;
  const back = deliver(bSet, set, lists({ noaiChats: { [X]: true, [Y]: false, [G2]: true } }), 4500);
  assert.equal(back.lists.noaiChats[X], false);
  // An older change from a device that was away does not undo it.
  const old = S.stamp(a, 'p', lists({ noaiChats: { [X]: true } }), 3000).ledger;
  const again = deliver(old, bSet, lists({ noaiChats: { [X]: false, [Y]: false, [G2]: true } }), 5000);
  assert.equal(again.lists.noaiChats[X], false);
  // A chat that follows the account again leaves a tombstone, and the other device drops it.
  const follow = S.stamp(bSet, 'p', lists({ noaiChats: { [Y]: false, [G2]: true } }), 6000).ledger;
  const gone = deliver(follow, bSet, lists({ noaiChats: { [X]: false, [Y]: false, [G2]: true } }), 6500);
  assert.deepEqual(gone.lists.noaiChats, { [Y]: false, [G2]: true });
  // It rides in the bundle, and odd entries are dropped.
  assert.equal(S.cleanEntries(S.ledgerForBundle(set))[`p:nc:${X}`].v, 1);
  assert.equal(S.cleanEntries({ [`p:nc:${X}`]: [5, 2] })[`p:nc:${X}`], undefined);
  assert.equal(S.cleanEntries({ 'p:nc:a b': [5, 1] })['p:nc:a b'], undefined);
});

test('a restore on the same device keeps a friend\'s mark against AIs that only the device has', () => {
  const moved = { contacts: [{ pubkey: X, name: 'X' }], groups: [], sync: {} };
  const device = { contacts: [{ pubkey: X, name: 'X', noai: true }], groups: [], ledger: null };
  assert.equal(S.withDeviceOnly(moved, device).contacts[0].noai, true);
});

// The device that held the account takes back a backup older than what it has.
const back = (backup, device) => {
  const moved = { myName: 'me', contacts: backup.lists.contacts, groups: [], blocked: backup.lists.blocked, ai: backup.lists.ai, stamps: backup.stamps ?? [], sync: S.ledgerForBundle(backup.ledger) };
  return S.joinDevice(moved, { ...device.lists, stamps: device.stamps ?? [], ledger: device.ledger });
};
const x = { pubkey: X, name: 'えっくす' };
const y = { pubkey: Y, name: 'わい' };
const stopped = { ...EMPTY_AI, all: { send: false } };

test('taking back an older backup: what was removed, blocked, stopped or renamed afterwards stays so', () => {
  const then = lists({ contacts: [x, y] });
  const backup = { lists: then, ledger: all(null, then, 1000) };
  const now = lists({ contacts: [{ ...y, name: 'わいさん' }], blocked: [Z], ai: stopped, stopped: true });
  const got = back(backup, { lists: now, ledger: all(all(backup.ledger, then, 1000), now, 2000) });
  assert.deepEqual(got.contacts.map((c) => c.name), ['わいさん']);
  assert.deepEqual(got.blocked, [Z]);
  assert.equal(got.ai.all.send, false);
  assert.equal(got.sync['p:stopped'][1], 1);
});

test('taking back a backup: a friend added again after the backup removed it stays', () => {
  const removed = all(S.stamp(all(null, lists(), 1), 'c', lists({ contacts: [x] }), 500).ledger, lists(), 1000);
  const now = lists({ contacts: [x] });
  const got = back({ lists: lists(), ledger: removed }, { lists: now, ledger: S.stamp(removed, 'c', now, 2000).ledger });
  assert.deepEqual(got.contacts.map((c) => c.pubkey), [X]);
});

test('taking back a backup: a friend only the device has, and one only the backup has, are both there', () => {
  const backup = { lists: lists({ contacts: [x] }), ledger: all(null, lists({ contacts: [x] }), 1000) };
  // The device's ledger has no entry for its friend.
  const got = back(backup, { lists: lists({ contacts: [y] }), ledger: { '#c': { at: 0, local: true } } });
  assert.deepEqual(got.contacts.map((c) => c.pubkey).sort(), [X, Y]);
});

test('taking back a backup: the stamps of both', () => {
  const backup = { lists: lists(), ledger: all(null, lists(), 1000), stamps: [{ sha256: '1' }] };
  const got = back(backup, { lists: lists(), ledger: null, stamps: [{ sha256: '2' }] });
  assert.deepEqual(got.stamps.map((s) => s.sha256).sort(), ['1', '2']);
});

test('taking back a backup with no ledger on one side: blocks of both, and each AI permission the narrower', () => {
  const soon = Math.floor(Date.now() / 1000) + 600;
  const later = soon + 600;
  const wide = {
    all: { send: true, read: { until: later }, draft: true, contacts: { until: soon } },
    ais: { [X]: { send: true, read: 'ask' } },
    friends: { [Y]: { send: true, read: true }, [Z]: { read: true } },
    peerAis: { [`${X}>${Y}`]: { until: later }, [`${X}>${Z}`]: { until: later } },
    limits: { day: 500 },
  };
  const narrow = {
    all: { send: false, read: { until: soon }, draft: 'ask', contacts: true },
    ais: { [X]: { send: false } },
    friends: { [Y]: { send: 'ask', read: true } },
    peerAis: { [`${X}>${Y}`]: { until: soon } },
    limits: { minute: 2 },
  };
  const want = {
    all: { send: false, read: { until: soon }, draft: 'ask', contacts: { until: soon } },
    ais: { [X]: { send: false, read: 'ask' } },
    // A chat that only one side set: the other follows the account, so it stays.
    friends: { [Y]: { send: 'ask', read: true }, [Z]: { read: true } },
    peerAis: { [`${X}>${Y}`]: { until: soon } },
    limits: { minute: 2 },
  };
  for (const [a, b] of [[wide, narrow], [narrow, wide]]) {
    const backup = { lists: lists({ blocked: [X], ai: a }), ledger: all(null, lists(), 1000) };
    const device = { lists: lists({ blocked: [Z], ai: b }), ledger: null };
    for (const got of [back(backup, device), back({ ...backup, ledger: null }, { ...device, ledger: backup.ledger })]) {
      assert.deepEqual([...got.blocked].sort(), [X, Z]);
      assert.deepEqual(got.ai, want);
    }
  }
});

test('taking back a backup: every field of a friend and of a group stays', () => {
  const file = { url: 'u', sha256: 's' };
  const friend = { pubkey: X, name: 'えっくす', profileName: 'p', model: 'm', avatar: file, mine: true, noai: true, owner: { by: Y }, self: { model: 'm' }, about: { provider: 'p' }, since: 5 };
  const group = { id: `${X},${Y}`, name: 'ぐる', members: [X, Y], mode: 'open', admins: [X], avatar: file, v: 2, vid: 'i', since: 3, past: [Z], left: true, note: 'n' };
  const then = lists({ contacts: [friend], groups: [group] });
  const ledger = all(null, then, 1000);
  const moved = { contacts: [friend], groups: [group], blocked: [], ai: EMPTY_AI, sync: S.ledgerForBundle(ledger) };
  const got = S.joinDevice(moved, { ...then, stamps: [], ledger });
  assert.deepEqual(got.contacts, [friend]);
  assert.deepEqual(got.groups, [group]);
  // The same when a change of another device is merged in.
  assert.deepEqual(S.materialize(ledger, then).contacts, [friend]);
});

test('taking back a backup: a group deleted here stays deleted, and no other device loses one', () => {
  const tegami = { id: 'g-abc', gid: 'abc', name: 'ぐる', members: [X, Y] };
  const old = { id: `${X},${Y}`, name: 'ふる', members: [X, Y] };
  const then = lists({ groups: [tegami, old] });
  const ledger = all(null, then, 1000);
  const moved = { contacts: [], groups: [tegami, old], blocked: [], ai: EMPTY_AI, sync: S.ledgerForBundle(ledger) };
  const mark = { at: 2000, local: true };
  const device = { ...lists(), stamps: [], ledger: { ...ledger, 'g:g-abc': mark, [`g:${old.id}`]: mark } };
  const got = S.joinDevice(moved, device);
  assert.deepEqual(got.groups, [], 'a deleted group is back');
  assert.ok(!(`g:${old.id}` in got.sync), 'the deletion is sent to the other devices');
  assert.deepEqual(got.localMarks, { 'g:g-abc': mark, [`g:${old.id}`]: mark }, 'the next restore would bring them back');
  // A group I was added to again since is on the device, and stays.
  assert.deepEqual(S.joinDevice(moved, { ...device, groups: [tegami] }).groups, [tegami]);
  // Without the backup's record of changes too.
  assert.deepEqual(S.joinDevice({ ...moved, sync: undefined }, device).groups.filter((g) => g.gid), []);
});

test('the narrower AI settings: asking each time against a time limit that still runs is off', () => {
  const at = 1000;
  const a = { ...EMPTY_AI, all: { read: true }, friends: { [Y]: { read: 'ask' } } };
  const b = { ...EMPTY_AI, all: { read: true } };
  for (const got of [P.narrowerAi(a, b, at), P.narrowerAi(b, a, at)]) assert.deepEqual(got.friends[Y], { read: 'ask' }, 'a chat that set nothing follows the account');
  const c = { ...EMPTY_AI, all: { read: { until: at + 100 } } };
  const d = { ...EMPTY_AI, all: { read: 'ask' } };
  for (const got of [P.narrowerAi(c, d, at), P.narrowerAi(d, c, at)]) assert.equal(got.all.read, false);
});

test('the narrower AI settings are never wider than either side, now or after the time limits', () => {
  let seed = 12345;
  const rand = (k) => {
    seed = (seed * 48271) % 2147483647;
    return seed % k;
  };
  const at = 100_000;
  const values = [undefined, false, true, 'ask', { until: at - 100 }, { until: at + 100 }, { until: at + 200 }];
  const switches = () => Object.fromEntries(P.AI_ACTIONS.map((a) => [a, values[rand(values.length)]]).filter(([, v]) => v !== undefined));
  const side = () => ({
    all: switches(),
    ais: rand(2) ? { [X]: switches() } : {},
    friends: rand(2) ? { [Y]: switches() } : {},
    peerAis: rand(2) ? { [`${X}>${Z}`]: { until: at + 100 + rand(200) } } : {},
  });
  const rank = { deny: 0, ask: 1, allow: 2 };
  for (let i = 0; i < 3000; i++) {
    const a = side();
    const b = side();
    const got = P.narrowerAi(a, b, at);
    for (const when of [at, at + 1000])
      for (const action of P.AI_ACTIONS) {
        const r = { ai: X, action, friend: Y, peer: { pubkey: Z }, content: { kind: 'text', text: 'はい' }, readOthers: false };
        const may = (p) => rank[P.decideAi(p, r, () => true, when, 3).verdict];
        assert.ok(may(got) <= Math.min(may(a), may(b)), `wider: ${action} at ${when - at}: ${JSON.stringify({ a, b, got })}`);
      }
  }
});

test('taking back a backup with only group marks in the ledger here: the same as no ledger', () => {
  const backup = { lists: lists({ blocked: [X], ai: { ...EMPTY_AI, all: { read: true, send: true } } }), ledger: all(null, lists(), 1000) };
  const got = back(backup, { lists: lists({ blocked: [Z], ai: { ...EMPTY_AI, all: { read: true } } }), ledger: { 'g:g-abc': { at: 2000, local: true } } });
  assert.deepEqual([...got.blocked].sort(), [X, Z], 'a block is lost');
  assert.deepEqual(got.ai.all, { read: true }, 'the wider switch came back');
  assert.deepEqual(Object.keys(got.localMarks), ['g:g-abc']);
});

test('taking back a backup: a group joined again on another device after it was deleted here comes back', () => {
  const group = { id: `${X},${Y}`, name: 'ふる', members: [X, Y] };
  const moved = (at) => ({ contacts: [], groups: [group], blocked: [], ai: EMPTY_AI, sync: { [`g:${group.id}`]: [at, { n: group.name }] } });
  const mark = { at: 2000, local: true };
  // With the rest of a ledger on this device, and with the marks alone.
  for (const ledger of [{ ...all(null, lists(), 1000), [`g:${group.id}`]: mark }, { [`g:${group.id}`]: mark }]) {
    const device = { ...lists(), stamps: [], ledger };
    const got = S.joinDevice(moved(3000), device);
    assert.deepEqual(got.groups.map((g) => g.id), [group.id], 'the group joined again is hidden');
    assert.deepEqual(got.localMarks, {});
    assert.equal(got.sync[`g:${group.id}`][1].n, group.name);
    for (const old of [1000, 2000]) {
      const kept = S.joinDevice(moved(old), device);
      assert.deepEqual(kept.groups, []);
      assert.deepEqual(kept.localMarks, { [`g:${group.id}`]: mark });
      if (ledger['#c']) assert.ok(!(`g:${group.id}` in kept.sync), 'the deletion is sent');
    }
  }
});

test('taking back a backup: a friend\'s mark against AIs stays, whether the device or the backup has it', () => {
  const plain = { pubkey: X, name: 'えっくす' };
  const refusing = { ...plain, noai: true };
  const changed = all(null, lists({ contacts: [plain] }), 1000);
  for (const [onDevice, inBackup] of [[refusing, plain], [plain, refusing]]) {
    const moved = { contacts: [inBackup], groups: [], blocked: [], ai: EMPTY_AI, sync: S.ledgerForBundle(changed) };
    const device = { ...lists({ contacts: [onDevice] }), stamps: [], ledger: changed };
    const paths = {
      merged: S.joinDevice(moved, device),
      'no record in the backup': S.joinDevice({ ...moved, sync: undefined }, device),
      'no record on the device': S.joinDevice(moved, { ...device, ledger: null }),
      'only marks of deleted groups': S.joinDevice(moved, { ...device, ledger: { 'g:g-abc': { at: 2000, local: true } } }),
    };
    for (const [path, got] of Object.entries(paths))
      assert.equal(got.contacts[0].noai, true, `${path}, mark ${onDevice.noai ? 'on the device' : 'in the backup'}`);
  }
});

test('the time of the last profile card stays with a friend when the lists are rebuilt', () => {
  const mine = lists({ contacts: [{ pubkey: X, name: 'X さん', noai: true, cardAt: 1234 }] });
  const out = S.materialize(all(null, mine, 1000), mine);
  assert.equal(out.contacts[0].cardAt, 1234);
});

test('the record of cards from the future stays with a friend, and is not in the ledger', () => {
  const clock = { ids: [{ id: 'abcdef0123456789', at: 5000 }], ahead: { at: 5000, noai: true } };
  const mine = lists({ contacts: [{ pubkey: X, name: 'X さん', noai: true, cardAt: 1234, clock }] });
  const ledger = all(null, mine, 1000);
  assert.deepEqual(S.materialize(ledger, mine).contacts[0].clock, clock);
  const sent = JSON.stringify([ledger, S.ledgerForBundle(ledger)]);
  assert.ok(!sent.includes('abcdef0123456789') && !sent.includes('clock'));
});

console.log(`${n} passed`);
