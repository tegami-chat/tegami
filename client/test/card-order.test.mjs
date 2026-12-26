// Unit tests for which profile card holds (src/lib/card-order.ts).
// Run:  node test/card-order.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const C = await import('../src/lib/card-order.ts');

const NOW = 1_800_000_000;
let serial = 0;
/** A card made at `at` saying `noai` (undefined: nothing about it). */
const card = (at, noai) => ({ id: `${String(++serial).padStart(16, '0')}${'f'.repeat(48)}`, at, noai });

/** The record after `c` arrived at `now`: the same one when the card changes nothing. */
function take(rec, c, now = NOW) {
  const j = C.judgeCard(rec, c, now);
  if (!j) return rec;
  return { at: j.at, ...(j.noai ? { noai: true } : {}), ...(j.clock ? { clock: j.clock } : {}) };
}
const all = (cards, rec = {}, now = NOW) => cards.reduce((r, c, i) => take(r, c, now + i), rec);
const marked = (r) => r.noai === true;

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('a card from the future and an ordinary one: the mark stays, in either order', () => {
  for (const at of [NOW - 10, NOW]) {
    const F = card(NOW + 3600, false);
    const c = card(at, true);
    const one = all([F, c]);
    const two = all([c, F]);
    assert.equal(marked(one), true);
    assert.equal(marked(two), true);
  }
});

test('the future card handed out again does not take the mark off, before its time or after', () => {
  const F = card(NOW + 3600, false);
  const c = card(NOW - 10, true);
  const rec = all([F, c]);
  for (const now of [NOW + 10, NOW + 7200]) {
    assert.equal(C.judgeCard(rec, F, now), null);
    assert.equal(marked(take(rec, c, now)), true);
  }
});

test('an ordinary card made after the future one arrived takes the mark off, or puts it on', () => {
  for (const before of [true, false]) {
    const rec = all([card(NOW + 3600, before)]);
    const after = take(rec, card(NOW + 5, !before), NOW + 5);
    assert.equal(marked(after), !before);
    assert.equal(after.at, NOW + 5);
    assert.equal(after.clock.ahead, undefined);
  }
});

test('a marked future card, then an unmarked card made later: off, and the future card again leaves it off', () => {
  const F = card(NOW + 3600, true);
  let rec = take({}, F);
  assert.equal(marked(rec), true);
  rec = take(rec, card(NOW + 3, false), NOW + 3);
  assert.equal(marked(rec), false);
  for (const now of [NOW + 100, NOW + 7200]) assert.equal(marked(take(rec, F, now)), false);
  // A card that says nothing about the mark (an older app) leaves it on.
  const silent = take(take({}, F), card(NOW + 3, undefined), NOW + 3);
  assert.equal(marked(silent), true);
});

test('a friend whose clock stays ahead can take the mark off with a later card', () => {
  const F1 = card(NOW + 3600, true);
  const F2 = card(NOW + 3700, false);
  const rec = all([F1, F2]);
  assert.equal(marked(rec), false);
  assert.equal(marked(all([F1, F2], rec, NOW + 50)), false);
  // The other order: the older one can only add.
  assert.equal(marked(all([F2, F1])), true);
});

test('once taken off, an older marked card does not bring it back', () => {
  const C0 = card(NOW - 100, true);
  const F = card(NOW + 3600, false);
  const rec = all([C0, F, card(NOW + 5, false)]);
  assert.equal(marked(rec), false);
  assert.equal(marked(take(rec, C0, NOW + 100)), false);
});

test('a record of an earlier version with a time in the future: a mark works, and can be taken off', () => {
  const old = { at: NOW + 3600 };
  const settled = C.settleCard(old, NOW);
  assert.equal(settled.at, NOW);
  assert.deepEqual(settled.clock.ahead, { at: NOW + 3600 });
  assert.equal(C.settleCard(settled, NOW + 9), settled);
  const on = take(settled, card(NOW - 5, true), NOW + 5);
  assert.equal(marked(on), true);
  assert.equal(marked(take(on, card(NOW + 10, false), NOW + 10)), false);
  // The same without settling first.
  assert.equal(marked(take(old, card(NOW - 5, true))), true);
  const plain = { at: NOW - 5 };
  assert.equal(C.settleCard(plain, NOW), plain);
});

test('a clock of my own that was ahead: the time of arrival is not left in the future', () => {
  const rec = all([card(NOW + 3600, true)]);
  assert.equal(C.settleCard(rec, NOW - 500).at, NOW - 500);
});

test('a forgotten future card handed out after its time does not take the mark off', () => {
  const first = card(NOW + 3600, false);
  const later = Array.from({ length: 20 }, (_, i) => card(NOW + 3601 + i, true));
  const rec = all([first, ...later]);
  assert.equal(rec.clock.ids.length, C.AHEAD_IDS);
  assert.equal(rec.clock.lost, NOW + 3600);
  assert.equal(marked(rec), true);
  assert.equal(C.judgeCard(rec, first, NOW + 100_000), null);
  // A forgotten one that says「読ませない」still adds it.
  const bare = { at: NOW, clock: { ids: [], lost: NOW + 10 } };
  const j = C.judgeCard(bare, card(NOW + 5, true), NOW + 100);
  assert.deepEqual([j.noai, j.at, j.show], [true, NOW, false]);
  // The card just taken in is never the one forgotten.
  const older = card(NOW + 3000, false);
  assert.equal(take(rec, older).clock.ids.some((x) => older.id.startsWith(x.id)), true);
});

test('show: the name and picture come from the card only when it is the newest that can be told', () => {
  assert.equal(C.judgeCard({}, card(NOW, false), NOW).show, true);
  const rec = all([card(NOW + 3600, false)]);
  assert.equal(C.judgeCard(rec, card(NOW - 5, false), NOW).show, false);
  assert.equal(C.judgeCard(rec, card(NOW + 3500, false), NOW).show, false);
  assert.equal(C.judgeCard(rec, card(NOW + 3700, false), NOW).show, true);
  assert.equal(C.judgeCard(rec, card(NOW + 5, false), NOW + 5).show, true);
  assert.equal(C.judgeCard({ at: NOW }, card(NOW - 1, true), NOW), null);
});

test('up to 60 seconds ahead is an ordinary card', () => {
  assert.equal(take({}, card(NOW + 60, false)).clock, undefined);
  assert.equal(take({}, card(NOW + 61, false)).clock.ahead.at, NOW + 61);
});

const norm = (r) => [r.at ?? 0, !!r.noai, r.clock?.ids ?? [], r.clock?.lost ?? null, r.clock?.ahead ?? null, r.clock?.usual ?? null];
const same = (a, b) => assert.deepEqual(norm(a), norm(b));
const join = (a, b, now = NOW + 20) => {
  const ab = C.joinCards(a, b, now);
  same(ab, C.joinCards(b, a, now));
  return ab;
};

test('two tabs: joined the same way from either side, and a itself when nothing changes', () => {
  const a = all([card(NOW - 5, true), card(NOW + 3600, false)]);
  assert.equal(C.joinCards(a, a, NOW + 20), a);
  assert.equal(C.joinCards(a, {}, NOW + 20), a);
  const older = all([card(NOW - 50, false)]);
  const newer = all([card(NOW - 5, true)]);
  assert.equal(join(older, newer).at, NOW - 5);
  assert.equal(marked(join(older, newer)), true);
  // Ordinary cards of the same second: either mark.
  assert.equal(marked(join({ at: NOW }, { at: NOW, noai: true })), true);
});

test('two tabs: the newer future card, the earlier time of arrival, and both ids', () => {
  const F1 = card(NOW + 3600, true);
  const F2 = card(NOW + 3700, false);
  const early = take({}, F1, NOW);
  const late = take({}, F1, NOW + 9);
  assert.equal(join(early, late).at, NOW);
  const two = join(early, take({}, F2, NOW + 9));
  assert.deepEqual([two.at, two.clock.ahead.at, two.clock.ids.length, marked(two)], [NOW + 9, NOW + 3700, 2, false]);
});

test('two tabs: a future column one of them dropped stays dropped', () => {
  const with_ = take({}, card(NOW + 3600, true), NOW);
  const without = take(with_, card(NOW + 5, false), NOW + 5);
  const joined = join(with_, without);
  assert.deepEqual([joined.at, marked(joined), joined.clock.ahead], [NOW + 5, false, undefined]);
  // One that only never saw it keeps it.
  const never = join(with_, { at: NOW - 5 });
  assert.equal(never.clock.ahead.at, NOW + 3600);
  assert.equal(marked(never), true);
});

test('two tabs: the ids are held to the limit', () => {
  const many = (from) => all(Array.from({ length: 15 }, (_, i) => card(from + i, false)));
  const out = join(many(NOW + 1000), many(NOW + 2000));
  assert.equal(out.clock.ids.length, C.AHEAD_IDS);
  assert.equal(out.clock.lost, NOW + 1009);
});

test('a mark put on a record from outside (a move to a new key) stays', () => {
  const moved = { ...all([card(NOW + 3600, false)]), noai: true };
  assert.equal(marked(take(moved, card(NOW + 3500, false))), true);
  assert.equal(marked(take(moved, card(NOW + 3700, undefined))), true);
  assert.equal(marked(join(moved, {})), true);
  assert.equal(marked(take({ noai: true }, card(NOW + 3600, false))), true);
  assert.equal(marked(join({ noai: true }, { noai: true, at: NOW })), true);
});

function* orders(list) {
  if (list.length < 2) return yield list;
  for (let i = 0; i < list.length; i++) for (const rest of orders(list.toSpliced(i, 1))) yield [list[i], ...rest];
}

test('every order of two ordinary and two future cards: the newest ordinary mark stays', () => {
  for (const says of [[false, false], [false, true], [true, false], [true, true]]) {
    const cards = [card(NOW - 100, false), card(NOW - 10, true), card(NOW + 3600, says[0]), card(NOW + 3700, says[1])];
    for (const order of orders(cards)) {
      let rec = all(order);
      assert.equal(marked(rec), true, `${says} ${order.map((c) => c.at - NOW)}`);
      rec = all(order, rec, NOW + 100);
      rec = all(order, rec, NOW + 10_000);
      assert.equal(marked(rec), true, `handed out again: ${says} ${order.map((c) => c.at - NOW)}`);
    }
  }
});

console.log(`${n} passed`);
