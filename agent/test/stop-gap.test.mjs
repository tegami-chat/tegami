// What was said while the owner's app had this AI stopped is never answered and never becomes an
// ask to the owner: not right away, not after resume, not after a restart, and not when the
// gateway was off and gets "stop, message, resume" all at once, in the worst order.
// Run: node test/stop-gap.test.mjs (starts the dev relay on RELAY_PORT, default 7570).
import { allow, giveCard } from './give-card.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as nip17 from 'nostr-tools/nip17';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import * as nip59 from 'nostr-tools/nip59';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';

useWebSocketImplementation(WebSocket);
const ROOT = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.RELAY_PORT || 7570);
const RELAY = `ws://localhost:${PORT}`;
const HTTP = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
async function until(pred, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return false;
}

const TOOLS = mkdtempSync(join(tmpdir(), 'tegami-stopgap-ai-'));
const PROMPTS = join(TOOLS, 'prompts.txt');
const fake = join(TOOLS, 'fake-ai.mjs');
writeFileSync(
  fake,
  `import { appendFileSync } from 'node:fs';
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  appendFileSync(${JSON.stringify(PROMPTS)}, s + '\\n=====\\n');
  process.stdout.write('re: ' + s.split('--- 新しいメッセージ ---').at(-1).split('\\n\\n')[0].trim());
});
`,
);
const prompts = () => (existsSync(PROMPTS) ? readFileSync(PROMPTS, 'utf8') : '');
const HOME = mkdtempSync(join(tmpdir(), 'tegami-stopgap-'));

const relay = spawn(process.execPath, [join(ROOT, '../client/dev/relay.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
for (let i = 0; i < 100 && !(await fetch(HTTP).then(() => true, () => false)); i++) await sleep(100);
let watch;
const pools = [];
try {
  const env = { ...process.env, TEGAMI_AGENT_HOME: HOME, TEGAMI_RELAYS: RELAY, TEGAMI_SECRET_STORE: 'plain' };
  const cli = (...args) => execFileSync(process.execPath, [join(ROOT, 'agent.mjs'), ...args], { env, encoding: 'utf8' });
  const ai = nip19.decode(cli('init', '--name', '試験のAI').match(/npub1[0-9a-z]+/)[0]).data;

  const user = () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const pool = new SimplePool();
    pools.push(pool);
    const onauth = async (t) => finalizeEvent(t, sk);
    pool.automaticallyAuth = () => onauth;
    const inbox = [];
    const asks = [];
    pool.subscribe([RELAY], { kinds: [1059], '#p': [pk] }, {
      onauth,
      onevent(w) {
        const r = nip17.unwrapEvent(w, sk);
        if (r.kind === 25071) asks.push(JSON.parse(r.content));
        else if (r.kind === 14 && r.pubkey !== pk) inbox.push(r.content);
      },
    });
    // `wrapAt` sets the envelope's time: the relay hands the newest envelope over first.
    const say = async (content, { kind = 14, at = now(), wrapAt = at } = {}) => {
      const rumor = nip59.createRumor({ kind, content, tags: [['p', ai]], created_at: at }, sk);
      const seal = nip59.createSeal(rumor, sk, ai);
      const k = generateSecretKey();
      const wrap = finalizeEvent({ kind: 1059, created_at: wrapAt, tags: [['p', ai]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, ai)) }, k);
      await Promise.any(pool.publish([RELAY], wrap, { onauth }));
    };
    const appStop = (stop, at, wrapAt) => say(JSON.stringify({ v: 1, stop, at }), { kind: 25069, at, wrapAt });
    return { sk, pk, npub: nip19.npubEncode(pk), inbox, asks, say, appStop };
  };
  const owner = user();
  const friend = user();
  for (const u of [owner, friend, { pk: ai }]) await fetch(`${HTTP}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: u.pk }) });
  const body = '{}';
  const url = `${HTTP}/register`;
  const auth = finalizeEvent({ kind: 27235, created_at: now(), content: '', tags: [['u', url], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')]] }, owner.sk);
  const code = (await (await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, body })).json()).code;
  cli('add', `https://app.tegami.chat/i#${owner.npub}&n=${encodeURIComponent('テストA')}&c=${code}`, '--trust');
  cli('add', friend.npub, '--name', 'テストB');
  giveCard(HOME, owner.sk, ai);
  allow(HOME, [friend.pk]);
  cli('setting', 'modelCheck', 'off');
  // The friend is not a first reply: before approve-each, this AI would answer them by itself.
  process.env.TEGAMI_AGENT_HOME = HOME;
  process.env.TEGAMI_SECRET_STORE = 'plain';
  const { Agent } = await import('../lib.mjs');
  new Agent('x').markSentTo(friend.pk);

  let out = '';
  const start = async () => {
    const from = out.length;
    watch = spawn(process.execPath, [join(ROOT, 'agent.mjs'), 'watch', '--command', `node "${fake}"`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    watch.stdout.on('data', (d) => (out += d));
    watch.stderr.on('data', (d) => (out += d));
    if (!(await until(() => out.slice(from).includes('is listening'), 60_000))) throw new Error(`the watcher did not start: ${out}`);
  };
  const stopWatch = async () => {
    const gone = new Promise((r) => watch.once('exit', r));
    watch.kill();
    await gone;
  };
  /** Every reply or ask that carries `words`. */
  const answered = (words) => [...owner.inbox, ...friend.inbox, ...owner.asks.map((a) => a.text)].filter((t) => t.includes(words));

  // ---------- the gateway is running ----------
  await start();
  await owner.appStop(true, now());
  await until(() => out.includes('stopped by the owner'));
  await sleep(1100);
  await friend.say('止めている間の友だちの文A');
  await owner.say('止めている間の持ち主の文A');
  await sleep(2500);
  check('running, stopped: no reply and no ask', !answered('止めている間').length);
  await sleep(1100);
  await owner.appStop(false, now());
  await until(() => out.includes('resumed by the owner'));
  await sleep(3000);
  check('running, resumed: nothing for what came while stopped', !answered('止めている間').length);
  await stopWatch();
  await start();
  await sleep(4000);
  check('after a restart: the friend gets no reply and the owner no ask for what came while stopped', !answered('止めている間の友だちの文A').length);
  check('after a restart: the owner gets no reply for what came while stopped', !answered('止めている間の持ち主の文A').length);
  check('the AI was never handed what came while stopped', !prompts().includes('止めている間'));
  await sleep(1100);
  await owner.say('再開の後の持ち主の文A');
  check('what comes after resume is answered', await until(() => answered('再開の後の持ち主の文A').length > 0));

  // ---------- the gateway was off: stop, messages and resume all arrive at once ----------
  await sleep(2000);
  await stopWatch();
  await sleep(1100);
  const t = now();
  // The worst order: the messages first, then resume, then stop (envelope times, newest first).
  await friend.say('止めている間の友だちの文B', { at: t + 1, wrapAt: t });
  await owner.say('止めている間の持ち主の文B', { at: t + 1, wrapAt: t - 1 });
  await owner.appStop(false, t + 2, t - 100);
  await owner.appStop(true, t, t - 200);
  await sleep(3500);
  await start();
  await sleep(6000);
  check('off: the friend gets no reply and the owner no ask for what came while stopped', !answered('止めている間の友だちの文B').length);
  check('off: the owner gets no reply for what came while stopped', !answered('止めている間の持ち主の文B').length);
  await owner.say('再開の後の持ち主の文B');
  check('off: what comes after resume is answered', await until(() => answered('再開の後の持ち主の文B').length > 0));
  await stopWatch();
  await start();
  await sleep(4000);
  check('off, restarted again: still nothing for what came while stopped', !answered('止めている間').length);
} finally {
  watch?.kill();
  for (const p of pools) p.close([RELAY]);
  relay.kill();
  await sleep(500);
  for (const d of [HOME, TOOLS]) rmSync(d, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
