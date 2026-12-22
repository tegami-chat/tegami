// Unit tests for what a forwarded message carries for AIs (src/lib/forward.ts).
// Run:  node test/forward.test.mjs   (Node 24 strips the TypeScript types)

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

const { forwardKeepsFromAi } = await import('../src/lib/forward.ts');

const [ME, B, C, AI, AI2, THEIR_AI, STRANGER] = ['a', 'b', 'c', 'd', 'e', 'f', '9'].map((x) => x.repeat(64));
const contacts = [
  { pubkey: B },
  { pubkey: C },
  { pubkey: AI, mine: true, model: 'M' },
  { pubkey: AI2, mine: true, model: 'M' },
  { pubkey: THEIR_AI, model: 'M' },
];
// The account lets AI read; each test narrows from here.
const perms = (over = {}) => ({ all: { read: true }, models: {}, ais: {}, friends: {}, peerAis: {}, ...over });
const msg = (from, extra = {}) => ({ from, text: 'こんにちは', ...extra });
const keeps = (m, target, over = {}) => forwardKeepsFromAi(m, { me: ME, contacts, target, blocked: [], permissions: perms(), ...over });

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('a marked message stays marked, whoever wrote it and wherever it goes', () => {
  assert.equal(keeps(msg(B, { noai: true }), AI), true);
  assert.equal(keeps(msg(ME, { noai: true }), AI), true);
  assert.equal(keeps(msg(ME, { noai: true }), C), true);
});
test('a writer who says noai on their profile card stays kept, unless that chat said 「読ませる」', () => {
  const said = contacts.map((c) => (c.pubkey === B ? { ...c, noai: true } : c));
  assert.equal(keeps(msg(B), AI, { contacts: said }), true);
  assert.equal(keeps(msg(B, { aiok: true }), AI, { contacts: said }), false);
});
test('my own words are not marked', () => {
  for (const to of [AI, C, `${B},${C}`, THEIR_AI, 'group:x']) assert.equal(keeps(msg(ME), to), false);
});
test('words of a person my AI may answer go to that AI unmarked', () => {
  assert.equal(keeps(msg(B), AI), false);
  assert.equal(keeps(msg(B), `${AI},${AI2}`), false);
});
test('not when the AI may not answer that person', () => {
  assert.equal(keeps(msg(B), AI, { permissions: perms({ all: {} }) }), true);
  assert.equal(keeps(msg(B), AI, { permissions: perms({ friends: { [B]: { read: false } } }) }), true);
  assert.equal(keeps(msg(B), AI, { permissions: perms({ ais: { [AI]: { read: false } } }) }), true);
  assert.equal(keeps(msg(B), `${AI},${AI2}`, { permissions: perms({ ais: { [AI2]: { read: false } } }) }), true);
});
test('a blocked writer, a stranger and an AI of someone else are not people my AI may answer', () => {
  assert.equal(keeps(msg(B), AI, { blocked: [B] }), true);
  assert.equal(keeps(msg(STRANGER), AI), true);
  assert.equal(keeps(msg(THEIR_AI), AI), true);
});
test('what one of my AIs wrote goes to my AIs unmarked, and to anyone else marked', () => {
  assert.equal(keeps(msg(AI), AI), false);
  assert.equal(keeps(msg(AI), AI2), false);
  assert.equal(keeps(msg(AI), AI2, { blocked: [AI] }), true);
  assert.equal(keeps(msg(AI), C), true);
});
test('to a person, a group, or an AI that is not mine: marked', () => {
  for (const to of [C, B, `${B},${C}`, `${AI},${C}`, 'group:x', THEIR_AI, STRANGER]) assert.equal(keeps(msg(B), to), true, to.slice(0, 8));
});

console.log(`${n} passed`);
