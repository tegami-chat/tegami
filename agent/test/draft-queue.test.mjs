// A request for a reply draft is good for 10 minutes, also while it waits for the draft before it.
// Run: node test/draft-queue.test.mjs  (port 7656, or RELAY_PORT)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { now, setup, sleep, slowAi, until } from './gateway-harness.mjs';

let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed++;
};
const h = await setup(7656);
const ai = slowAi(h.TOOLS);
const ask = (text, at) =>
  h.owner.say(JSON.stringify({ v: 1, friend: 'ともだち', me: 'テストA', messages: [{ mine: false, text }] }), { kind: 25060, at, expire: 600 });
try {
  await h.start(ai.line(8000, 'さいしょ'));
  await ask('さいしょの文', now());
  await until(() => ai.prompts().includes('さいしょの文'));
  // Good for 4 more seconds when it arrives: too old when its turn comes, after 8.
  await ask('古くなる文', now() - 596);
  await ask('新しい文', now());
  check('the draft before it and the one after it are made', await until(() => h.owner.drafts.length === 2, 40_000));
  await sleep(1000);
  check('one that ran out while waiting is not handed to the AI', !ai.prompts().includes('古くなる文') && ai.prompts().includes('新しい文'));
  check('the log says so', /did not make a reply draft for \S+: the request is too old/.test(readFileSync(join(h.HOME, 'watch.log'), 'utf8')));
} finally {
  await h.close();
  ai.cleanUp();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
