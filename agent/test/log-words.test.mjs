// watch.log is not encrypted: no friend's name, and nothing an AI's program or service wrote in an error.
// Run: node test/log-words.test.mjs  (port 7654, or RELAY_PORT)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setup, sleep, until } from './gateway-harness.mjs';

let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed++;
};
const h = await setup(7654, { friendName: 'ひみつの名前' });
// Stands in for an AI that fails, repeating what it was handed; as the check, its reason repeats it.
const script = join(h.TOOLS, 'fails.mjs');
writeFileSync(
  script,
  `let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  if (/OUTGOING MESSAGE/.test(s)) process.stdout.write('ASK_OWNER: says ひみつの本文');
  else if (s.includes('失敗して')) { process.stderr.write('Not logged in. got: ひみつの本文'); process.exit(3); }
  else process.stdout.write('へんじ');
});
`,
);
try {
  const { makeResponder } = await import('../backends.mjs');
  await h.start(`node "${script}"`);
  const log = () => readFileSync(join(h.HOME, 'watch.log'), 'utf8');
  await h.friend.say('失敗して ひみつの本文');
  await until(() => log().includes('could not reply'));
  check('a failed program: kind, code and length, and the fixed words', /could not reply to \S+: the program failed \(exit code 3, \d+ characters of error output\): Not logged in/.test(log()));
  await h.friend.say('ふつうの文');
  await until(() => log().includes('held a reply'));
  await sleep(500);
  check('a held reply is logged without the reason the model wrote', /held a reply to npub\S+: CHECK/.test(log()));
  await h.owner.askDraft([{ mine: false, text: '失敗して ひみつの本文' }]);
  await until(() => log().includes('could not make a reply draft'));
  check('nothing of a message or a name is in the log', !log().includes('ひみつ'));
  let shown = '';
  try {
    await makeResponder({ dir: h.HOME, config: { type: 'command' }, command: `node "${script}"`, system: 'S', draftSystem: 'D' })('失敗して', { draft: true });
  } catch (e) {
    shown = e.message;
  }
  check('the screen still shows what the program said', shown.includes('ひみつの本文'));
  await h.stopWatch();

  // A command line with a quote left open is not repeated in the log (it can hold a key).
  const { saveBackend } = await import('../backends.mjs');
  saveBackend(h.HOME, { type: 'command', run: 'node --key ひみつの鍵 "open', promptArg: true });
  await h.start('');
  const before = log().length;
  await h.friend.say('ふつうの文');
  await until(() => log().slice(before).includes('could not reply'));
  check('an open quote: the log says it without the command line', /could not reply to \S+: a quote is not closed in the command line/.test(log()) && !log().includes('ひみつ'));
  await h.stopWatch();

  // An error nobody caught: the message can quote what was being read, so only its kind and places are logged.
  const boom = join(h.TOOLS, 'boom.mjs');
  const flag = join(h.TOOLS, 'boom');
  writeFileSync(
    boom,
    `import { existsSync, rmSync } from 'node:fs';
setInterval(() => {
  if (!existsSync(${JSON.stringify(flag)})) return;
  rmSync(${JSON.stringify(flag)});
  throw Object.assign(new SyntaxError('ひみつの本文\\n    at ひみつ (x.js:1:1)'), { code: 'E_TEST' });
}, 100).unref();
`,
  );
  h.env.NODE_OPTIONS = `--import ${pathToFileURL(boom).href}`;
  await h.start(`node "${script}"`);
  delete h.env.NODE_OPTIONS;
  writeFileSync(flag, '');
  await until(() => h.exited());
  check('an uncaught error: its kind, code and places, not its message', /stopped: SyntaxError E_TEST\n\s+at .*boom\.mjs/.test(log()) && !log().includes('ひみつ'));
} finally {
  await h.close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
