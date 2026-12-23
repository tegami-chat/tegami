// Unit tests for src/lib/added-since.ts.
// Run:  node test/added-since.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const { writtenBeforeAdded } = await import('../src/lib/added-since.ts');

const ADDED = 1_800_000_000;
// A friend whose clock is a few minutes behind, writing right after we added each other.
assert(!writtenBeforeAdded(ADDED - 180, ADDED), 'a friend with a slow clock loses the message');
// What a stranger wrote well before I added them stays hidden.
assert(writtenBeforeAdded(ADDED - 3600, ADDED), 'a message from long before adding shows');
// No time of adding: nothing is hidden.
assert(!writtenBeforeAdded(1, undefined));
console.log('  ok    the time of adding hides only what was written well before it');
