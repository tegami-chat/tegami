// A watcher stopped because stop.json cannot be read says that, not "stopped by the owner", once.
// Run: node test/stop-log.test.mjs  (port 7651, or RELAY_PORT)
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, sleep, until } from './gateway-harness.mjs';

let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed++;
};
const h = await setup(7651);
const file = join(h.HOME, 'stop.json');
const watchLog = join(h.HOME, 'watch.log');
const log = () => readFileSync(watchLog, 'utf8');
const said = () => log().split('stop.json cannot be read').length - 1;
try {
  writeFileSync(file, '{');
  await h.start('node -e 0');
  check('at the start: it says stop.json cannot be read, and how to go on', said() === 1 && /stop\.json cannot be read.*stop this AI once and then resume it/.test(log()) && !log().includes('stopped by the owner'));
  await h.friend.say('one');
  await sleep(1500);
  check('once, also when a message comes', said() === 1);

  await h.stopWatch();
  rmSync(file);
  rmSync(watchLog);
  await h.start('node -e 0');
  writeFileSync(file, '{');
  await h.friend.say('two');
  await until(() => said() > 0, 5000);
  await h.friend.say('three');
  await sleep(1500);
  check('broken while running: the same line, once', said() === 1);
} finally {
  await h.close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
