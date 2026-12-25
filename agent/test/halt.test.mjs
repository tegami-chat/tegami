// The programs and requests that write replies end when they are told to: the owner's stop (the app
// or `tegami-agent stop`), the gateway leaving, and a time limit. Nothing here reaches a real AI.
// Run: node test/halt.test.mjs (starts the dev relay on RELAY_PORT, default 7650).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as backends from '../backends.mjs';
import { alive, setup, slowAi, sleep, until } from './gateway-harness.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const outcome = (p, ms) => Promise.race([p.then((text) => ({ text }), (e) => ({ error: e })), sleep(ms).then(() => ({ still: true }))]);

const DIR = mkdtempSync(join(tmpdir(), 'tegami-halt-'));
const ai = slowAi(DIR);
const respond = (config, extra = {}) => backends.makeResponder({ dir: DIR, config, system: 'SYS', draftSystem: 'DRAFT', ...extra });
const server = createServer(() => {}); // takes the request and never answers
let h;
try {
  // ---------- time limits ----------
  const command = { type: 'command', run: ai.line(15_000), runWithTools: ai.line(15_000) };
  let n = 0;
  for (const [what, config, settings, opts] of [
    ['an everyday reply', command, {}, {}],
    ['a reply draft', command, {}, { draft: true }],
    ['a reply with tools open', command, { tools: true }, {}],
  ]) {
    const r = await outcome(respond(config, { settings })('x', { ...opts, timeout: 4000 }), 12_000);
    check(`${what} is stopped after its time limit`, r.error?.code === 'TIMEOUT');
    check(`${what}: its program is gone`, ai.pids().length === ++n && (await until(() => !alive(ai.pids().at(-1)), 5000)));
  }
  const long = await outcome(respond({ type: 'command', run: ai.line(3000, '', 'ながいへんじ') })('x', { timeout: 20_000 }), 30_000);
  check('a long reply under the limit is not cut', long.text === 'ながいへんじ');
  check('the limits are long: 30 minutes, 2 hours with tools', backends.REPLY_TIMEOUT === 1_800_000 && backends.TOOLS_TIMEOUT === 7_200_000);

  // ---------- an abort, a request to an API ----------
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const stop = new AbortController();
  const api = respond({ type: 'local', model: 'm', url: `http://127.0.0.1:${server.address().port}/v1` })('x', { signal: stop.signal });
  setTimeout(() => stop.abort(), 500);
  const aborted = await outcome(api, 5000);
  check('a request to an API is dropped on abort', aborted.error?.code === 'STOPPED');

  // ---------- the gateway ----------
  h = await setup(7650);
  h.cli('setting', 'modelCheck', 'off');
  // A new program runs. (A message the gateway left unanswered is answered again after a restart.)
  const running = async () => {
    const more = await until(() => ai.pids().length > n, 20_000);
    n = ai.pids().length;
    return more && alive(ai.pids().at(-1));
  };
  const gone = (ms = 6000) => until(() => !alive(ai.pids().at(-1)), ms);
  n = ai.pids().length;

  await h.start(ai.line(40_000, 'おそい'));
  await h.owner.say('おそい文1');
  check('a reply is being written', await running());
  await h.owner.appStop(true);
  check("the app's stop ends the program", await gone());
  await sleep(1100);
  await h.owner.appStop(false);
  await sleep(2500);
  check('and it is not started again after resume', ai.pids().length === n && !h.owner.inbox.length);

  await h.owner.say('おそい文2');
  check('a reply is being written again', await running());
  h.cli('stop');
  check('`tegami-agent stop` (another process) ends the program', await gone());
  await sleep(1100);
  h.cli('resume');

  // Drafts: one is being written and one waits.
  await h.owner.askDraft([{ mine: false, text: 'おそい下書き1' }]);
  await h.owner.askDraft([{ mine: false, text: 'おそい下書き2' }]);
  check('a draft is being written', await running());
  h.cli('stop');
  check('stop ends the draft being written', await gone());
  await sleep(1100);
  h.cli('resume');
  await sleep(2500);
  check('the draft that waited is not made, also after resume', ai.pids().length === n && !h.owner.drafts.length);
  await h.stopWatch();

  // The check of a reply.
  h.cli('setting', 'modelCheck', 'on');
  await h.start(ai.line(40_000, 'OUTGOING MESSAGE'));
  await h.friend.say('友だちの文');
  check('a reply is being checked', await running());
  h.cli('stop');
  check('stop ends the check', await gone());
  await sleep(2000);
  check('and nothing is sent or asked', !h.friend.inbox.length && !h.owner.asks.length);
  h.cli('resume');
  h.cli('setting', 'modelCheck', 'off');
  await h.stopWatch();

  // The gateway leaves: the desktop app's message, and Ctrl+C.
  for (const [what, type] of [["the app's quit", 'stop'], ['Ctrl+C', 'SIGINT']]) {
    const w = await h.start(ai.line(40_000, 'おそい'), { ipc: true });
    await h.owner.say(`おそい文 ${type}`);
    check(`${what}: a reply is being written`, await running());
    w.send({ type });
    check(`${what}: the gateway ends`, await until(h.exited, 15_000));
    check(`${what}: no program is left`, await gone(3000));
    await h.stopWatch();
    ai.cleanUp();
  }

  // Killed outright: nothing cleans up, so the next start stops what was left.
  const w = await h.start(ai.line(40_000, 'おそい'));
  await h.owner.say('おそい文 kill');
  check('killed: a reply is being written', await running());
  const left = ai.pids().at(-1);
  w.kill('SIGKILL');
  await until(h.exited);
  await h.start(ai.line(40_000, 'おそい'));
  check('killed: the next start stops the program it left', await until(() => !alive(left), 20_000));
  await h.stopWatch();
  ai.cleanUp();

  // A number that another program has now is left alone.
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const note = join(h.HOME, `running.${other.pid}.pid`);
  writeFileSync(note, '1');
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(note, past, past);
  backends.stopLeftovers(h.HOME, { all: true });
  check('a number another program has now is not stopped', alive(other.pid) && !existsSync(note));
  other.kill();
} finally {
  server.closeAllConnections();
  server.close();
  await h?.close();
  ai.cleanUp();
  await sleep(500);
  rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
