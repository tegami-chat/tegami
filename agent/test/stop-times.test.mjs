// When the owner's app said stop or resume comes from that device's clock. A word dated ahead must
// not make later stops be ignored, and must not count again when the relay delivers it again.
// Run: node test/stop-times.test.mjs (no relay, no AI).
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-stoptimes-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_SECRET_STORE: 'plain' });
const { Agent, STOP_KIND } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86400;
const ownerSk = generateSecretKey();
const ownerPk = getPublicKey(ownerSk);

let n = 0;
/** A new AI with its owner. say(stop, at) is what the app sends; the wrap can be delivered again. */
function setup() {
  const HOME = join(ROOT, `ai${n++}`);
  process.env.TEGAMI_AGENT_HOME = HOME;
  const first = new Agent('x');
  first.init({ name: 'テストAI' });
  first.addContact({ pubkey: ownerPk, name: 'テストA', trusted: true });
  first.setOwner(ownerPk);
  const open = () => {
    process.env.TEGAMI_AGENT_HOME = HOME;
    return new Agent('x');
  };
  const wrap = (stop, at, sent = at) => {
    const rumor = nip59.createRumor({ kind: STOP_KIND, content: JSON.stringify({ v: 1, stop, at }), tags: [['p', first.pubkey]], created_at: typeof sent === 'number' ? sent : now() }, ownerSk);
    return nip59.createWrap(nip59.createSeal(rumor, ownerSk, first.pubkey), first.pubkey);
  };
  const file = join(HOME, 'stop.json');
  const say = (ai, stop, at) => {
    const w = wrap(stop, at);
    ai.receive(w);
    return w;
  };
  return { ai: open(), open, say, file };
}
/** Runs `f` as at the second `t`. */
function at(t, f) {
  const real = Date.now;
  Date.now = () => t * 1000;
  try {
    return f();
  } finally {
    Date.now = real;
  }
}
const nextSecond = () => new Promise((r) => setTimeout(r, 1100));

try {
  {
    const { ai, open, say, file } = setup();
    const resume = say(ai, false, now() + DAY);
    await nextSecond();
    say(ai, true, now());
    check('after a resume dated ahead, a stop with the clock set right holds', ai.stopped);
    ai.receive(resume);
    check('that resume delivered again does not end the stop', ai.stopped);
    open().receive(resume);
    check('nor after a restart', open().stopped);
    for (let i = 0; i < 60; i++) say(ai, i % 2 === 0, now() - 1000 + i);
    open().receive(resume);
    check('nor after the old words have left the log', open().stopped);
    check('no stored time is ahead of now', !readFileSync(file, 'utf8').match(/"at":\s*(\d+)/g).some((m) => Number(m.split(':')[1]) > now()));
  }
  {
    const { ai, say } = setup();
    const stop = say(ai, true, now() + DAY);
    check('a stop dated ahead stops', ai.stopped);
    await nextSecond();
    say(ai, false, now());
    check('a resume with the clock set right ends it', !ai.stopped);
    ai.receive(stop);
    check('the old stop delivered again does not come back', !ai.stopped);
  }
  for (const reversed of [false, true]) {
    const { ai, say } = setup();
    const t = now();
    const words = [() => say(ai, true, t - 100 + DAY), () => say(ai, false, t - 40 + DAY)];
    for (const w of reversed ? words.reverse() : words) w();
    const how = reversed ? 'newest first' : 'in order';
    check(`stop then resume from a clock ahead, arriving together ${how}: running`, !ai.stopped);
    check(`${how}: what was written between them counts as stopped`, ai.wasStopped(now() - 30));
    check(`${how}: what is written before and after does not`, !ai.wasStopped(now() - 90) && !ai.wasStopped(now() + 5));
  }
  for (const reversed of [false, true]) {
    const { ai, say } = setup();
    const t = now();
    const words = [() => say(ai, true, t), () => say(ai, false, t)];
    for (const w of reversed ? words.reverse() : words) w();
    check(`stop and resume in the same second (${reversed ? 'resume' : 'stop'} first): stopped`, ai.stopped);
  }
  {
    // A stop.json an earlier version wrote, with the time as it was sent.
    const { ai, say, file } = setup();
    writeFileSync(file, JSON.stringify({ stopped: false, at: now() + DAY, by: 'owner' }));
    say(ai, true, now());
    check('saved resume ahead of now: a new stop holds', ai.stopped);
  }
  {
    const { ai, say, file } = setup();
    const t = now();
    const ahead = { stopped: true, at: t + DAY };
    const log = [{ side: 'app', stopped: false, at: t - 500 }, { side: 'app', ...ahead }];
    writeFileSync(file, JSON.stringify({ ...ahead, by: 'owner', app: ahead, pc: { stopped: false, at: 0 }, log }));
    utimesSync(file, t - 100, t - 100);
    check('saved stop ahead of now: still stopped', ai.stopped);
    say(ai, false, t - 500);
    check('saved stop ahead of now: an old resume delivered again does not end it', ai.stopped);
    say(ai, false, now());
    check('saved stop ahead of now: a new resume ends it', !ai.stopped);
    say(ai, true, t + DAY);
    check('and the saved stop delivered again does not come back', !ai.stopped);
  }
  {
    const { ai, say } = setup();
    let threw = false;
    try {
      for (const at of [1e15, -5, 1.5, 'soon', null]) say(ai, true, at ?? undefined);
      ai.wasStopped(now());
    } catch (e) {
      console.log(`  ${e.message}`);
      threw = true;
    }
    check('a time that is not a time does not throw', !threw && ai.stopped);
    await nextSecond();
    say(ai, false, now());
    check('and a resume after it works', !ai.stopped);
  }
  {
    // One phone 3 s fast: its stop arrives first, the resume it pressed before arrives after.
    const { ai, say } = setup();
    const t = now();
    at(t + 1, () => say(ai, true, t + 3));
    at(t + 2, () => say(ai, false, t + 2));
    check('a resume said before the stop, arriving after it, does not end it', at(t + 2, () => ai.stopped));
  }
  {
    // A phone 30 s fast resumes, then this computer's app (clock right) stops.
    const { ai, say } = setup();
    const t = now();
    at(t, () => say(ai, false, t + 30));
    at(t + 10, () => say(ai, true, t + 10));
    check('a later stop from the device with the clock right holds', at(t + 10, () => ai.stopped));
    at(t + 40, () => say(ai, false, t + 40));
    check('and a resume said after both ends it', at(t + 40, () => !ai.stopped));
  }
  {
    // Two devices whose clocks differ can name the same second: the later stop is another word.
    const { ai, say } = setup();
    const t = now();
    const first = at(t, () => say(ai, true, t + 3)); // a device 3 s fast
    at(t + 1, () => say(ai, false, t + 6)); // a resume from a device 5 s fast
    at(t + 3, () => say(ai, true, t + 3)); // a stop by a device with the clock right
    check('a later stop that names the same second as an earlier one is not dropped', at(t + 3, () => ai.stopped));
    at(t + 7, () => say(ai, false, t + 7));
    at(t + 8, () => ai.receive(first));
    check('and an envelope delivered again after a resume changes nothing', at(t + 8, () => !ai.stopped));
  }
  {
    // Stop and resume in the same second: the stop wins, so the span has not closed either.
    const { ai, say } = setup();
    const t = now();
    at(t, () => say(ai, true, t));
    at(t, () => say(ai, false, t));
    check('a resume in the same second as the stop loses', at(t + 5, () => ai.stopped));
    at(t + 10, () => say(ai, false, t + 10));
    check('and does not close the span either', at(t + 11, () => !ai.stopped && ai.wasStopped(t + 5)));
  }
  {
    // A broken record counts as stopped: an old resume from a device whose clock was ahead must not end it.
    const { open, say, file } = setup();
    const t = now();
    writeFileSync(file, '{');
    const ai = open();
    at(t + 1, () => say(ai, false, t + DAY));
    check('a resume dated far ahead does not end a broken record', at(t + 1, () => ai.stopped));
    at(t + 2, () => say(ai, false, t + 2));
    check('a resume said now does', at(t + 2, () => !ai.stopped));
  }
  {
    // Another program of this AI (its MCP tools) hears the word first and writes it down.
    const { ai, open, say } = setup();
    const gateway = open();
    const told = [];
    gateway.stopListeners.add((stop) => told.push(stop));
    const t = now();
    const stop = at(t, () => say(ai, true, t));
    at(t, () => gateway.receive(stop));
    check('the gateway is told of a stop another program heard first', told.length === 1 && told[0] === true);
    at(t, () => gateway.receive(stop));
    check('once, not for every delivery', told.length === 1);
    const go = at(t + 1, () => say(ai, false, t + 1));
    at(t + 1, () => gateway.receive(go));
    check('and of the resume', told.length === 2 && told[1] === false);
  }
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
