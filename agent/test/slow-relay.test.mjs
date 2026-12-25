// A relay too slow to finish the handshake in the library's time: `watch` must not die of it, and
// hears its owner once the relay is quick again.
// Run: node test/slow-relay.test.mjs (ports 7650 and 7651, or RELAY_PORT and RELAY_PORT + 1).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { harness, now, sleep } from './mcp-harness.mjs';

process.env.RELAY_PORT ||= '7650';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const h = await harness();
// The same relay, `delay` ms away in each direction.
let delay = 2000;
const sockets = new Set();
const slow = createServer((s) => {
  const t = connect(Number(process.env.RELAY_PORT), 'localhost');
  for (const [from, to] of [[s, t], [t, s]]) {
    sockets.add(from);
    from.on('error', () => {}).on('data', (d) => (delay ? setTimeout(() => to.writable && to.write(d), delay) : to.write(d)));
    from.on('close', () => to.destroy());
  }
});
const slowPort = Number(process.env.RELAY_PORT) + 1;
await new Promise((r) => slow.listen(slowPort, r));
let out = '';
const watch = spawn(process.execPath, [resolve(import.meta.dirname, '../agent.mjs'), 'watch'], {
  env: { ...process.env, TEGAMI_RELAYS: `ws://localhost:${slowPort}` },
  stdio: ['ignore', 'pipe', 'pipe'],
});
watch.stdout.on('data', (d) => (out += d));
watch.stderr.on('data', (d) => (out += d));
try {
  // Long enough for several tries, each given up on before the answer comes.
  await sleep(20_000);
  check('watch is still running after connections that took too long', watch.exitCode === null);
  delay = 0;
  await h.owner.say(JSON.stringify({ v: 1, stop: true, at: now() }), { kind: 25069 });
  const file = join(h.HOME, 'stop.json');
  const heard = () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).stopped === true;
  for (let i = 0; i < 300 && !heard() && watch.exitCode === null; i++) await sleep(100);
  check('once the relay is quick again it connects and hears the owner', heard());
} finally {
  watch.kill();
  slow.close();
  for (const s of sockets) s.destroy();
  await h.close();
}
if (failures) console.log(out.split('\n').filter((l) => /Error|at .*(pool|websocket)\.js/.test(l)).slice(0, 6).join('\n'));
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
