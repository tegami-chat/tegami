// A gateway (`agent.mjs watch`) on a dev relay with an owner and a friend, for the tests of what the
// watcher does with the programs and backends it runs (halt, leftover, broken-backend, log-words).
import { allow, giveCard } from './give-card.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as nip17 from 'nostr-tools/nip17';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import * as nip59 from 'nostr-tools/nip59';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';

useWebSocketImplementation(WebSocket);
export const ROOT = resolve(import.meta.dirname, '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Math.floor(Date.now() / 1000);
export async function until(pred, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return false;
}
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * A program standing in for an AI. It notes its process number in `pids` and what it was handed in
 * `prompts`; then it waits `ms` (only for requests that contain `when`) and prints `reply`.
 */
export function slowAi(folder) {
  const script = join(folder, 'slow-ai.mjs');
  const pids = join(folder, 'pids.txt');
  const prompts = join(folder, 'prompts.txt');
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs';
const [ms, when = '', reply = 'へんじ'] = process.argv.slice(2);
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  appendFileSync(${JSON.stringify(prompts)}, s + '\\n=====\\n');
  const slow = !when || s.includes(when);
  if (slow) appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
  setTimeout(() => process.stdout.write(/OUTGOING MESSAGE/.test(s) ? 'SAFE: ok' : reply), slow ? Number(ms) : 0);
});
`,
  );
  const list = () => (existsSync(pids) ? readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  return {
    line: (ms, when = '', reply = 'へんじ') => `node "${script}" ${ms} "${when}" "${reply}"`,
    pids: list,
    prompts: () => (existsSync(prompts) ? readFileSync(prompts, 'utf8') : ''),
    /** Ends what a failed test left running (only programs this stand-in started). */
    cleanUp: () => list().filter(alive).forEach((p) => process.kill(p)),
  };
}

export async function setup(defaultPort, { friendName = 'テストB' } = {}) {
  // One connection per request: the CLI runs block this process longer than the relay keeps an idle one.
  const http = (url, opts = {}) => fetch(url, { ...opts, headers: { ...opts.headers, Connection: 'close' } });
  const PORT = Number(process.env.RELAY_PORT || defaultPort);
  const RELAY = `ws://localhost:${PORT}`;
  const HTTP = `http://localhost:${PORT}`;
  const HOME = mkdtempSync(join(tmpdir(), 'tegami-gw-'));
  const TOOLS = mkdtempSync(join(tmpdir(), 'tegami-gw-ai-'));
  const env = { ...process.env, TEGAMI_AGENT_HOME: HOME, TEGAMI_AGENTS_ROOT: join(TOOLS, 'agents'), TEGAMI_RELAYS: RELAY, TEGAMI_SECRET_STORE: 'plain' };
  Object.assign(process.env, env);
  if (await http(HTTP).then(() => true, () => false)) throw new Error(`port ${PORT} is in use`);
  const relay = spawn(process.execPath, [join(ROOT, '../client/dev/relay.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !(await http(HTTP).then(() => true, () => false)); i++) await sleep(100);
  const pools = [];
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
    const drafts = [];
    const seen = new Set();
    pool.subscribe([RELAY], { kinds: [1059], '#p': [pk] }, {
      onauth,
      onevent(w) {
        if (seen.has(w.id)) return;
        seen.add(w.id);
        const r = nip17.unwrapEvent(w, sk);
        if (r.kind === 25071) asks.push(JSON.parse(r.content));
        else if (r.kind === 25061) drafts.push(r.content);
        else if (r.kind === 14 && r.pubkey !== pk) inbox.push(r.content);
      },
    });
    const say = async (content, { kind = 14, at = now(), expire } = {}) => {
      const rumor = nip59.createRumor({ kind, content, tags: [['p', ai]], created_at: at }, sk);
      const seal = nip59.createSeal(rumor, sk, ai);
      const k = generateSecretKey();
      const tags = [['p', ai], ...(expire ? [['expiration', String(now() + expire)]] : [])];
      const wrap = finalizeEvent({ kind: 1059, created_at: now(), tags, content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, ai)) }, k);
      await Promise.any(pool.publish([RELAY], wrap, { onauth }));
    };
    const appStop = (stop) => say(JSON.stringify({ v: 1, stop, at: now() }), { kind: 25069 });
    const askDraft = (messages) => say(JSON.stringify({ v: 1, friend: 'ともだち', me: 'テストA', messages }), { kind: 25060, expire: 600 });
    return { sk, pk, npub: nip19.npubEncode(pk), inbox, asks, drafts, say, appStop, askDraft };
  };
  const owner = user();
  const friend = user();
  for (const u of [owner, friend, { pk: ai }]) await http(`${HTTP}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: u.pk }) });
  const body = '{}';
  const url = `${HTTP}/register`;
  const auth = finalizeEvent({ kind: 27235, created_at: now(), content: '', tags: [['u', url], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')]] }, owner.sk);
  const code = (await (await http(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, body })).json()).code;
  cli('add', `https://app.tegami.chat/i#${owner.npub}&n=${encodeURIComponent('テストA')}&c=${code}`, '--trust');
  cli('add', friend.npub, '--name', friendName);
  giveCard(HOME, owner.sk, ai);
  allow(HOME, [friend.pk]);
  const { Agent } = await import('../lib.mjs');
  new Agent('x').markSentTo(friend.pk);

  let watch = null;
  const h = { HOME, TOOLS, env, ai, owner, friend, cli, out: '' };
  /** Starts the watcher; `ipc`: with a channel that stands in for the desktop app's (send 'stop' or 'SIGINT'). */
  h.start = async (command, { ipc = false } = {}) => {
    const from = h.out.length;
    let args = [join(ROOT, 'agent.mjs'), 'watch', ...(command ? ['--command', command] : []), '--log', join(HOME, 'watch.log')];
    if (ipc) {
      const shell = join(TOOLS, 'shell.mjs');
      writeFileSync(
        shell,
        `import { EventEmitter } from 'node:events';
process.parentPort = new EventEmitter();
process.on('message', (m) => (m.type === 'SIGINT' ? process.emit('SIGINT', 'SIGINT') : process.parentPort.emit('message', { data: m })));
process.argv = [process.argv[0], ${JSON.stringify(args[0])}, ...process.argv.slice(2)];
await import(${JSON.stringify(pathToFileURL(args[0]).href)});
`,
      );
      args = [shell, ...args.slice(1)];
    }
    watch = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])] });
    watch.stdout.on('data', (d) => (h.out += d));
    watch.stderr.on('data', (d) => (h.out += d));
    if (!(await until(() => h.out.slice(from).includes('is listening'), 60_000))) throw new Error(`the watcher did not start: ${h.out}`);
    return watch;
  };
  h.exited = () => watch.exitCode !== null || watch.signalCode !== null;
  h.stopWatch = async () => {
    if (!watch || h.exited()) return;
    const gone = new Promise((r) => watch.once('exit', r));
    watch.kill();
    await gone;
  };
  h.close = async () => {
    await h.stopWatch();
    for (const p of pools) p.close([RELAY]);
    relay.kill();
    await sleep(800);
    for (const d of [HOME, TOOLS]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  };
  return h;
}
