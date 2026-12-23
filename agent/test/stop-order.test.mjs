// Stopped, resumed, and written to after that: answered, in whatever order the relay hands the three
// over, and however long it takes. What was written before the resume stays unanswered. Also: an old
// stop heard late does not lose what is being written, and a stop and resume at this computer within
// a second, while the AI writes, does drop it.
//   node test/stop-order.test.mjs  (port 7654, or RELAY_PORT)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const log = join(dir, 'watch.log');
  // Each envelope is opened once: the counts are asked again and again while waiting.
  const opened = new Map();
  const open = (w) => opened.get(w.id) ?? opened.set(w.id, nip17.unwrapEvent(w, key)).get(w.id);
  return {
    agent,
    /** As after this program ends and starts again. */
    async restart() {
      agent.close();
      rmSync(join(dir, 'watch.pid'), { force: true });
      process.env.TEGAMI_AGENT_HOME = dir;
      const again = new Agent('x');
      await createGateway(again).watch({ command: `node "${script}" "${calls}" 0`, logTo: log });
      await waitFor(() => !again.caughtUp);
      await andNoMore();
      again.close();
    },
    message: (ago) => wrap('ぶん', 14, now() - ago),
    ask: (ago) => wrap(JSON.stringify({ v: 1, friend: 'テストB', me: 'テストA', messages: [{ mine: false, text: 'もと' }] }), 25060, now() - ago),
    word: (stop, ago) => wrap(JSON.stringify({ v: 1, stop, at: now() - ago }), STOP_KIND, now() - ago),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').length : 0),
    log: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    watch: (ms = 0) => createGateway(agent).watch({ command: `node "${script}" "${calls}" ${ms}`, logTo: log }),
    /** How many replies (14) or drafts (25061) with the AI's words reached the relay. */
    sent: (kind) =>
      R.got.filter((w) => {
        if (!w.tags.some((t) => t[0] === 'p' && t[1] === owner)) return false;
        const r = open(w);
        return r.kind === kind && r.content.includes('へんじ');
      }).length,
  };
}
/** Waits for what should come, however busy this computer is. */
async function waitFor(pred, ms = 60_000) {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await sleep(200);
}
/** Then a little more, for what should not come. */
const andNoMore = () => sleep(3000);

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
const DROPPED = 'did not answer a message: stopped since it was written\n';
// Two orders at a time: all 30 at once, each given all their envelopes, kept the event loop busy for seconds.
for (const delay of [0, 3000, 11_000]) {
  R.opt.delay = delay;
  const all = [];
  for (let i = 0; i < ORDERS.length; i += 2) {
    R.events.length = 0;
    const cases = [];
    for (const [kind, what, ago, sends, expected] of KINDS)
      for (const order of ORDERS.slice(i, i + 2)) {
        const c = await make();
        const events = { text: c[what](ago), stop: c.word(true, 30), resume: c.word(false, 10) };
        R.events.push(...order.map((o) => events[o]));
        cases.push({ kind, order, c, sends, expected });
      }
    await Promise.all(cases.map(({ c }) => c.watch()));
    // Every one has read the relay and what should go has gone: only then is what should not counted.
    await waitFor(() => cases.every((x) => !x.c.agent.caughtUp && x.c.sent(x.sends) >= x.expected));
    await andNoMore();
    for (const x of cases) all.push({ ...x, count: x.c.sent(x.sends), notes: x.c.log().split(DROPPED).length - 1 });
    // Once is enough: the first run noted it, a restart finds it dealt with.
    if (delay === 0 && i === 0) {
      const x = cases.find((x) => x.kind === 'a message written before the stop');
      await x.c.restart();
      check('after a restart it is not noted again', x.c.log().split(DROPPED).length === 2, `${x.c.log().split(DROPPED).length - 1} lines`);
    }
    for (const { c } of cases) c.agent.close();
  }
  for (const [kind] of KINDS) {
    const these = all.filter((x) => x.kind === kind);
    const wrong = these.filter((x) => x.count !== x.expected).map((x) => `${x.order.join(' ')}: ${x.count}`);
    check(`read after ${delay / 1000} s, ${kind}: ${these[0].expected} goes, in all 6 orders`, these.length === 6 && !wrong.length, wrong.join('; '));
    // Not stopped now, and dropped for a stop since it was written: one line, with no words of anyone.
    if (these[0].sends === 14) {
      const noted = these[0].expected ? 0 : 1;
      check(`read after ${delay / 1000} s, ${kind}: noted in the log ${noted} times`, these.every((x) => x.notes === noted), these.map((x) => x.notes).join());
    }
  }
}
R.opt.delay = 0;
R.events.length = 0;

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
  await waitFor(() => cases.every((x) => x.c.calls() === 2 && x.c.sent(x.sends) >= 1));
  await andNoMore();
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
  // The log says when what was written has been dropped.
  await waitFor(() => cases.every((x) => /could not (reply|make a reply draft)/.test(x.c.log()) || x.c.sent(x.sends)));
  await andNoMore();
  for (const { what, sends, c } of cases) check(`stopped and resumed within a second while writing for a ${what}${ago < 0 ? ' from a clock ahead' : ''}: nothing goes`, c.sent(sends) === 0, `${c.sent(sends)}`);
  for (const { c } of cases) c.agent.close();
}

await R.stop();
finish();
