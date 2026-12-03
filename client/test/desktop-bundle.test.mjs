// Unit tests for the desktop bundle (src/lib/desktop-bundle.ts): the sealed keys of all accounts.
// Run:  node test/desktop-bundle.test.mjs   (Node 24 strips the TypeScript types)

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

const { bundleKeyFromPrf, sealBundle, openBundle, verifyEntries, keyMatches, BUNDLE_SALT } = await import('../src/lib/desktop-bundle.ts');
const { getPublicKey, generateSecretKey } = await import('nostr-tools/pure');
const { bytesToHex } = await import('nostr-tools/utils');

let n = 0;
async function test(name, fn) {
  await fn();
  n++;
  console.log(`ok   ${name}`);
}

const entry = () => {
  const sk = generateSecretKey();
  return { pubkey: getPublicKey(sk), sk: bytesToHex(sk) };
};
const prf = (b) => new Uint8Array(32).fill(b);
const a = entry();
const b = entry();
const map = { main: a, '1a2b3c4d': b };
const pubkeyOf = (id) => map[id]?.pubkey;

await test('seal then open gives the same keys back; the sealed text holds no key', async () => {
  const key = await bundleKeyFromPrf(prf(1));
  const rec = await sealBundle(map, key, 'cred');
  assert.equal(rec.v, 1);
  assert.equal(rec.credentialId, 'cred');
  const text = JSON.stringify(rec);
  assert.ok(!text.includes(a.sk) && !text.includes(b.sk), 'a secret key is in the sealed record');
  assert.deepEqual(await openBundle(rec, key), map);
});

await test('the same bundle sealed twice differs (a new iv each time)', async () => {
  const key = await bundleKeyFromPrf(prf(1));
  const r1 = await sealBundle(map, key, 'c');
  const r2 = await sealBundle(map, key, 'c');
  assert.notEqual(r1.iv, r2.iv);
  assert.notEqual(r1.ciphertext, r2.ciphertext);
});

await test('another passkey output or changed data does not open', async () => {
  const rec = await sealBundle(map, await bundleKeyFromPrf(prf(1)), 'c');
  await assert.rejects(openBundle(rec, await bundleKeyFromPrf(prf(2))));
  const flipped = { ...rec, ciphertext: (rec.ciphertext[0] === 'A' ? 'B' : 'A') + rec.ciphertext.slice(1) };
  await assert.rejects(openBundle(flipped, await bundleKeyFromPrf(prf(1))));
});

await test('the bundle salt is its own (not the vault salts)', () => {
  const text = new TextDecoder().decode(BUNDLE_SALT);
  assert.equal(text, 'tegami/desktop-bundle/v1');
});

await test('verifyEntries keeps entries whose key derives the stored public key and matches the accounts list', () => {
  const out = verifyEntries(map, pubkeyOf);
  assert.deepEqual(Object.keys(out).sort(), ['1a2b3c4d', 'main']);
});

await test('verifyEntries drops an entry whose secret key is not the stored public key', () => {
  const evil = { pubkey: a.pubkey, sk: b.sk };
  assert.equal(keyMatches(evil.sk, evil.pubkey), false);
  assert.deepEqual(Object.keys(verifyEntries({ main: evil, '1a2b3c4d': b }, pubkeyOf)), ['1a2b3c4d']);
});

await test('verifyEntries drops an entry whose public key is not the one in the accounts list (or an unknown account)', () => {
  const other = entry(); // a consistent pair, but the list says another key for that account
  const out = verifyEntries({ main: other, '1a2b3c4d': b, ffff: entry() }, pubkeyOf);
  assert.deepEqual(Object.keys(out), ['1a2b3c4d']);
});

await test('keyMatches refuses a malformed secret key', () => {
  assert.equal(keyMatches('zz', a.pubkey), false);
  assert.equal(keyMatches('', a.pubkey), false);
});

console.log(`\n${n} passed`);
