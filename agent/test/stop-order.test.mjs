// Stopped, resumed, and written to after that: answered, in whatever order the relay hands the three
// over, and however long it takes. What was written before the resume stays unanswered. Also: an old
// stop heard late does not lose what is being written, and a stop and resume at this computer within
// a second, while the AI writes, does drop it.
//   node test/stop-order.test.mjs  (port 7654, or RELAY_PORT)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PORT = Number(process.env.RELAY_PORT ?? 7654);
process.env.TEGAMI_RELAYS = `ws://127.0.0.1:${PORT}`;
const { Agent, check, fakeRelay, finish, sleep, STOP_KIND } = await import('./line-kit.mjs');
const { giveCard } = await import('./give-card.mjs');
const { createGateway } = await import('../gateway.mjs');
const nip17 = await import('nostr-tools/nip17');
const nip59 = await import('nostr-tools/nip59');
const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');

const ROOT = process.env.TEGAMI_AGENT_HOME;
const now = () => Math.floor(Date.now() / 1000);
const script = join(ROOT, 'ai.mjs');
writeFileSync(
  script,
  `import { appendFileSync } from 'node:fs';
const [calls, ms] = process.argv.slice(2);
process.stdin.resume().on('end', () => {
  appendFileSync(calls, 'x');
  setTimeout(() => process.stdout.write('へんじ'), Number(ms));
});
`,
);

const R = await fakeRelay(PORT);
let n = 0;
/** An AI friend of its own, with its own owner, all on the one relay. */
async function make() {
  const dir = join(ROOT, `c${n++}`);
  mkdirSync(dir);
  process.env.TEGAMI_AGENT_HOME = dir;
  const key = generateSecretKey();
  const owner = getPublicKey(key);
  const agent = new Agent('x');
  agent.init({ name: 'x' });
  agent.addContact({ pubkey: owner, name: 'テストA', trusted: true });
  agent.setOwner(owner);
  giveCard(dir, key, agent.pubkey);
  // It ran a short while ago: what was written since is looked at.
  agent.state.alive = now() - 100;
  agent.saveState();
  const wrap = (content, kind, at) => {
    const rumor = nip59.createRumor({ kind, content, tags: [['p', agent.pubkey]], created_at: at }, key);
    return nip59.createWrap(nip59.createSeal(rumor, key, agent.pubkey), agent.pubkey);
  };
  const calls = join(dir, 'calls.txt');
  return {
    agent,
    message: (ago) => wrap('ぶん', 14, now() - ago),
    ask: (ago) => wrap(JSON.stringify({ v: 1, friend: 'テストB', me: 'テストA', messages: [{ mine: false, text: 'もと' }] }), 25060, now() - ago),
    word: (stop, ago) => wrap(JSON.stringify({ v: 1, stop, at: now() - ago }), STOP_KIND, now() - ago),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').length : 0),
    watch: (ms = 0) => createGateway(agent).watch({ command: `node "${script}" "${calls}" ${ms}`, logTo: join(dir, 'watch.log') }),
    /** How many replies (14) or drafts (25061) with the AI's words reached the relay. */
    sent: (kind) =>
      R.got.filter((w) => {
        if (!w.tags.some((t) => t[0] === 'p' && t[1] === owner)) return false;
        const r = nip17.unwrapEvent(w, key);
        return r.kind === kind && r.content.includes('へんじ');
      }).length,
  };
}
async function waitFor(pred, ms = 20_000) {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await sleep(50);
}

const ORDERS = [
  ['text', 'stop', 'resume'],
  ['text', 'resume', 'stop'],
  ['stop', 'text', 'resume'],
  ['stop', 'resume', 'text'],
  ['resume', 'text', 'stop'],
  ['resume', 'stop', 'text'],
];
// Stopped 30 s ago and resumed 10 s ago: written after that, while stopped, or before the stop.
const KINDS = [
  ['a message written after the resume', 'message', 2, 14, 1],
  ['a draft asked for after the resume', 'ask', 2, 25061, 1],
  ['a message written while stopped', 'message', 20, 14, 0],
  ['a message written before the stop', 'message', 40, 14, 0],
  ['a draft asked for before the stop', 'ask', 40, 25061, 0],
];
for (const delay of [0, 3000, 11_000]) {
  R.opt.delay = delay;
  const cases = [];
  for (const [kind, what, ago, sends, expected] of KINDS)
    for (const order of ORDERS) {
      const c = await make();
      const events = { text: c[what](ago), stop: c.word(true, 30), resume: c.word(false, 10) };
      R.events.push(...order.map((o) => events[o]));
      cases.push({ kind, order, c, sends, expected });
    }
  const watching = cases.map(({ c }) => c.watch());
  await Promise.all(watching);
  await sleep(Math.max(0, delay - 8000) + 7000);
  for (const [kind] of KINDS) {
    const these = cases.filter((x) => x.kind === kind);
    const wrong = these.filter((x) => x.c.sent(x.sends) !== x.expected).map((x) => `${x.order.join(' ')}: ${x.c.sent(x.sends)}`);
    check(`read after ${delay / 1000} s, ${kind}: ${these[0].expected} goes, in all 6 orders`, !wrong.length, wrong.join('; '));
  }
  for (const { c } of cases) c.agent.close();
}
R.opt.delay = 0;

// A stop and resume of before, heard only when subscribed again, while the AI writes.
{
  const cases = [];
  for (const [what, sends] of [['message', 14], ['ask', 25061]]) {
    const c = await make();
    R.events.push(c[what](2));
    await c.watch(5000);
    cases.push({ what, sends, c });
  }
  await waitFor(() => cases.every((x) => x.c.calls() === 1));
  for (const { c } of cases) R.events.push(c.word(true, 30), c.word(false, 10));
  R.cut();
  await sleep(14_000);
  for (const { what, sends, c } of cases) check(`an old stop heard late: the ${what} is still answered, once`, c.sent(sends) === 1 && c.calls() === 2, `${c.sent(sends)} sent, AI asked ${c.calls()} times`);
  for (const { c } of cases) c.agent.close();
}

// `tegami-agent stop` and `resume` 0.3 s apart while the AI writes: another program, nothing tells this one.
// Also when the owner's device is 5 s ahead, so that the stop is dated before what was written.
for (const ago of [2, -5]) {
  const cases = [];
  for (const [what, sends] of [['message', 14], ['ask', 25061]]) {
    const c = await make();
    R.events.push(c[what](ago));
    await c.watch(2500);
    cases.push({ what, sends, c });
  }
  await waitFor(() => cases.every((x) => x.c.calls() === 1));
  for (const { c } of cases) c.agent.setStopped(true, now(), 'this computer');
  await sleep(300);
  for (const { c } of cases) c.agent.setStopped(false, now(), 'this computer');
  await sleep(5000);
  for (const { what, sends, c } of cases) check(`stopped and resumed within a second while writing for a ${what}${ago < 0 ? ' from a clock ahead' : ''}: nothing goes`, c.sent(sends) === 0, `${c.sent(sends)}`);
  for (const { c } of cases) c.agent.close();
}

await R.stop();
finish();
