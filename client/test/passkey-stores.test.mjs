// Unit tests for the passkey store names (src/lib/passkey-stores.ts).
// Run:  node test/passkey-stores.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';

const P = await import('../src/lib/passkey-stores.ts');

const authData = (uuid, flags = 0x45) => {
  const b = new Uint8Array(37 + 16 + 20);
  b[32] = flags;
  const hex = uuid.replace(/-/g, '');
  for (let i = 0; i < 16; i++) b[37 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return b.buffer;
};

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`  ok    ${name}`);
};

test('the AAGUID is read from the authenticator data and named', () => {
  const id = '08987058-cadc-4b81-b6e1-30de50dcbe96';
  assert.equal(P.aaguidToKeep(authData(id)), id);
  assert.equal(P.passkeyStoreName(id), 'Windows Hello');
  assert.equal(P.passkeyStoreName('BADA5566-A7AA-401F-BD96-45619A55120D'), '1Password');
});

test('all zeros is kept as unknown and shows no store; an unlisted one shows none either', () => {
  assert.equal(P.aaguidToKeep(authData('00000000-0000-0000-0000-000000000000')), P.AAGUID_UNKNOWN);
  assert.equal(P.passkeyStoreName(P.AAGUID_UNKNOWN), undefined);
  assert.equal(P.passkeyStoreName('11111111-2222-3333-4444-555555555555'), undefined);
  assert.equal(P.passkeyStoreName(undefined), undefined);
});

test('data without attested credential data or too short gives none', () => {
  assert.equal(P.aaguidToKeep(authData('08987058-cadc-4b81-b6e1-30de50dcbe96', 0x01)), undefined);
  assert.equal(P.aaguidToKeep(new ArrayBuffer(10)), undefined);
  assert.equal(P.aaguidToKeep(undefined), undefined);
});

console.log(`${n} passed`);
