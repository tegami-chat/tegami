// Stamp files that could not be deleted are remembered and deleted later.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/stamp-trash.test.mjs
// X-Test-Fail-Delete and X-Test-Delete-Delay (milliseconds) act on the file store, and POST /test/clean
// runs the clean-up; the relay honours all three only in dev.
import { createHash } from 'node:crypto';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { HTTP, trust } from './join.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function auth(sk, hash, t) {
  const ev = finalizeEvent(
    { kind: 24242, created_at: Math.floor(Date.now() / 1000), content: t, tags: [['t', t], ['x', hash], ['expiration', String(Math.floor(Date.now() / 1000) + 300)]] },
    sk,
  );
  return 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64');
}
const put = (sk, file, headers = {}) => fetch(`${HTTP}/stamp`, { method: 'PUT', body: file, headers: { ...headers, Authorization: auth(sk, sha(file), 'stamp') } });
const del = (sk, hash, headers = {}) => fetch(`${HTTP}/stamp/${hash}`, { method: 'DELETE', headers: { ...headers, Authorization: auth(sk, hash, 'delete') } });
const there = async (hash) => (await fetch(`${HTTP}/stamp/${hash}`)).status;
async function deleteAccount(sk, headers = {}) {
  const text = JSON.stringify({ delete: 'account' });
  const ev = finalizeEvent(
    { kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', `${HTTP}/account`], ['method', 'DELETE'], ['payload', sha(text)]] },
    sk,
  );
  return fetch(`${HTTP}/account`, { method: 'DELETE', body: text, headers: { ...headers, 'Content-Type': 'application/json', Authorization: 'Nostr ' + Buffer.from(JSON.stringify(ev)).toString('base64') } });
}
const FAIL = { 'X-Test-Fail-Delete': '1' };
const clean = async (headers = {}) => {
  const r = await fetch(`${HTTP}/test/clean`, { method: 'POST', headers });
  return r.headers.get('content-type')?.includes('json') ? r.json() : {};
};
const file = (name) => Buffer.from(`${name} ${Math.random()}`.repeat(30));
const member = async () => {
  const sk = generateSecretKey();
  await trust(sk);
  return sk;
};

// Account deletion while the file store fails.
const carol = await member();
const carolFile = file('carol');
check('carol keeps a stamp', (await put(carol, carolFile)).status === 200);
check('the account is deleted although the file cannot be', (await deleteAccount(carol, FAIL)).status === 200);
check('the file is still there', (await there(sha(carolFile))) === 200);
const failed = await clean(FAIL);
check('a clean-up that fails keeps the row', failed.trash === 1 && (await there(sha(carolFile))) === 200);
check('and still sets the next alarm', failed.alarm > Date.now());
const done = await clean();
check('the next clean-up deletes the file and the row', done.trash === 0 && (await there(sha(carolFile))) === 404);

// DELETE /stamp while the file store fails.
const dave = await member();
const daveFile = file('dave');
await put(dave, daveFile);
check('deleting a stamp answers 204 although the file cannot be deleted', (await del(dave, sha(daveFile), FAIL)).status === 204);
check('the file is still there', (await there(sha(daveFile))) === 200);
check('the clean-up deletes it later', (await clean()).trash === 0 && (await there(sha(daveFile))) === 404);

// A file somebody keeps again is left alone.
const erin = await member();
const erinFile = file('erin');
await put(erin, erinFile);
await del(erin, sha(erinFile), FAIL);
check('another key keeps the same file', (await put(await member(), erinFile)).status === 200);
check('the clean-up drops the row and keeps the file', (await clean()).trash === 0 && (await there(sha(erinFile))) === 200);

// The same file is kept again while it is being deleted.
const frank = await member();
const grace = await member();
const raced = file('raced');
await put(frank, raced);
const deleting = del(frank, sha(raced), { 'X-Test-Delete-Delay': '1500' });
await wait(400);
check('keeping it during the delete succeeds', (await put(grace, raced)).status === 200);
check('the delete answers 204', (await deleting).status === 204);
check('the newly kept file is there', (await there(sha(raced))) === 200);

// Only a key that did keep a file puts it on the list.
await clean();
const heidi = await member();
const never = sha(file('never kept'));
check('deleting a stamp the key never kept answers 204', (await del(heidi, never, FAIL)).status === 204);
check('…and lists nothing to delete', (await clean(FAIL)).trash === 0);

// A file that keeps failing goes to the back of the list.
const ivan = await member();
const stuck = file('stuck');
await put(ivan, stuck);
await del(ivan, sha(stuck), FAIL);
const listed = (await clean(FAIL)).since;
await wait(2100);
const tried = await clean(FAIL);
check('a failed clean-up moves the row back', tried.trash === 1 && tried.since > listed);

// The next alarm is set before the clean-up.
const crashed = await clean({ 'X-Test-Crash-Clean': '1' });
check('an alarm whose clean-up fails has already set the next one', crashed.alarm > Date.now() && crashed.trash === 1);
check('…and the next one deletes the file', (await clean()).trash === 0 && (await there(sha(stuck))) === 404);

// Deletions are limited per key.
const judy = await member();
const statuses = [];
for (let i = 0; i < 150; i++) statuses.push((await del(judy, sha(Buffer.from(`${i}`)))).status);
check('a key cannot ask to delete without end (429)', statuses[0] === 204 && statuses.includes(429));

console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
