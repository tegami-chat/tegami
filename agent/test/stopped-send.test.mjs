// While stopped, tegami_send_as_owner does not even hand the text to the model check (the words
// would leave this computer). A fake `claude` on PATH stands in for the model.
// Run: node test/stopped-send.test.mjs (starts the dev relay on RELAY_PORT, default 7640).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { harness, sleep } from './mcp-harness.mjs';

const FAKE = mkdtempSync(join(tmpdir(), 'tegami-fake-claude-'));
const script = join(FAKE, 'fake-claude.mjs');
writeFileSync(script, readFileSync(resolve(import.meta.dirname, 'fake-claude.mjs')));
writeFileSync(join(FAKE, 'claude.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
writeFileSync(join(FAKE, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
const CALLS = join(FAKE, 'calls.jsonl');
process.env.PATH = `${FAKE}${delimiter}${process.env.PATH}`;
process.env.FAKE_CLAUDE_LOG = CALLS;

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const h = await harness();
try {
  h.cli('setting', 'modelCheck', 'on');
  const call = await h.mcp();
  const { CONTACTS_KIND } = await import('../lib.mjs');
  await h.owner.say(JSON.stringify({ v: 1, friends: [{ pubkey: h.friend.pk, name: 'テストB' }] }), { kind: CONTACTS_KIND });
  await sleep(1200);
  h.cli('stop');
  const answer = await call('tegami_send_as_owner', { to: 'テストB', text: '止めている間の下書き' });
  check('stopped: says so', /stopped/i.test(answer));
  check('stopped: nothing goes to the model', !existsSync(CALLS));
  h.cli('resume');
  const after = call('tegami_send_as_owner', { to: 'テストB', text: '再開した後の下書き' });
  const asked = () => existsSync(CALLS) && readFileSync(CALLS, 'utf8').includes('再開した後の下書き');
  for (let i = 0; i < 150 && !asked(); i++) await sleep(100);
  check('after resume the check runs again', asked());
  await sleep(1500);
  await h.owner.say(JSON.stringify({ v: 1, friends: [] }), { kind: CONTACTS_KIND });
  after.catch(() => {});
} finally {
  await h.close();
  rmSync(FAKE, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
