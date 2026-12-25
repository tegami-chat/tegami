// The MCP tools while the relay has not been read: nothing is handed to the check, and the answer
// says to try again, not that the owner refused.  node test/mcp-unread.test.mjs (no relay, no AI).
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as nip19 from 'nostr-tools/nip19';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const HOME = process.env.TEGAMI_AGENT_HOME ?? mkdtempSync(join(tmpdir(), 'tegami-mcpunread-'));
Object.assign(process.env, { TEGAMI_AGENT_HOME: HOME, TEGAMI_SECRET_STORE: 'plain' });
const { Agent } = await import('../lib.mjs');
const checked = join(HOME, 'checked');

if (process.argv[2] === 'server') {
  const { startMcp } = await import('../mcp.mjs');
  const agent = new Agent();
  agent.connect = async () => {};
  agent.caughtUp = () => {};
  await startMcp(agent, {
    check: async ({ text }) => {
      appendFileSync(checked, text);
      return { verdict: 'SAFE', reason: '' };
    },
  });
} else {
  let failures = 0;
  const check = (name, ok, more = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${more && !ok ? ` (${more})` : ''}`);
    if (!ok) failures++;
  };
  const owner = getPublicKey(generateSecretKey());
  const peer = getPublicKey(generateSecretKey());
  const agent = new Agent();
  agent.init({ name: 'テストAI' });
  agent.addContact({ pubkey: owner, name: 'テストA', trusted: true });
  agent.setOwner(owner);
  agent.state.peerAis[peer] = { until: Math.floor(Date.now() / 1000) + 3600, limit: 5, name: 'よそ' };
  agent.saveState();
  const client = new Client({ name: 't', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(import.meta.url), 'server'], env: { ...process.env }, stderr: 'ignore' }));
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
    const ask = await call('tegami_talk_to_ai', { ai: nip19.npubEncode(getPublicKey(generateSecretKey())) });
    check('asking for another AI says the relay is not read yet', /has not been read yet/.test(ask), ask);
    const sent = await call('tegami_send', { to: 'よそ', text: 'hello' });
    check('a send says the relay is not read yet', /has not been read yet/.test(sent), sent);
    check('and the words were not handed to the check', !existsSync(checked));
  } finally {
    await client.close();
    rmSync(HOME, { recursive: true, force: true });
  }
  console.log(failures ? `${failures} failed` : 'all passed');
  process.exit(failures ? 1 : 0);
}
