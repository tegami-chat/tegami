// The app's "stop" and this computer's `stop` / `resume` come from different programs, at the same
// moment too: neither write of stop.json may drop the other's. Run: node test/stop-race.test.mjs
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.STOP_RACE_ROOT ?? mkdtempSync(join(tmpdir(), 'tegami-stoprace-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_SECRET_STORE: 'plain' });
delete process.env.TEGAMI_AGENT_HOME;
const { Agent } = await import('../lib.mjs');
const now = () => Math.floor(Date.now() / 1000);

if (process.env.STOP_RACE_ROOT) {
  // The other program: the same commands a person types.
  process.on('message', ({ id, at }) => {
    const ai = new Agent(id);
    while (Date.now() < at);
    ai.setStopped(true, undefined, 'this computer');
    ai.setStopped(false, undefined, 'this computer');
    process.send('done');
  });
  process.send('up');
} else {
  let failures = 0;
  const check = (name, ok) => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) failures++;
  };
  const make = (id) => {
    const ai = new Agent(id);
    ai.init({ name: 'テストAI' });
    return ai;
  };
  const record = (id) => JSON.parse(readFileSync(join(ROOT, id, 'stop.json'), 'utf8'));
  const kid = fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, STOP_RACE_ROOT: ROOT } });
  const next = () => new Promise((r) => kid.once('message', r));
  try {
    await next();
    let lost = 0;
    const RUNS = 100;
    for (let i = 0; i < RUNS; i++) {
      const ai = make(`r${i}`);
      const at = Date.now() + 15;
      const done = next();
      kid.send({ id: `r${i}`, at });
      while (Date.now() < at);
      ai.setStopped(true, now(), 'owner', now() + 100);
      await done;
      const s = record(`r${i}`);
      if (!s.app?.stopped || !s.heard?.length) lost++;
    }
    check(`the app's stop survives a stop and resume at this computer (lost ${lost} of ${RUNS})`, lost === 0);

    // A program that died while writing leaves its lock: it must not keep a stop from being written.
    for (const [id, age] of [['left', 60], ['held', 0]]) {
      const ai = make(id);
      const lock = join(ROOT, id, 'stop.lock');
      writeFileSync(lock, '1');
      utimesSync(lock, now() - age, now() - age);
      const from = Date.now();
      ai.setStopped(true, now(), 'this computer');
      check(`a stop is written past a lock ${age ? 'left long ago' : 'nobody lets go of'}`, ai.stopped && Date.now() - from < 2000);
      if (age) check('and the old lock is gone', !existsSync(lock));
    }
  } finally {
    kid.kill();
    rmSync(ROOT, { recursive: true, force: true });
  }
  console.log(failures ? `${failures} failed` : 'all passed');
  process.exit(failures ? 1 : 0);
}
