// Writes relay/.dev.vars for local tests: throwaway keys only (a VAPID key, a P-256 key standing in for
// Apple's .p8, the test admin key). .dev.vars is ignored by git. Run from app/relay: node scripts/dev-vars.mjs
// Refuses to overwrite an existing .dev.vars (it may hold something else); pass --force to replace it.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { getPublicKey } from 'nostr-tools/pure';

const file = new URL('../.dev.vars', import.meta.url);
if (existsSync(file) && !process.argv.includes('--force')) {
  console.error('.dev.vars exists; use --force to replace it');
  process.exit(1);
}
const vapid = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
const apns = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
const admin = getPublicKey(createHash('sha256').update('tegami test admin').digest());
const lines = [
  `VAPID_JWK=${JSON.stringify(vapid)}`,
  `APNS_KEY="${apns.trim().replace(/\n/g, '\\n')}"`,
  'APNS_KEY_ID=TESTKEYID1',
  'APNS_TEAM_ID=TESTTEAM01',
  'APNS_HOST=http://127.0.0.1:9921',
  'DEV_PUSH=1',
  `ADMIN_PUBKEYS=${admin}`,
];
writeFileSync(file, lines.join('\n') + '\n');
console.log('wrote .dev.vars');
