// A "stop" still waiting on the relay holds for whoever asks while the connection is being made:
// nothing goes out until the first sync is over, and stopped is looked at again after the wait.
// Run: node test/connect-wait.test.mjs (ports 7650 and 7651, or RELAY_PORT and RELAY_PORT + 1).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { connect, createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { harness, now, sleep } from './mcp-harness.mjs';

process.env.RELAY_PORT ||= '7650';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const refused = (p) => p.then(() => false, (e) => /Stopped by your owner/.test(e.message));

const h = await harness();
const open = [];
// The same relay, 0.7 s away in each direction: the first sync takes a few seconds.
const sockets = [];
const slow = createServer((s) => {
  const t = connect(Number(process.env.RELAY_PORT), 'localhost');
  sockets.push(s, t);
  for (const [from, to] of [[s, t], [t, s]]) from.on('error', () => {}).on('data', (d) => setTimeout(() => to.writable && to.write(d), 700));
});
const slowPort = Number(process.env.RELAY_PORT) + 1;
await new Promise((r) => slow.listen(slowPort, r));
try {
  const { Agent, STOP_KIND } = await import('../lib.mjs');
  const agent = () => {
    const a = new Agent();
    open.push(a);
    return a;
  };
  await h.owner.say(JSON.stringify({ v: 1, stop: true, at: now() }), { kind: STOP_KIND });
  await sleep(500);
  const forget = () => rmSync(join(h.HOME, 'stop.json'), { force: true });

  const a = agent();
  a.connect().catch(() => {});
  await a.connect();
  check('a second connect() waits for the first sync', a.stopped);
  forget();
  check('send() on a new connection hears the stop first', await refused(agent().send(h.owner.pk, '止めた後の一通')));
  forget();
  check('so does an ask to the owner', await refused(agent().askOwner(25064, {}, 1000)));
  forget();
  check('so does a reply draft', await refused(agent().sendDraft(h.owner.pk, 'a'.repeat(64), '止めた後の下書き')));
  await sleep(800);
  check('and nothing reached the owner', !h.owner.inbox.length && !h.owner.rumors.length);

  forget();
  const client = new Client({ name: 'test', version: '0' });
  const env = { ...process.env, TEGAMI_RELAYS: `ws://localhost:${slowPort}` };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, '../agent.mjs'), 'mcp'], env }));
  const call = client.callTool({ name: 'tegami_send', arguments: { to: 'テストB', text: '接続を待つ間に止める' } });
  await sleep(1500);
  h.cli('stop');
  const answer = (await call).content[0].text;
  check('tegami_send: stopped while it waited, it says so', /^Stopped by your owner/.test(answer));
  await client.close();
} finally {
  for (const a of open) a.close();
  slow.close();
  for (const s of sockets) s.destroy();
  await h.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
