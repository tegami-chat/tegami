// Unit tests for whom the screens say a friend AI may answer (src/lib/ai-people.ts).
// Run:  node test/ai-people.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';

// The app imports its own files without an extension ("./storage"); add ".ts" for Node.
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
process.env.EXPO_PUBLIC_TEGAMI_AI_STAGE = '3';
const A = await import('../src/lib/at-rest.ts');
await A.openAtRest('main', new Uint8Array(32).fill(1));
const { peopleAiMayAnswer, peopleAiMayRead } = await import('../src/lib/ai-actions.ts');
const { forwardKeepsFromAi } = await import('../src/lib/forward.ts');
const { AI_PEOPLE_WORDS, splitAiPeople, aiDraftSummary, aiPeopleSummary, aisThatMayAnswer } = await import('../src/lib/ai-people.ts');

const key = (c) => c.repeat(64);
const AI = key('a');
const contacts = [
  { pubkey: AI, name: 'うちのAI', model: 'Anthropic Claude', mine: true },
  { pubkey: key('b'), name: 'テストB' },
  { pubkey: key('c'), name: 'テストC' },
  { pubkey: key('d'), name: 'テストD' },
  { pubkey: key('e'), name: 'よそのAI', model: 'Anthropic Claude' },
];
const persons = contacts.slice(1, 4);
const keys = (list) => list.map((c) => c.pubkey).sort();

const on = { contacts: true, read: true, draft: true, send: false };
const readOnly = { contacts: true, read: true, draft: false, send: false };
const off = { contacts: false, read: false, draft: false, send: false };
const choices = [undefined, off, readOnly, on];

let n = 0;
const ok = (name) => console.log(`ok ${++n} ${name}`);

let combos = 0;
for (const all of [off, on]) {
  for (const own of choices) {
    for (const b of choices) {
      for (const c of choices) {
        for (const blocked of [[], [key('b')]]) {
          for (const stopped of [false, true]) {
            const p = { all, ais: own ? { [AI]: own } : {}, friends: {}, peerAis: {} };
            if (b) p.friends[key('b')] = b;
            if (c) p.friends[key('c')] = c;
            // The same conditions as the list the app sends (lib/tegami.tsx).
            const sent = stopped ? [] : peopleAiMayAnswer(p, AI, persons.filter((x) => !blocked.includes(x.pubkey)).map((x) => x.pubkey));
            const got = splitAiPeople(p, AI, contacts, blocked, stopped);
            assert.deepEqual(keys(got.may), [...sent].sort());
            assert.deepEqual(keys([...got.may, ...got.not]), keys(persons));
            assert.equal(got.me, !stopped);
            for (const friend of persons) {
              assert.equal(aisThatMayAnswer(p, friend.pubkey, contacts, blocked, stopped).length, sent.includes(friend.pubkey) ? 1 : 0);
            }
            combos++;
          }
        }
      }
    }
  }
}
ok(`the two sides agree with the list sent to the AI (${combos} combinations)`);

const [B, C] = [key('b'), key('c')];
const perms = (all, friends = {}) => ({ all, ais: {}, friends, peerAis: {} });
assert.deepEqual(peopleAiMayAnswer(perms(on, { [B]: readOnly }), AI, [B, C]), [C]);
assert.deepEqual(peopleAiMayAnswer(perms(readOnly), AI, [B, C]), []);
ok('a person the AI may only read is not on the reply list');

const draftOnly = { ...on, read: false };
assert.deepEqual(peopleAiMayAnswer(perms(on, { [B]: draftOnly }), AI, [B, C]), [C]);
assert.deepEqual(peopleAiMayAnswer(perms(draftOnly), AI, [B, C]), []);
ok('drafting on with reading off does not put a person on the reply list');

assert.deepEqual(peopleAiMayAnswer(perms(on), AI, [B, C]), [B, C]);
ok('a person the AI may read and write for is on the reply list');

assert.deepEqual(peopleAiMayRead(perms(on, { [B]: readOnly }), AI, [B, C]), [B, C]);
const kept = (from, permissions) =>
  forwardKeepsFromAi({ from, text: 'こんにちは' }, { me: key('9'), contacts, target: AI, blocked: [], permissions });
assert.equal(kept(B, perms(on, { [B]: readOnly })), false);
assert.equal(kept(B, perms(on, { [B]: off })), true);
ok('forwarding still counts a person the AI may only read');

assert.equal(aiPeopleSummary(true, []), '自分');
assert.equal(aiPeopleSummary(true, ['テストB']), '自分、テストB');
assert.equal(aiPeopleSummary(true, ['テストB', 'テストC', 'テストD']), '自分と友だち3人');
assert.equal(aiPeopleSummary(false, []), 'なし');
// The "does not answer" row with nobody of mine on it still has strangers.
assert.equal(aiPeopleSummary(false, [], AI_PEOPLE_WORDS.others), '友だちではない人');
assert.equal(aiPeopleSummary(false, ['テストC'], AI_PEOPLE_WORDS.others), '友だち1人');
assert.equal(AI_PEOPLE_WORDS.nowHeading('うちのAI'), 'うちのAIがすぐ返事をする相手');
assert.equal(AI_PEOPLE_WORDS.mayHeading('うちのAI'), 'うちのAIが返事の下書きを作る相手');
assert.equal(AI_PEOPLE_WORDS.notHeading('うちのAI'), 'うちのAIが返事をしない相手');
assert.equal(aiDraftSummary([]), 'なし');
assert.equal(aiDraftSummary(['テストB']), 'テストB');
assert.equal(aiDraftSummary(['テストB', 'テストC']), '友だち2人');
assert.equal(aiPeopleSummary(false, ['テストC', 'テストD']), '友だち2人');
ok('a row says one side in a few words');

assert.deepEqual(aisThatMayAnswer({ all: on, ais: {}, friends: {}, peerAis: {} }, key('b'), contacts, [AI], false), []);
ok('a blocked AI of mine is not named');
