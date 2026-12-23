// A "stop" pressed while the connection is down: nothing goes out after the connection
// comes back until the relay has been read again.
//   node test/reconnect-stop.test.mjs
import net from 'node:net';
import { harness, now, sleep } from './mcp-harness.mjs';

const RELAY_PORT = Number(process.env.RELAY_PORT ?? 7640);
const h = await harness();
let failed = 0;
const check = (name, ok, more = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${more && !ok ? ` (${more})` : ''}`);
  if (!ok) failed++;
};

// Between the agent and the relay, so that the line can be cut and can answer slowly.
let socks = new Set();
let server;
let slow = 0;
const up = () =>
  new Promise((done) => {
    server = net.createServer((c) => {
      const s = net.connect(RELAY_PORT, 'localhost');
      socks.add(c).add(s);
      c.pipe(s);
      s.on('data', (d) => (slow ? setTimeout(() => c.writable && c.write(d), slow) : c.write(d)));
      c.on('error', () => {});
      s.on('error', () => {});
      c.on('close', () => s.destroy());
      s.on('close', () => c.destroy());
    });
    server.listen(RELAY_PORT + 1, 'localhost', done);
  });
const down = () =>
  new Promise((done) => {
    for (const s of socks) s.destroy();
    socks = new Set();
    server.close(done);
  });
const outcome = (p) => p.then(() => 'sent', (e) => String(e.message).slice(0, 60));

try {
  await up();
  process.env.TEGAMI_RELAYS = `ws://localhost:${RELAY_PORT + 1}`;
  const { Agent, STOP_KIND } = await import('../lib.mjs');
  const press = (stop) => h.owner.say(JSON.stringify({ v: 1, stop, at: now() }), { kind: STOP_KIND });
  const agent = new Agent();
  await agent.connect();
  check('sends while connected', (await outcome(agent.send(h.owner.pk, 'one'))) === 'sent');

  await down();
  await sleep(500);
  const during = outcome(agent.send(h.owner.pk, 'asked while the line was down'));
  await press(true);
  await sleep(1100);
  slow = 1000;
  await up();
  const after = outcome(agent.send(h.owner.pk, 'asked right after it came back'));
  const results = await Promise.all([during, after]);
  check('a send asked while down does not go out', /Stopped by your owner/.test(results[0]), results[0]);
  check('a send right after the reconnect does not go out', /Stopped by your owner/.test(results[1]), results[1]);
  await sleep(2000);
  check('the owner got only the first', h.owner.inbox.join() === 'one', h.owner.inbox.join(' / '));

  slow = 0;
  await sleep(1100);
  await press(false);
  for (let i = 0; i < 40 && agent.stopped; i++) await sleep(250);
  check('the new subscription hears the resume', !agent.stopped);
  await down();
  await sleep(500);
  let from = Date.now();
  await agent.connect();
  let took = Date.now() - from;
  check('with no relay, connect() goes on after 8 seconds', took > 7500 && took < 10000, `${took} ms`);
  from = Date.now();
  const waiting = agent.connect();
  setTimeout(() => agent.close(), 500);
  await waiting;
  took = Date.now() - from;
  check('close() lets go of who is waiting', took < 2000, `${took} ms`);
  server = undefined;
} catch (e) {
  console.log('FAIL', e);
  failed++;
} finally {
  if (server) await down();
  await h.close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
