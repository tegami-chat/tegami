// What the watcher wrote while the relay was unread (a "stop" may be there) is not lost: it waits
// and goes out as it is once read, unless a stop came or a draft request ran out meanwhile.
//   node test/wait-read.test.mjs  (port 7655, or RELAY_PORT)
import { fork } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.RELAY_PORT ?? 7655);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const SCENARIO = process.env.WAIT_READ;
const kit = await import('./line-kit.mjs');
const { Agent, check, fakeRelay, finish, sleep, STOP_KIND } = kit;

if (!SCENARIO) {
  for (const name of ['read', 'hold', 'stop', 'old']) {
    const code = await new Promise((r) => fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, WAIT_READ: name } }).on('close', r));
    check(`scenario ${name}`, code === 0, `exit ${code}`);
  }
  finish();
}

const { allow, giveCard } = await import('./give-card.mjs');
const { createGateway } = await import('../gateway.mjs');
const nip17 = await import('nostr-tools/nip17');
const nip59 = await import('nostr-tools/nip59');
const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');

const HOME = process.env.TEGAMI_AGENT_HOME;
const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const friendKey = generateSecretKey();
const friend = getPublicKey(friendKey);

const agent = new Agent('x');
agent.init({ name: 'x' });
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
  process.stdout.write('へんじ');
});
`,
);
const called = (text) => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((l) => l.includes(text)).length : 0);
const logFile = join(HOME, 'watch.log');
const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');

// The stored messages come, but never the end of them: unread until subscribed again.
const R = await fakeRelay(PORT, { noEose: true });
/** What the owner got of what reached the relay. */
const got = () =>
  R.got.flatMap((w) => {
    if (!w.tags.some((t) => t[0] === 'p' && t[1] === owner)) return [];
    const r = nip17.unwrapEvent(w, ownerKey);
    return r.kind === 25062 ? [] : [r];
  });
const texts = (kind) => got().filter((r) => r.kind === kind).map((r) => r.content);

if (SCENARIO === 'old') R.events.push(ask(now() - 600 + 6));
// Alone: behind the owner's reply it would be tried only after the relay was read.
else if (SCENARIO === 'hold') R.events.push(wrap(friendKey, 'ともだちの文'));
else {
  R.events.push(wrap(ownerKey, 'もちぬしの文'), wrap(friendKey, 'ともだちの文'), ask(now()));
  for (const text of ['よませない1', 'よませない2']) R.events.push(wrap(ownerKey, text, { tags: [['noai']] }));
}
await createGateway(agent).watch({ command: `node "${script}"`, logTo: logFile });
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
  check('the log says it waits, with no words of anyone', /not been read yet: what was written waits/.test(log()) && !/の文|へんじ|テスト|よませない/.test(log()), log());
} else if (SCENARIO === 'hold') {
  check('an ask that was refused as unread goes later, once', holds.length === 1 && holds[0].to === friend, sum);
  check('the AI was asked once', called('ともだちの文') === 1);
} else if (SCENARIO === 'stop') {
  check('stopped while waiting: nothing goes', replies.length + notices.length + holds.length + drafts.length === 0, sum);
} else {
  check('a draft request that ran out while waiting: no draft', drafts.length === 0, sum);
  check('the log says so', /did not make a reply draft for \S+: the request is too old/.test(log()), log());
}
agent.close();
await R.stop();
finish();
