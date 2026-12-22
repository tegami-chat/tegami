// The owner's own settings (name, output style, CLAUDE.md, account name in a path) stay out of what the
// AI friend's program is given. Uses a stand-in for Claude Code; no network. Run: node test/owner-settings.test.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandSpec, makeResponder, ownerFileNote, workFolder } from '../backends.mjs';

let failed = 0, passed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (ok) passed++;
  else failed++;
};
const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = mkdtempSync(join(tmpdir(), 'tegami-owner-settings-'));
writeFileSync(join(FAKE, 'fake-claude.mjs'), readFileSync(join(HERE, 'fake-claude.mjs')));
writeFileSync(join(FAKE, 'claude.cmd'), `@"${process.execPath}" "${join(FAKE, 'fake-claude.mjs')}" %*\r\n`);
writeFileSync(join(FAKE, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(FAKE, 'fake-claude.mjs')}" "$@"\n`, { mode: 0o755 });
const LOG = join(FAKE, 'calls.jsonl');
process.env.PATH = `${FAKE}${delimiter}${process.env.PATH}`;
process.env.FAKE_CLAUDE_LOG = LOG;
const last = () => JSON.parse(readFileSync(LOG, 'utf8').trim().split('\n').pop());
const dir = join(FAKE, 'agent');
mkdirSync(dir);
const make = (config, settings = {}, command) => makeResponder({ dir, config, system: 'SYSTEM', draftSystem: 'DRAFT', checkSystem: 'Tegami AI check', settings: { remember: false, ...settings }, command });

try {
  const claude = { type: 'claude-code' };
  const inHome = (p) => p.toLowerCase().startsWith(homedir().toLowerCase());
  const reply = make(claude);
  for (const [name, opts] of [['an everyday reply', {}], ['a draft', { draft: true }], ['the AI check', { check: true }]]) {
    await reply('hello', opts);
    const c = last();
    check(`${name}: --safe-mode and its own system prompt`, c.argv.includes('--safe-mode') && c.argv[c.argv.indexOf('--system-prompt') + 1].startsWith('You write short texts'));
    check(`${name}: does not run in the owner's own folder`, !inHome(c.cwd));
    check(`${name}: no tools`, c.argv[c.argv.indexOf('--tools') + 1] === '' && c.argv.includes('--strict-mcp-config'));
  }

  const open = make(claude, { tools: true });
  await open('hello');
  let c = last();
  check('tools open: MCP stays (no --safe-mode), the output style is set back, CLAUDE.md is left out',
    !c.argv.includes('--safe-mode') && JSON.parse(c.argv[c.argv.indexOf('--settings') + 1]).outputStyle === 'default' && c.noClaudeMd === '1');
  check('tools open: runs in command-work', c.cwd.replace(/\\/g, '/').endsWith('/command-work'));
  await open('hello', { check: true });
  check('tools open: the AI check still gets the closed line', last().argv.includes('--safe-mode'));

  // The owner's own command line is run as typed, in the folder it always had.
  for (const [name, config, command] of [['backend command --run', { type: 'command', run: 'claude --mine' }], ['--command', claude, 'claude --mine']]) {
    await make(config, {}, command)('hello');
    c = last();
    check(`${name}: nothing added to the owner's line`, JSON.stringify(c.argv) === '["--mine"]' && c.noClaudeMd === '');
    check(`${name}: runs in command-work`, c.cwd.replace(/\\/g, '/').endsWith('/command-work'));
  }

  process.env.FAKE_CLAUDE_OLD = '1';
  const error = await reply('hello').then(() => '', (e) => e.message);
  delete process.env.FAKE_CLAUDE_OLD;
  check('an old Claude Code without --safe-mode: no reply, and the error says to update', error.includes('claude update'));

  const codex = commandSpec({ type: 'codex' });
  check('codex: apps, plugins and the shell are off', ['apps', 'plugins', 'shell_tool', 'unified_exec'].every((f) => codex.run.includes(`-c features.${f}=false`)));
  check('codex: the folder and the skills stay out', codex.run.includes('include_environment_context=false') && codex.run.includes('skills.include_instructions=false'));
  check('the folder: command-work when the system has none', workFolder(dir, codex, codex.run, { platform: 'win32', env: {} }) === join(dir, 'command-work'));

  const home = join(FAKE, 'home');
  mkdirSync(join(home, '.codex'), { recursive: true });
  check('codex note: nothing without an AGENTS.md', ownerFileNote({ type: 'codex' }, undefined, { env: {}, home }) === '');
  writeFileSync(join(home, '.codex', 'AGENTS.md'), 'x');
  check('codex note: names the file', ownerFileNote({ type: 'codex' }, undefined, { env: {}, home }).includes('AGENTS.md'));
  check('codex note: not for other programs', ownerFileNote(claude, undefined, { env: {}, home }) === '' && ownerFileNote({ type: 'codex' }, 'mine', { env: {}, home }) === '');
} finally {
  if (existsSync(FAKE)) rmSync(FAKE, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
