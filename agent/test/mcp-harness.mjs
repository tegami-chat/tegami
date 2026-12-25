// For tests that talk to `tegami-agent mcp`: a dev relay, one AI, an owner, and people who write to it.
import { allow, giveCard } from './give-card.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Math.floor(Date.now() / 1000);

export async function harness() {
  const PORT = Number(process.env.RELAY_PORT || 7640);
  const RELAY = `ws://localhost:${PORT}`;
  const HTTP = `http://localhost:${PORT}`;
  const up = () => fetch(HTTP).then(() => true, () => false);
  if (await up()) throw new Error(`port ${PORT} is in use`);
  const HOME = mkdtempSync(join(tmpdir(), 'tegami-mcp-'));
  Object.assign(process.env, { TEGAMI_AGENT_HOME: HOME, TEGAMI_AGENTS_ROOT: HOME, TEGAMI_RELAYS: RELAY, TEGAMI_SECRET_STORE: 'plain' });
  const env = { ...process.env };
  const relay = spawn(process.execPath, [join(ROOT, '../client/dev/relay.mjs')], { env: { ...env, PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !(await up()); i++) await sleep(100);
  const cli = (...args) => execFileSync(process.execPath, [join(ROOT, 'agent.mjs'), ...args], { env, encoding: 'utf8' });
  const ai = nip19.decode(cli('init', '--name', '試験のAI').match(/npub1[0-9a-z]+/)[0]).data;
  const pools = [];
  const clients = [];

  const user = () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const pool = new SimplePool();
    pools.push(pool);
    const onauth = async (t) => finalizeEvent(t, sk);
    pool.automaticallyAuth = () => onauth;
    const inbox = [];
    const rumors = [];
    pool.subscribe([RELAY], { kinds: [1059], '#p': [pk] }, {
      onauth,
      onevent(w) {
        const r = nip17.unwrapEvent(w, sk);
        if (r.pubkey === pk) return;
        rumors.push(r);
        if (r.kind === 14) inbox.push(r.content);
      },
    });
    const say = async (content, { kind = 14, at = now(), to = [ai] } = {}) => {
      const rumor = nip59.createRumor({ kind, content, tags: to.map((p) => ['p', p]), created_at: at }, sk);
      const seal = nip59.createSeal(rumor, sk, ai);
      const k = generateSecretKey();
      const wrap = finalizeEvent({ kind: 1059, created_at: now(), tags: [['p', ai]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, ai)) }, k);
      await Promise.any(pool.publish([RELAY], wrap, { onauth }));
    };
    return { sk, pk, npub: nip19.npubEncode(pk), inbox, rumors, say };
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

  /** Starts `tegami-agent mcp` and returns call(tool, args) -> the text it answered with. */
  const mcp = async (...args) => {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'agent.mjs'), 'mcp', ...args], env }));
    clients.push(client);
    await sleep(1500);
    return async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
  };

  const close = async () => {
    for (const c of clients) await c.close().catch(() => {});
    for (const p of pools) p.close([RELAY]);
    relay.kill();
    rmSync(HOME, { recursive: true, force: true });
  };
  return { HOME, ai, owner, friend, user, cli, mcp, close };
}
