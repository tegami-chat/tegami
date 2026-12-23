// What the watcher wrote while the relay was unread (a "stop" may be there) is not lost: it waits
// and goes out as it is once read, unless a stop came or a draft request ran out meanwhile. What
// changed while it waited counts, also when the relay is read before the first refusal.
//   node test/wait-read.test.mjs  (port 7655, or RELAY_PORT)
import { execFile, fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.RELAY_PORT ?? 7655);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const SCENARIO = process.env.WAIT_READ;
const kit = await import('./line-kit.mjs');
const { Agent, check, fakeRelay, finish, sleep, STOP_KIND } = kit;

if (!SCENARIO) {
  // The two runs of the restart share their folder and keys.
  const shared = mkdtempSync(join(tmpdir(), 'tegami-restart-'));
  const keys = [1, 2].map(() => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')).join();
  const only = process.env.WAIT_ONLY?.split(',');
  for (const name of only ?? ['read', 'hold', 'stop', 'old', 'quick-stop', 'quick-during', 'quick-draft', 'quick-revoke', 'cli', 'broken', 'restart1', 'restart2']) {
    const more = name.startsWith('restart') ? { WAIT_HOME: shared, WAIT_KEYS: keys } : {};
    const code = await new Promise((r) => fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, ...more, WAIT_READ: name } }).on('close', r));
    check(`scenario ${name}`, code === 0, `exit ${code}`);
  }
  rmSync(shared, { recursive: true, force: true });
  finish();
}

const { allow, giveCard } = await import('./give-card.mjs');
const { createGateway } = await import('../gateway.mjs');
const { ALLOW_KIND } = await import('../lib.mjs');
const nip17 = await import('nostr-tools/nip17');
const nip59 = await import('nostr-tools/nip59');
const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');

if (process.env.WAIT_HOME) process.env.TEGAMI_AGENT_HOME = process.env.WAIT_HOME;
const HOME = process.env.TEGAMI_AGENT_HOME;
const [ownerKey, friendKey] = process.env.WAIT_KEYS?.split(',').map((h) => new Uint8Array(Buffer.from(h, 'hex'))) ?? [generateSecretKey(), generateSecretKey()];
const owner = getPublicKey(ownerKey);
const friend = getPublicKey(friendKey);

const agent = new Agent('x');
if (!agent.pubkey) agent.init({ name: 'x' });
agent.addContact({ pubkey: owner, name: 'テストA', trusted: true });
agent.addContact({ pubkey: friend, name: 'テストB', trusted: true });
agent.setOwner(owner);
giveCard(HOME, ownerKey, agent.pubkey);
allow(HOME, [friend]);

const now = () => Math.floor(Date.now() / 1000);
function wrap(key, content, { kind = 14, at = now(), tags = [] } = {}) {
  const rumor = nip59.createRumor({ kind, content, tags: [['p', agent.pubkey], ...tags], created_at: at }, key);
  return nip59.createWrap(nip59.createSeal(rumor, key, agent.pubkey), agent.pubkey);
}
const ask = (at) => wrap(ownerKey, JSON.stringify({ v: 1, friend: 'テストB', me: 'テストA', messages: [{ mine: false, text: 'したがきのもと' }] }), { kind: 25060, at });

// The AI: notes what it was handed and answers at once.
const calls = join(HOME, 'calls.txt');
const script = join(HOME, 'ai.mjs');
writeFileSync(
  script,
  `import { appendFileSync } from 'node:fs';
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify(s) + '\\n');
  setTimeout(() => process.stdout.write('へんじ'), ${SCENARIO === 'hold' ? 3000 : 0});
});
`,
);
const called = (text) => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes(text)).length : 0);
const logFile = join(HOME, 'watch.log');
const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');

// The stored messages come, but never the end of them: unread until subscribed again.
// 'hold' is read at first, and becomes unread while the AI writes.
const R = await fakeRelay(PORT, { noEose: SCENARIO !== 'restart2' && SCENARIO !== 'hold' });
/** What the owner got of what reached the relay. */
const got = () =>
  R.got.flatMap((w) => {
    if (!w.tags.some((t) => t[0] === 'p' && t[1] === owner)) return [];
    const r = nip17.unwrapEvent(w, ownerKey);
    return r.kind === 25062 ? [] : [r];
  });
const texts = (kind) => got().filter((r) => r.kind === kind).map((r) => r.content);

const note = () => wrap(ownerKey, 'よませない', { tags: [['noai']] });
const word = (stop, at = now()) => wrap(ownerKey, JSON.stringify({ v: 1, stop, at }), { kind: STOP_KIND });
const watch = (command = `node "${script}"`) => createGateway(agent).watch({ command: command ?? undefined, logTo: logFile });
/** Words that left for anyone: replies, notices, drafts, asks to approve. */
const words = () => got().filter((r) => [14, 25061, 25071].includes(r.kind));
/** Subscribes again, and this time the relay is read to the end (about 2 s later). */
function readNow(...more) {
  R.events.push(...more);
  R.opt.noEose = false;
  R.cut();
}
async function done() {
  agent.close();
  await R.stop();
  finish();
}

// Read some seconds after the start: within the 8 seconds a send waits for that by itself.
const quick = {
  'quick-stop': ['a stop and a resume', () => wrap(ownerKey, 'もちぬしの文'), () => [word(true, now() - 1), word(false)]],
  'quick-during': ['a message written while stopped', () => wrap(ownerKey, 'もちぬしの文'), () => [word(true, now() - 6), word(false)]],
  'quick-draft': ['a stop and a resume after a draft request', () => ask(now()), () => [word(true, now() - 1), word(false)]],
  'quick-revoke': ['the person taken off the list', () => wrap(friendKey, 'ともだちの文'), () => [wrap(ownerKey, JSON.stringify({ v: 1, at: now(), people: [] }), { kind: ALLOW_KIND })]],
}[SCENARIO];
if (quick) {
  const [name, first, then] = quick;
  R.events.push(first());
  const watching = watch();
  await sleep(2500);
  check('nothing goes while unread', words().length === 0);
  readNow(...then());
  await watching;
  await sleep(2000);
  check(`${name}, read before the first refusal: nothing goes`, words().length === 0, words().map((r) => r.kind).join());
  await done();
}

if (SCENARIO === 'cli') {
  R.events.push(wrap(ownerKey, 'もちぬしの文'));
  await watch();
  await sleep(2000);
  // Not execFileSync: the command tells the owner through the relay, which this process runs.
  const cli = (word) => new Promise((r, no) => execFile(process.execPath, [join(import.meta.dirname, '../agent.mjs'), word], { env: process.env }, (e) => (e ? no(e) : r())));
  await cli('stop');
  await sleep(1500);
  await cli('resume');
  await sleep(1000);
  readNow();
  await sleep(9000);
  check('stopped and resumed at this computer while waiting: nothing goes', words().length === 0, `${words().length}`);
  await done();
}

// A backend that fails while the first connection is still waited for.
if (SCENARIO === 'broken') {
  R.events.push(wrap(ownerKey, 'もちぬしの文'));
  writeFileSync(join(HOME, 'backend.json'), '{');
  const watching = watch(null);
  await sleep(3000);
  readNow();
  await watching;
  await sleep(10_000);
  check('the watcher stays, and the notice of a broken AI goes once', words().filter((r) => r.content.includes('使うAI')).length === 1, `${words().length}`);
  await done();
}

// Ended while the notices wait, and started again: neither is lost, neither comes twice.
if (SCENARIO.startsWith('restart')) {
  // Today's one message to the owner is used up: the next gets the notice of the limit.
  agent.settings.dailyReplies = 1;
  agent.state.sendCount[owner] = { day: new Date().toISOString().slice(0, 10), n: 1 };
  agent.saveState();
  const kept = join(HOME, 'wraps.json');
  if (SCENARIO === 'restart1') writeFileSync(kept, JSON.stringify([note(), wrap(ownerKey, 'もちぬしの文')]));
  R.events.push(...JSON.parse(readFileSync(kept, 'utf8')));
  await watch();
  await sleep(SCENARIO === 'restart1' ? 3000 : 5000);
  if (SCENARIO === 'restart1') check('nothing goes while unread', words().length === 0);
  else {
    const count = (part) => words().filter((r) => r.content.includes(part)).length;
    check('the notice of an unread message comes after the restart, once', count('読みませんでした') === 1, `${count('読みませんでした')}`);
    check('the notice of the day limit comes after the restart, once', count('上限') === 1, `${count('上限')}`);
  }
  await done();
}

if (SCENARIO === 'old') R.events.push(ask(now() - 600 + 6));
// Alone: behind the owner's reply it would be tried only after the relay was read.
else if (SCENARIO === 'hold') R.events.push(wrap(friendKey, 'ともだちの文'));
else {
  R.events.push(wrap(ownerKey, 'もちぬしの文'), wrap(friendKey, 'ともだちの文'), ask(now()));
  for (const text of ['よませない1', 'よませない2']) R.events.push(wrap(ownerKey, text, { tags: [['noai']] }));
}
await createGateway(agent).watch({ command: `node "${script}"`, logTo: logFile });
if (SCENARIO === 'hold') {
  for (let i = 0; i < 100 && !called('ともだちの文'); i++) await sleep(100);
  R.opt.noEose = true;
  R.cut();
  await sleep(8000);
}
// Past connect()'s own 8 seconds: whatever was written has been refused at least once.
await sleep(4000);
check('nothing goes while unread', got().filter((r) => [14, 25061, 25071].includes(r.kind)).length === 0);
if (SCENARIO === 'stop') R.events.push(wrap(ownerKey, JSON.stringify({ v: 1, stop: true, at: now() }), { kind: STOP_KIND }));
R.opt.noEose = false;
R.cut();
await sleep(8000);

const replies = texts(14).filter((t) => t === 'へんじ');
const notices = texts(14).filter((t) => t.includes('読みませんでした'));
const holds = texts(25071).map((c) => JSON.parse(c));
const drafts = texts(25061);
const sum = `replies ${replies.length}, notices ${notices.length}, holds ${holds.length}, drafts ${drafts.length}`;
if (SCENARIO === 'read') {
  check('the reply to the owner goes, once', replies.length === 1, sum);
  check('the ask to approve a reply goes, once', holds.length === 1 && holds[0].to === friend && holds[0].text === 'へんじ', sum);
  check('the draft goes, once', drafts.length === 1, sum);
  check('one notice for two messages kept from AIs', notices.length === 1, sum);
  check('the AI was asked once for each', called('もちぬしの文') === 1 && called('ともだちの文') === 1 && called('したがきのもと') === 1);
  check('the log has no words of anyone', !/の文|へんじ|テスト|よませない/.test(log()), log());
} else if (SCENARIO === 'hold') {
  check('an ask that was refused as unread goes later, once', holds.length === 1 && holds[0].to === friend, sum);
  check('the AI was asked once', called('ともだちの文') === 1);
  check('the log says it waits', /not been read yet: what was written waits/.test(log()), log());
} else if (SCENARIO === 'stop') {
  check('stopped while waiting: nothing goes', replies.length + notices.length + holds.length + drafts.length === 0, sum);
} else {
  check('a draft request that ran out while waiting: no draft', drafts.length === 0, sum);
  check('the log says so', /did not make a reply draft for \S+: the request is too old/.test(log()), log());
}
agent.close();
await R.stop();
finish();
