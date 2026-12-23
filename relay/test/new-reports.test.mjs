// admin.mjs new-reports: says how many reports are new, never what they say.
// Usage (fresh relay: wrangler dev with .dev.vars): RELAY=ws://127.0.0.1:8787 node test/new-reports.test.mjs
// The operator folder is a temporary one (TEGAMI_ADMIN_DIR) holding the test admin key.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nip19 } from 'nostr-tools';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { ADMIN, HTTP, signedPost, trust } from './join.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const script = fileURLToPath(new URL('../scripts/admin.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'tegami-admin-test-'));
const stranger = mkdtempSync(join(tmpdir(), 'tegami-admin-test-'));
const writeKey = (folder, sk) => writeFileSync(join(folder, 'key.json'), JSON.stringify({ secret: Buffer.from(sk).toString('hex') }));
writeKey(dir, ADMIN);
writeKey(stranger, generateSecretKey());
const markFile = join(dir, 'last-report.json');
const mark = () => (existsSync(markFile) ? readFileSync(markFile, 'utf8') : null);

/** Runs admin.mjs as the operator would. Returns { code, out } (stdout and stderr together). */
const run = (args, { url = HTTP, folder = dir } = {}) =>
  new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { env: { ...process.env, TEGAMI_ADMIN_DIR: folder, TEGAMI_RELAY_URL: url } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, out: (stdout + stderr).trim() }),
    );
  });
const show = (r) => (console.log(`     [exit ${r.code}] ${r.out}`), r);
const none = (r) => r.code === 0 && r.out === 'No new reports.';
const counted = (r, words) => r.code === 10 && r.out === `${words}. Read with: node scripts/admin.mjs reports`;
const unchecked = (r) => r.code === 1 && r.out.startsWith('Could not check for new reports') && !r.out.includes('No new reports');

const reporter = generateSecretKey();
await trust(reporter);
const report = (reported, extra = {}) => signedPost('/report', reporter, { pubkey: reported, reason: 'scam', ...extra });
const scammer = getPublicKey(generateSecretKey());
const secretText = 'ひみつの本文 secret-words';

check('a relay without reports: nothing new (needs a fresh relay)', none(show(await run(['new-reports']))));

await report(scammer, { messages: [{ text: secretText, at: Math.floor(Date.now() / 1000) }] });
const first = show(await run(['new-reports']));
check('one report: only the number', counted(first, '1 new report'));
const hidden = [secretText, 'secret-words', 'scam', scammer, nip19.npubEncode(scammer), getPublicKey(reporter)];
check('…no message, reason or key in the output', hidden.every((h) => !first.out.includes(h)));
check('…and checking again still says so', counted(await run(['new-reports']), '1 new report'));
check('…without leaving a mark', mark() === null);

await run(['reports', scammer]);
check('reading the reports about one key leaves no mark', mark() === null && counted(await run(['new-reports']), '1 new report'));

const all = await run(['reports']);
check('reports lists the report', all.code === 0 && all.out.includes(secretText));
const saved = JSON.parse(mark());
check('…and remembers only its id and time, under this relay', Object.keys(saved).join() === HTTP && Object.keys(saved[HTTP]).join() === 'id,created_at');
check('…after which nothing is new', none(show(await run(['new-reports']))));
check('the mark of another relay does not count here', counted(await run(['new-reports'], { url: HTTP.includes('127.0.0.1') ? HTTP.replace('127.0.0.1', 'localhost') : HTTP.replace('localhost', '127.0.0.1') }), '1 new report'));

await report(getPublicKey(generateSecretKey()));
check('a later report is the one new one', counted(show(await run(['new-reports'])), '1 new report'));
await report(getPublicKey(generateSecretKey()));
check('two are counted', counted(show(await run(['new-reports'])), '2 new reports'));

// A relay created anew starts its ids over: a mark with a high id and an older time.
writeFileSync(markFile, JSON.stringify({ [HTTP]: { id: 1_000_000, created_at: 1_000 } }));
check('ids that start over are not missed', counted(await run(['new-reports']), '3 new reports'));
writeFileSync(markFile, 'broken');
check('a broken mark file counts everything', counted(await run(['new-reports']), '3 new reports'));

check('a relay that does not answer: exit 1, not "nothing new"', unchecked(show(await run(['new-reports'], { url: 'http://127.0.0.1:7624' }))));
check('a key that is not the operator: exit 1', unchecked(await run(['new-reports'], { folder: stranger })));
check('a folder without a key: exit 1', unchecked(await run(['new-reports'], { folder: join(dir, 'missing') })));

// A stand-in relay, for answers the real one is too slow to produce here.
let answer = '';
const fake = createServer((req, res) => res.end(answer));
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${fake.address().port}`;
const listed = (n) => JSON.stringify({ reports: Array.from({ length: n }, (_, i) => ({ id: 500 - i, created_at: 2_000 })), counts: {} });
answer = listed(199);
check('199 listed and all new', counted(await run(['new-reports'], { url }), '199 new reports'));
answer = listed(200);
check('all 200 listed are new: "200 or more"', counted(show(await run(['new-reports'], { url })), '200 or more new reports'));
answer = secretText;
const odd = await run(['new-reports'], { url });
check('an answer that is not JSON: exit 1, its words not shown', unchecked(odd) && !odd.out.includes('secret'));
answer = '{}';
check('an answer without reports: exit 1', unchecked(await run(['new-reports'], { url })));
fake.close();

rmSync(dir, { recursive: true, force: true });
rmSync(stranger, { recursive: true, force: true });
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
