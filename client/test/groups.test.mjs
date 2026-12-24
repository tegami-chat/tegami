// Unit tests for Tegami groups (src/lib/groups.ts): who may change a group, and which messages belong.
// Run:  node test/groups.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const G = await import('../src/lib/groups.ts');
const { applyGroupState, acceptsMessage, parseGroupState, changeText, canManage, groupRoom, gidOf, groupTagOf } = G;

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const GID = '0123456789abcdef0123456789abcdef';
const friends = new Set([A, B, C]);
const isFriend = (k) => friends.has(k);

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok ${passed} ${name}`);
}
const state = (o) => ({ gid: GID, name: '家族', avatar: null, members: [A, B, C], admins: [], mode: 'open', op: 'create', ...o });

test('room id and tag round trip', () => {
  assert.equal(gidOf(groupRoom(GID)), GID);
  assert.equal(gidOf(`${A},${B}`), null);
  assert.equal(groupTagOf([['p', A], ['tegami-group', GID]]), GID);
  assert.equal(groupTagOf([['tegami-group', 'zz']]), null);
});

test('parse rejects malformed states', () => {
  const ok = parseGroupState(JSON.stringify(state()), () => null);
  assert.equal(ok.members.length, 3);
  assert.equal(parseGroupState('{', () => null), null);
  assert.equal(parseGroupState(JSON.stringify(state({ mode: 'x' })), () => null), null);
  assert.equal(parseGroupState(JSON.stringify(state({ members: ['nope'] })), () => null), null);
  assert.equal(parseGroupState(JSON.stringify(state({ op: 'steal' })), () => null), null);
  // Admins who are not members are dropped.
  assert.deepEqual(parseGroupState(JSON.stringify(state({ admins: [A, D] })), () => null).admins, [A]);
});

test('a new group from a friend is taken; from a stranger it is not', () => {
  const r = applyGroupState(undefined, state(), A, 100, 'x1', B, isFriend);
  assert.deepEqual(r.group.members.sort(), [A, C]);
  assert.equal(r.group.since, 100);
  assert.equal(applyGroupState(undefined, state({ members: [D, B] }), D, 100, 'x1', B, isFriend), null);
  // Not including me: not mine.
  assert.equal(applyGroupState(undefined, state({ members: [A, C] }), A, 100, 'x1', B, isFriend), null);
});

test('neutral group: any member adds and removes; outsiders and old states cannot', () => {
  const g = applyGroupState(undefined, state(), A, 100, 'x1', B, isFriend).group;
  const added = applyGroupState(g, state({ members: [A, B, C, D], op: 'add' }), C, 101, 'x2', B, isFriend);
  assert.ok(added, 'a member could not add');
  assert.deepEqual(added.change.added, [D]);
  assert.equal(applyGroupState(g, state({ members: [A, B], op: 'remove' }), D, 101, 'x2', B, isFriend), null, 'an outsider changed it');
  assert.equal(applyGroupState(g, state({ members: [A, B], op: 'remove' }), C, 99, 'x0', B, isFriend), null, 'an older state won');
  const removed = applyGroupState(g, state({ members: [A, B], op: 'remove' }), A, 102, 'x3', B, isFriend);
  assert.deepEqual(removed.change.removed, [C]);
  assert.deepEqual(removed.group.past, [C]);
});

test('group with admins: only admins change it; anyone may leave; the last admin is replaced', () => {
  const s0 = state({ mode: 'admin', admins: [A] });
  const g = applyGroupState(undefined, s0, A, 100, 'x1', B, isFriend).group;
  assert.equal(canManage(g, B), false);
  assert.equal(canManage({ ...g, members: [B, C] }, A), true);
  assert.equal(applyGroupState(g, { ...s0, members: [A, B, C, D], op: 'add' }, C, 101, 'x2', B, isFriend), null, 'a non-admin added someone');
  assert.equal(applyGroupState(g, { ...s0, admins: [A, C], op: 'admin' }, C, 101, 'x2', B, isFriend), null, 'a non-admin made themselves admin');
  // A new device cannot be fooled by a state whose author is not one of its admins.
  assert.equal(applyGroupState(undefined, { ...s0, admins: [A] }, C, 100, 'x1', B, isFriend), null);
  // Mode cannot be flipped by a later state.
  const open = applyGroupState(g, { ...s0, mode: 'open', admins: [], op: 'rename', name: '新' }, A, 101, 'x2', B, isFriend);
  assert.equal(open.group.mode, 'admin');
  assert.deepEqual(open.group.admins, [A]);
  // C leaves: only C goes, whatever the state says.
  const left = applyGroupState(g, { ...s0, members: [C], op: 'leave' }, C, 102, 'x3', B, isFriend);
  assert.deepEqual(left.group.members, [A]);
  // The only admin leaves: someone else takes over.
  const noAdmin = applyGroupState(g, { ...s0, op: 'leave' }, A, 102, 'x3', B, isFriend);
  assert.deepEqual(noAdmin.group.admins, [B]);
});

test('removed: I am marked as no longer in it', () => {
  const g = applyGroupState(undefined, state(), A, 100, 'x1', B, isFriend).group;
  const r = applyGroupState(g, state({ members: [A, C], op: 'remove' }), A, 101, 'x2', B, isFriend);
  assert.equal(r.group.left, true);
  assert.equal(canManage(r.group, B), false);
});

test('messages: members only, nothing from before I joined, a removed member only before removal', () => {
  const g0 = applyGroupState(undefined, state({ members: [A, B] }), A, 100, 'x1', A, isFriend).group;
  const g1 = applyGroupState(g0, state({ members: [A, B, C], op: 'add' }), A, 110, 'x2', C, isFriend);
  assert.equal(g1, null, 'C does not have the group yet, so it is new to C');
  const forC = applyGroupState(undefined, state({ members: [A, B, C], op: 'add' }), A, 110, 'x2', C, isFriend).group;
  assert.equal(acceptsMessage(forC, A, 105, C), false, 'C reads a message from before C was added');
  assert.equal(acceptsMessage(forC, A, 111, C), true);
  assert.equal(acceptsMessage(forC, D, 111, C), false, 'an outsider writes in it');
  const g2 = applyGroupState(g0, state({ members: [A], op: 'remove' }), A, 120, 'x3', A, isFriend).group;
  assert.equal(acceptsMessage(g2, B, 119, A), true, 'a message B wrote before removal');
  assert.equal(acceptsMessage(g2, B, 121, A), false, 'a message B wrote after removal');
});

test('someone just added sees "added me"; a late older state moves the join time back', () => {
  const forD = applyGroupState(undefined, state({ members: [A, B, C, D], op: 'add' }), A, 110, 'x2', D, isFriend);
  assert.deepEqual(forD.change.added, [D]);
  const renamed = applyGroupState(forD.group, state({ members: [A, B, C, D], op: 'rename' }), B, 120, 'x3', D, isFriend).group;
  assert.equal(renamed.since, 110);
  // D first got the rename (120), then the add (110): D joined at 110.
  const firstRename = applyGroupState(undefined, state({ members: [A, B, C, D], op: 'rename' }), A, 120, 'x3', D, isFriend).group;
  assert.equal(G.earlierJoin(firstRename, state({ members: [A, B, C, D], op: 'add' }), A, 110, D), 110);
  assert.equal(G.earlierJoin(firstRename, state({ members: [A, B, C, D], op: 'add' }), 'e'.repeat(64), 110, D), null, 'an outsider moved it');
});

test('the lines the chat shows', () => {
  const name = (k) => ({ [A]: 'あきら', [B]: 'ぶんた', [C]: 'ちえ' })[k];
  assert.equal(changeText({ op: 'add', by: A, added: [B, C], removed: [], admins: [], name: '' }, name), 'あきらがぶんた、ちえをグループに追加しました。');
  assert.equal(changeText({ op: 'remove', by: A, added: [], removed: [C], admins: [], name: '' }, name), 'あきらがちえをグループから削除しました。');
  assert.equal(changeText({ op: 'leave', by: B, added: [], removed: [B], admins: [], name: '' }, name), 'ぶんたが退会しました。');
  assert.equal(changeText({ op: 'rename', by: A, added: [], removed: [], admins: [], name: '親戚' }, name), 'あきらがグループ名を「親戚」に変更しました。');
});

// ---------- the states read from the old mailbox during a move ----------
const NEW = 'e'.repeat(64);
/** Runs readMovedStates as the move does, on a small set of records. A is the old key. */
function moved(groups, rumors) {
  const rec = { groups: [...groups], cleared: {}, contacts: [{ pubkey: B }, { pubkey: C }], lines: [] };
  const held = new Map(rumors.map((r, i) => [`w${i}`, { rumor: { kind: G.GROUP_KIND, ...r, content: JSON.stringify(r.state) }, open: false }]));
  G.readMovedStates(held, {
    reader: () => ({ me: A, groups: rec.groups.map((g) => G.rekeyed(g, NEW, A)), contacts: rec.contacts, cleared: rec.cleared }),
    accept: () => true,
    validAvatar: () => null,
    nameOf: (k) => k.slice(0, 1),
    drop: (g, at, leftAt) => {
      rec.cleared = { ...rec.cleared, [g.id]: G.clearedUpTo([], g.id, rec.cleared, at, leftAt) };
      rec.groups = rec.groups.filter((x) => x.id !== g.id);
    },
    keep: (g) => (rec.groups = [...rec.groups.filter((x) => x.id !== g.id), g]),
    line: (message) => rec.lines.push(message),
  });
  return rec;
}
const mine = (o) => ({ id: groupRoom(GID), gid: GID, name: '家族', members: [B, C], mode: 'admin', admins: [A], v: 100, vid: 'x1', since: 100, ...o });

test('a group changed during a move keeps the old key as its admin, like one that did not change', () => {
  const rec = moved([mine({ admins: [A, B] })], [{ id: 'x2', pubkey: B, created_at: 200, state: state({ mode: 'admin', admins: [A, B], members: [A, B], op: 'remove' }) }]);
  assert.deepEqual(rec.groups[0].members, [B]);
  assert.deepEqual(rec.groups[0].admins, [A, B]);
  assert.deepEqual(rec.groups[0].past, [C]);
  assert.equal(rec.lines.length, 1);
  // Removed from the group meanwhile: what names me in the past is the old key too.
  const out = moved([mine({ admins: [B] })], [{ id: 'x2', pubkey: B, created_at: 200, state: state({ mode: 'admin', admins: [B], members: [B, C], op: 'remove' }) }]);
  assert.deepEqual(out.groups[0].past, [A]);
});

test('a group left and joined again during a move is there', () => {
  const rec = moved(
    [mine({ admins: [B] })],
    [
      { id: 'x2', pubkey: A, created_at: 200, state: state({ mode: 'admin', admins: [B], members: [B, C], op: 'leave' }) },
      { id: 'x3', pubkey: B, created_at: 300, state: state({ mode: 'admin', admins: [B], members: [A, B, C], op: 'add' }) },
    ],
  );
  assert.equal(rec.cleared[groupRoom(GID)], 200);
  assert.equal(rec.groups.length, 1);
  assert.equal(rec.groups[0].since, 300);
});

test('a group left during a move and not joined again is cleared up to now', () => {
  const now = Math.floor(Date.now() / 1000);
  const rec = moved([mine({ admins: [B] })], [{ id: 'x2', pubkey: A, created_at: 200, state: state({ mode: 'admin', admins: [B], members: [B, C], op: 'leave' }) }]);
  assert.equal(rec.groups.length, 0);
  assert.ok(rec.cleared[groupRoom(GID)] >= now);
});

test('a deleted chat is cleared up to now, and a later clear is never moved back', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.ok(G.clearedUpTo([], 'r', {}) >= now);
  assert.ok(G.clearedUpTo([], 'r', {}) <= now + 1);
  assert.equal(G.clearedUpTo([], 'r', { r: now + 900 }), now + 900);
  assert.equal(G.clearedUpTo([], 'r', { r: 500 }, 200), 500);
});

// The one who changed the group last may have a clock that is ahead: the group's version then is later than
// now, and my leaving is stamped after it.
for (const ahead of [600, -600]) {
  test(`a group left here stays left when an older state comes (version ${ahead} s from now)`, () => {
    const now = Math.floor(Date.now() / 1000);
    const room = groupRoom(GID);
    const v = now + ahead;
    const leftAt = Math.max(now, v + 1);
    const cleared = { [room]: G.clearedUpTo([], room, {}, undefined, leftAt) };
    const records = { me: A, groups: [], contacts: [{ pubkey: B }, { pubkey: C }], cleared };
    const rumor = (at, o) => ({ id: 'y', pubkey: B, created_at: at, content: JSON.stringify(state(o)) });
    assert.equal(G.judgeGroupState(rumor(v, {}), records, () => null), null, 'the group is back');
    // Invited again: that state is later than my leaving.
    assert.ok(G.judgeGroupState(rumor(leftAt + 1, { op: 'add', added: [A] }), records, () => null)?.done, 'cannot be added again');
  });
}

test('left on another device while the version is ahead of now: cleared up to the leaving', () => {
  const now = Math.floor(Date.now() / 1000);
  const rec = moved([mine({ admins: [B], v: now + 600 })], [{ id: 'x2', pubkey: A, created_at: now + 601, state: state({ mode: 'admin', admins: [B], members: [B, C], op: 'leave' }) }]);
  assert.equal(rec.groups.length, 0);
  assert.equal(rec.cleared[groupRoom(GID)], now + 601);
});

test('removed by a clock ahead of now, then the chat deleted: older states do not bring the group back', () => {
  const now = Math.floor(Date.now() / 1000);
  const v = now + 600;
  const room = groupRoom(GID);
  const removed = mine({ mode: 'open', admins: [], v, vid: 'x9', left: true });
  const cleared = { [room]: G.clearedUpTo([], room, {}, undefined, G.leftTime(removed, undefined)) };
  assert.equal(cleared[room], v);
  const records = { me: A, groups: [], contacts: [{ pubkey: B }, { pubkey: C }], cleared };
  const rumor = (at, o) => ({ id: 'y', pubkey: B, created_at: at, content: JSON.stringify(state(o)) });
  for (const o of [{}, { op: 'rename' }]) assert.equal(G.judgeGroupState(rumor(v - 1, o), records, () => null), null, 'the group is back');
  assert.ok(G.judgeGroupState(rumor(v + 1, { op: 'add', added: [A] }), records, () => null)?.done, 'cannot be added again');
  // A group I am still in, and a chat that is no group, stay as they were.
  assert.equal(G.leftTime(mine({ v }), undefined), undefined);
  assert.equal(G.leftTime(undefined, undefined), undefined);
  assert.equal(G.leftTime(mine({ v }), 5), 5);
  // Taken out, added again and left on another device, whose leaving comes first: the later time counts.
  assert.equal(G.leftTime(removed, removed.v + 10), removed.v + 10);
  // Deleting a chat is in lib/tegami.tsx, which does not load here: the call is read in its text.
  const app = readFileSync(new URL('../src/lib/tegami.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('deleteChatRef.current(g.id, until, leftAt)'), 'taking out a group does not hand on the time of the leaving');
  assert.ok(app.includes('clearedUpTo(messagesRef.current, room, clearedRef.current, until, leftTime(groupsRef.current.find((g) => g.id === room), leftAt))'), 'deleting a chat does not ask for the time of the leaving');
});

// Where I leave a group is in lib/tegami.tsx, which does not load here: the calls are read in its text.
test('leaving hands the time of the leaving on, here and when another device left', () => {
  const app = readFileSync(new URL('../src/lib/tegami.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('deleteChatRef.current(room, undefined, at)'), 'my own leaving');
  assert.ok(app.includes('dropGroup(left, undefined, rumor.created_at)'), 'left on another device');
});

// A message I send stays when the app is opened again: its time is after the time the chat was cleared up to.
const kept = (m, cleared) => m.at > (cleared[m.peer] ?? 0);

test('a friend whose clock is ahead: what I send after deleting the chat stays', () => {
  const now = Math.floor(Date.now() / 1000);
  const chat = [{ id: 'theirs', from: 'f', peer: 'r', at: now + 600 }];
  const cleared = { r: G.clearedUpTo(chat, 'r', {}) };
  assert.ok(cleared.r <= now + 1, `cleared ${cleared.r - now} s ahead`);
  assert.ok(kept({ peer: 'r', at: G.sendTime([], 'r', cleared, 'me') }, cleared));
  // What is ahead of that time goes by its id, so that the relay does not bring it back.
  assert.deepEqual(G.aheadOf(chat, 'r', cleared.r), ['theirs']);
});

test('sent in the second the chat was deleted in: it stays, and the same words twice are two messages', () => {
  const now = Math.floor(Date.now() / 1000);
  const cleared = { r: G.clearedUpTo([], 'r', {}) };
  const first = G.sendTime([], 'r', cleared, 'me');
  assert.ok(kept({ peer: 'r', at: first }, cleared));
  const second = G.sendTime([{ from: 'me', peer: 'r', at: first }], 'r', cleared, 'me');
  assert.ok(second !== first, 'the same time, so the same id');
  // Of a friend's later time nothing is taken.
  assert.equal(G.sendTime([{ from: 'f', peer: 'r', at: now + 5000 }], 'r', cleared, 'me'), first);
});

test('a time ahead that an earlier version left: what is sent stays, up to a day', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.ok(kept({ peer: 'r', at: G.sendTime([], 'r', { r: now + 600 }, 'me') }, { r: now + 600 }));
  assert.ok(G.sendTime([], 'r', { r: now + 2 * 86400 }, 'me') <= now + 1);
  assert.ok(G.sendTime([], 'r', {}, 'me') <= now + 1);
});

test('a time given for a send stands unless the chat is cleared up to now or later', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(G.sendTime([], 'r', { r: now - 100 }, 'me', now - 500), now - 500);
  assert.equal(G.sendTime([], 'r', { r: now + 100 }, 'me', now - 500), now + 101);
});

console.log(`${passed} passed`);
