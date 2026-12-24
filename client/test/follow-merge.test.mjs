// Unit tests for what a tab takes from what another tab of the same account stored.
// Run:  node test/follow-merge.test.mjs   (Node 24 strips the TypeScript types)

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

const { movedContacts } = await import('../src/lib/move.ts');
const { joinDeleted } = await import('../src/lib/history.ts');

// A friend's move accepted in another tab: only that row is taken.
const mine = [{ pubkey: 'old', name: 'Old' }, { pubkey: 'b', name: 'renamed here, not written yet' }, { pubkey: 'added', name: 'new' }];
const stored = [{ pubkey: 'new', name: 'Old', movedFrom: 'old' }, { pubkey: 'b', name: 'B' }];
assert.deepEqual(movedContacts(mine, stored, 'old', 'new'), [stored[0], mine[1], mine[2]]);
// The row is here already: the old one goes.
assert.deepEqual(movedContacts([mine[0], stored[0], mine[1]], stored, 'old', 'new'), [stored[0], mine[1]]);
// Nothing stored for the new key, or no old row here: as it was.
assert.deepEqual(movedContacts(mine, [], 'old', 'new'), mine);
assert.deepEqual(movedContacts([mine[1]], stored, 'old', 'new'), [mine[1]]);
console.log('ok   only the row of the friend who moved is taken from what is stored');

// A mark against AIs stays on the new key, whichever row has it.
const no = (rows) => rows.map((c) => ({ ...c, noai: true }));
const marked = (rows) => rows.find((c) => c.pubkey === 'new').noai === true;
assert.ok(marked(movedContacts(no([mine[0]]), stored, 'old', 'new')), 'only the old row here');
assert.ok(marked(movedContacts([mine[0], ...no([stored[0]])], stored, 'old', 'new')), 'only the new row here');
assert.ok(marked(movedContacts(mine, no([stored[0]]), 'old', 'new')), 'only the stored row');
assert.ok(marked(movedContacts(mine, stored, 'old', 'new', true)), 'only the card of the new key');
assert.ok(!marked(movedContacts(mine, stored, 'old', 'new')), 'nowhere');
console.log('ok   a mark against AIs is not lost with the move');

// Over the limit, what was deleted here last stays: what only the other tab has goes before it.
assert.deepEqual(joinDeleted(['a', 'b', 'c'], [['x', 'a'], ['y']], 4), ['y', 'a', 'b', 'c']);
assert.deepEqual(joinDeleted(['b', 'c'], [['a', 'b'], ['a']], 10), ['a', 'b', 'c']);
console.log('ok   ids deleted here are not pushed out by those of another tab');
