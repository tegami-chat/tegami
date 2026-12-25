// A backend.json that is there but cannot be used never turns into Claude Code: no reply is made and
// nothing is sent to any AI until it is set again. Run: node test/broken-backend.test.mjs
// (starts the dev relay on RELAY_PORT, default 7652).
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setup, slowAi, sleep, until } from './gateway-harness.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const NOTICE = '使うAIの設定を読み込めないため、返事を止めています。パソコンのTegamiでAIを選び直してください。';

const h = await setup(7652);
const ai = slowAi(h.TOOLS);
try {
  const backends = await import('../backends.mjs');
  const friends = await import('../friends.mjs');
  const file = join(h.HOME, 'backend.json');
  const good = JSON.stringify({ type: 'command', run: ai.line(0, '', 'なおったへんじ') });
  // A stand-in `claude` on PATH: it must never be run for a setting that cannot be read.
  const claudeLog = join(h.TOOLS, 'claude-ran.txt');
  writeFileSync(join(h.TOOLS, 'claude.cmd'), `@echo ran>>"${claudeLog}"\r\n@echo hi\r\n`);
  writeFileSync(join(h.TOOLS, 'claude'), `#!/bin/sh\necho ran >> "${claudeLog}"\necho hi\n`, { mode: 0o755 });
  const key = Object.keys(h.env).find((k) => k.toUpperCase() === 'PATH');
  h.env[key] = process.env[key] = `${h.TOOLS}${delimiter}${h.env[key]}`;

  const code = (fn) => {
    try {
      fn();
      return '';
    } catch (e) {
      return e.code ?? e.message;
    }
  };
  check('no backend.json: Claude Code', backends.loadBackend(h.TOOLS).type === 'claude-code');
  for (const [what, text] of [['half a file', '{"type":"comm'], ['not an object', '"openai"'], ['no type', '{}'], ['an unknown type', '{"type":"next-year"}'], ['a name every object has', '{"type":"toString"}']]) {
    writeFileSync(file, text);
    check(`${what}: a clear error`, code(() => backends.loadBackend(h.HOME)) === 'BACKEND');
  }
  writeFileSync(file, '{"type":"comm');
  let made = '';
  try {
    made = await backends.makeResponder({ dir: h.HOME, config: { type: 'next-year' }, system: 'S', draftSystem: 'D' })('x');
  } catch (e) {
    made = e.code;
  }
  check('a config of an unknown type makes no reply', made === 'BACKEND' && !existsSync(claudeLog));

  // The watcher starts with the broken file, stays up and says so.
  // In the watcher, a notice to the owner fails while `notice-fails` is there, and takes 2 s while `notice-slow` is.
  const fails = join(h.TOOLS, 'notice-fails');
  const slow = join(h.TOOLS, 'notice-slow');
  const preload = join(h.TOOLS, 'notice.mjs');
  writeFileSync(
    preload,
    `import { existsSync } from 'node:fs';
const { Agent } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../lib.mjs')).href)});
const send = Agent.prototype.send;
Agent.prototype.send = async function (peer, text, opts) {
  if (opts?.notice && existsSync(${JSON.stringify(fails)})) throw new Error('not sent');
  if (opts?.notice && existsSync(${JSON.stringify(slow)})) await new Promise((r) => setTimeout(r, 2000));
  return send.call(this, peer, text, opts);
};
`,
  );
  writeFileSync(fails, '');
  h.env.NODE_OPTIONS = `--import ${pathToFileURL(preload).href}`;
  await h.start('');
  delete h.env.NODE_OPTIONS;
  check('the watcher starts anyway', true);
  await h.friend.say('友だちの最初の文');
  check('a notice that could not be sent is logged', await until(() => readFileSync(join(h.HOME, 'watch.log'), 'utf8').includes('could not tell the owner')));
  unlinkSync(fails);
  writeFileSync(slow, '');
  // A reply and a draft fail at the same time: one notice.
  await h.owner.askDraft([{ mine: false, text: '下書きの文' }]);
  await h.friend.say('友だちの秘密の文');
  await h.friend.say('友だちの二つ目の文');
  check('the owner is told', await until(() => h.owner.inbox.includes(NOTICE)));
  await sleep(2000);
  await h.friend.say('友だちの三つ目の文');
  await h.owner.askDraft([{ mine: false, text: '下書きの文' }]);
  await sleep(2500);
  check('once a day, with nothing of any message', h.owner.inbox.filter((t) => t === NOTICE).length === 1 && h.owner.inbox.every((t) => !t.includes('友だちの')));
  check('nothing was sent to any AI and nothing was replied', !existsSync(claudeLog) && !ai.prompts() && !h.friend.inbox.length && !h.owner.drafts.length);
  check('the log says why', /backend\.json/.test(readFileSync(join(h.HOME, 'watch.log'), 'utf8')));

  writeFileSync(file, good);
  await h.owner.say('直った後の文');
  check('fixed: the next reply uses it, without a restart', await until(() => h.owner.inbox.includes('なおったへんじ')));
  await h.stopWatch();

  // The commands.
  writeFileSync(file, '{');
  const run = (...args) => {
    try {
      return h.cli(...args);
    } catch (e) {
      return `failed ${e.stderr}`;
    }
  };
  check('`backend` says what is wrong', /^failed .*backend\.json/.test(run('backend')));
  check('`backend claude-code` sets it again', run('backend', 'claude-code').includes('Backend: claude-code') && backends.loadBackend(h.HOME).type === 'claude-code');

  // One friend with a broken file does not break the list of them.
  delete process.env.TEGAMI_AGENT_HOME;
  const a = friends.createFriend({ name: 'alpha', backend: { type: 'codex' } });
  const b = friends.createFriend({ name: 'beta', backend: { type: 'codex' } });
  writeFileSync(join(h.env.TEGAMI_AGENTS_ROOT, a.id, 'backend.json'), '{');
  let list = [];
  try {
    list = friends.listFriends();
  } catch {}
  check('the list still has both, and the broken one is not shown as Claude Code', list.length === 2 && list.find((f) => f.id === a.id).backend === '' && list.find((f) => f.id === b.id).backend === 'codex');

  // The screen asks for the list often and waits for it: a broken file is read once there.
  const more = ['c', 'd', 'e', 'f'].map((n) => friends.createFriend({ name: n, backend: { type: 'codex' } }));
  for (const f of more) writeFileSync(join(h.env.TEGAMI_AGENTS_ROOT, f.id, 'backend.json'), '{');
  friends.listFriends();
  const t = Date.now();
  friends.listFriends();
  const took = Date.now() - t;
  check(`five broken friends do not hold the list up (${took} ms)`, took < 400);

  // Written beside, then put in place: no program ever reads half of it.
  const dir = join(h.env.TEGAMI_AGENTS_ROOT, b.id);
  backends.saveBackend(dir, { type: 'openai', model: 'm' });
  backends.saveKey(dir, 'openai', 'sk-test-12345678');
  check('saved whole, with no part left', backends.loadBackend(dir).type === 'openai' && backends.loadKeys(dir).openai === 'sk-test-12345678' && !readdirSync(dir).some((f) => f.endsWith('.part')));
  unlinkSync(join(dir, 'backend.json'));
} finally {
  ai.cleanUp();
  await h.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
