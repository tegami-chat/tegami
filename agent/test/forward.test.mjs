// A message of the owner's that is kept from AIs (the ["noai"] tag: what the app puts on a forward
// of someone else's words) is not read, and the owner is told once; anyone else gets silence.
// The AI is a stand-in command that writes down every prompt it gets.
// Run: node test/forward.test.mjs (starts the dev relay on RELAY_PORT, default 7481).
import { allow, giveCard } from './give-card.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as nip17 from 'nostr-tools/nip17';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';

useWebSocketImplementation(WebSocket);
const ROOT = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.RELAY_PORT || 7481);
const RELAY = `ws://localhost:${PORT}`;
const HTTP = `http://localhost:${PORT}`;
const NOTICE = '返事をしない相手が書いた文か、「AIに読ませない」が付いた文なので、読みませんでした。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
async function until(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return false;
}

const TOOLS = mkdtempSync(join(tmpdir(), 'tegami-forward-ai-'));
const PROMPTS = join(TOOLS, 'prompts.txt');
const fake = join(TOOLS, 'fake-ai.mjs');
writeFileSync(
  fake,
  `import { appendFileSync } from 'node:fs';
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  appendFileSync(${JSON.stringify(PROMPTS)}, s + '\\n=====\\n');
  process.stdout.write('ok');
});
`,
);
const prompts = () => (existsSync(PROMPTS) ? readFileSync(PROMPTS, 'utf8') : '');
const calls = () => prompts().split('=====').length - 1;
const HOME = mkdtempSync(join(tmpdir(), 'tegami-forward-'));
const filesWith = (dir, needle) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name)).includes(needle))
    .map((e) => e.name);

const PROFILE = 10100;
const relay = spawn(process.execPath, [join(ROOT, '../client/dev/relay.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await sleep(800);
let watch;
const pools = [];
try {
  const env = { ...process.env, TEGAMI_AGENT_HOME: HOME, TEGAMI_RELAYS: RELAY, TEGAMI_SECRET_STORE: 'plain' };
  const cli = (...args) => execFileSync(process.execPath, [join(ROOT, 'agent.mjs'), ...args], { env, encoding: 'utf8' });
  const ai = nip19.decode(cli('init', '--name', '試験のAI', '--model', 'Fake').match(/npub1[0-9a-z]+/)[0]).data;

  const user = () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const pool = new SimplePool();
    pools.push(pool);
    const onauth = async (t) => finalizeEvent(t, sk);
    pool.automaticallyAuth = () => onauth;
    const inbox = [];
    pool.subscribe([RELAY], { kinds: [1059], '#p': [pk] }, {
      onauth,
      onevent(w) {
        const r = nip17.unwrapEvent(w, sk);
        if (r.pubkey !== pk && !inbox.some((x) => x.id === r.id)) inbox.push(r);
      },
    });
    const say = async (content, tags = [], kind = 14) => {
      const rumor = nip59.createRumor({ kind, content, tags: [['p', ai], ...tags], created_at: Math.floor(Date.now() / 1000) }, sk);
      const wrap = nip59.createWrap(nip59.createSeal(rumor, sk, ai), ai);
      await Promise.any(pool.publish([RELAY], wrap, { onauth }));
      return wrap;
    };
    const again = (wrap) => Promise.any(pool.publish([RELAY], wrap, { onauth }));
    return { sk, pk, npub: nip19.npubEncode(pk), inbox, say, again };
  };
  const owner = user();
  const friend = user();
  for (const u of [owner, friend]) await fetch(`${HTTP}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: u.pk }) });
  const body = '{}';
  const url = `${HTTP}/register`;
  const auth = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')]] }, owner.sk);
  const code = (await (await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, body })).json()).code;
  cli('add', `https://app.tegami.chat/i#${owner.npub}&n=${encodeURIComponent('テストA')}&c=${code}`, '--trust');
  cli('add', friend.npub, '--name', 'テストB');
  giveCard(HOME, owner.sk, ai);
  allow(HOME, [friend.pk]);
  cli('setting', 'modelCheck', 'off');

  let out = '';
  const start = async () => {
    const from = out.length;
    watch = spawn(process.execPath, [join(ROOT, 'agent.mjs'), 'watch', '--command', `node "${fake}"`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    watch.stdout.on('data', (d) => (out += d));
    watch.stderr.on('data', (d) => (out += d));
    if (!(await until(() => out.slice(from).includes('is listening')))) throw new Error(`the watcher did not start: ${out}`);
  };
  const stopWatch = async () => {
    const gone = new Promise((r) => watch.once('exit', r));
    watch.kill();
    await gone;
  };
  await start();
  const notices = () => owner.inbox.filter((r) => r.kind === 14 && r.content === NOTICE);

  const secret = 'ひみつの合言葉はむらさきいも';
  const wrap = await owner.say(secret, [['noai']]);
  check('the owner is told that a message kept from AIs was not read', await until(() => notices().length === 1));
  await owner.again(wrap);
  await sleep(1500);
  check('the same message delivered again gets no second notice', notices().length === 1);
  check('the AI was not asked', calls() === 0);

  const theirs = 'ともだちの秘密の予定はみどりがめ';
  await friend.say(theirs, [['noai']]);
  await sleep(2500);
  check('a friend gets nothing for a message kept from AIs', friend.inbox.filter((r) => r.kind === 14).length === 0 && notices().length === 1 && calls() === 0);
  await friend.say('これは読んでいい文');
  check('the same friend is on the list: an unmarked message reaches the AI', await until(() => prompts().includes('これは読んでいい文')));

  await stopWatch();
  await start();
  await sleep(2500);
  check('a restart sends no second notice', notices().length === 1);

  await owner.say('普通の質問');
  check('the owner is still answered', await until(() => owner.inbox.some((r) => r.content === 'ok')));
  // 「相手のAIに読ませない」 for the whole account is about other people's AIs: the owner's own AI still reads.
  await owner.say(JSON.stringify({ name: 'テストA', noai: true }), [], PROFILE);
  await friend.say(JSON.stringify({ name: 'テストB', noai: true }), [], PROFILE);
  await sleep(1500);
  await owner.say('全体でオンにした後の質問');
  await friend.say('全体でオンにした後のともだちの文');
  check("the owner's account-wide switch does not close their own AI", await until(() => prompts().includes('全体でオンにした後の質問')));
  await sleep(1500);
  check("a friend's account-wide switch does", !prompts().includes('全体でオンにした後のともだちの文') && notices().length === 1);
  for (const [who, words] of [['the owner', secret], ['the friend', theirs]]) {
    check(`the words of ${who} are in no prompt`, !prompts().includes(words));
    check(`the words of ${who} are in no file of the AI`, filesWith(HOME, words).length === 0);
    check(`the words of ${who} are not in the watcher's output`, !out.includes(words));
  }
  check('the notice carries none of the message', notices()[0].content === NOTICE);

  cli('stop');
  await owner.say('止めている間の文', [['noai']]);
  await sleep(2500);
  check('nothing is sent while stopped', notices().length === 1);
} finally {
  watch?.kill();
  for (const p of pools) p.close([RELAY]);
  relay.kill();
  await sleep(500);
  for (const d of [HOME, TOOLS]) rmSync(d, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
