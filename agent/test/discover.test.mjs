// Finding the AIs on this computer (discover.mjs): stand-in claude and codex programs in a
// temporary folder, and a stand-in Ollama server. Nothing here reaches a real AI.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverAis, findCommand, freshEnv, freshPath } from '../discover.mjs';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const win = process.platform === 'win32';
const DIR = mkdtempSync(join(tmpdir(), 'tegami-discover-'));
const BIN = join(DIR, 'bin');
mkdirSync(BIN);
// A program that answers by what FAKE_AI says: in, out (signed out), odd (an answer nobody can read).
function program(name, body) {
  if (win) writeFileSync(join(BIN, `${name}.cmd`), body.cmd);
  else {
    writeFileSync(join(BIN, name), body.sh);
    chmodSync(join(BIN, name), 0o755);
  }
}
program('claude', {
  cmd: '@echo off\r\nif "%FAKE_AI%"=="out" (echo {"loggedIn":false}& exit /b 1)\r\nif "%FAKE_AI%"=="odd" (echo hello& exit /b 0)\r\necho {"loggedIn":true,"authMethod":"claude.ai"}\r\n',
  sh: '#!/bin/sh\ncase "$FAKE_AI" in out) echo \'{"loggedIn":false}\'; exit 1;; odd) echo hello;; *) echo \'{"loggedIn":true}\';; esac\n',
});
program('codex', {
  cmd: '@echo off\r\nif "%FAKE_AI%"=="out" (echo Not logged in& exit /b 1)\r\necho Logged in using ChatGPT\r\n',
  sh: '#!/bin/sh\ncase "$FAKE_AI" in out) echo "Not logged in"; exit 1;; *) echo "Logged in using ChatGPT";; esac\n',
});

const ollama = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ models: [{ name: 'llama3.2:3b' }, { name: 'qwen3:8b' }] }));
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
const OLLAMA = `http://127.0.0.1:${ollama.address().port}`;

try {
  const base = { env: { ...process.env, PATH: BIN, Path: BIN }, registry: () => [], shell: () => '', ollama: OLLAMA };
  const find = (list, id) => list.find((a) => a.id === id);

  // ---------- the folders ----------
  const dirs = freshPath({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\a', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', Path: 'C:\\old' },
    registry: () => ['C:\\Windows;%USERPROFILE%\\tools', 'C:\\Users\\a\\bin;C:\\WINDOWS'],
  });
  check('Windows: the saved PATH comes first, with %VAR% expanded, and nothing twice', dirs[0] === 'C:\\Windows' && dirs[1] === 'C:\\Users\\a\\tools' && dirs[2] === 'C:\\Users\\a\\bin' && dirs.filter((d) => d.toLowerCase() === 'c:\\windows').length === 1);
  check("Windows: this process's PATH, .local\\bin and %APPDATA%\\npm are looked at too", dirs.includes('C:\\old') && dirs.includes('C:\\Users\\a\\.local\\bin') && dirs.includes('C:\\Users\\a\\AppData\\Roaming\\npm'));
  const unix = freshPath({ platform: 'darwin', env: { HOME: '/Users/a', PATH: '/usr/bin' }, shell: () => '/Users/a/.nvm/bin:/usr/bin' });
  check("macOS: the login shell's PATH comes first, and ~/.local/bin is added", unix[0] === '/Users/a/.nvm/bin' && unix.includes('/Users/a/.local/bin') && unix.filter((d) => d === '/usr/bin').length === 1);
  check('a program put in a folder later is found at the next look', findCommand('late', [BIN]) === null && (writeFileSync(join(BIN, win ? 'late.cmd' : 'late'), ''), findCommand('late', [BIN])) !== null);
  const env = freshEnv({ ...base, env: { CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '1', ANTHROPIC_BASE_URL: 'x', PATH: BIN, Path: BIN } });
  check("a Claude Code session's own variables are not handed on", !env.CLAUDECODE && !env.CLAUDE_CODE_SSE_PORT && !env.ANTHROPIC_BASE_URL);

  // ---------- signed in ----------
  let found = await discoverAis({ ...base, extra: { FAKE_AI: 'in' } });
  check('Claude Code is found and signed in', find(found, 'claude-code').found && find(found, 'claude-code').loggedIn === true && find(found, 'claude-code').path.includes('claude'));
  check('Codex is found and signed in, with its first line', find(found, 'codex').found && find(found, 'codex').loggedIn === true && find(found, 'codex').detail === 'Logged in using ChatGPT');
  check('Ollama is found with its models', find(found, 'ollama').found && find(found, 'ollama').models.join() === 'llama3.2:3b,qwen3:8b');

  // ---------- signed out, odd answers ----------
  found = await discoverAis({ ...base, extra: { FAKE_AI: 'out' } });
  check('signed out: both say loggedIn false', find(found, 'claude-code').loggedIn === false && find(found, 'codex').loggedIn === false);
  found = await discoverAis({ ...base, extra: { FAKE_AI: 'odd' } });
  check('an answer nobody can read: loggedIn is null, not true', find(found, 'claude-code').found && find(found, 'claude-code').loggedIn === null);

  // ---------- nothing there ----------
  const none = join(DIR, 'nothing');
  found = await discoverAis({ ...base, env: { PATH: none, Path: none, APPDATA: none, USERPROFILE: none, HOME: none }, ollama: 'http://127.0.0.1:9' });
  check('nothing installed: nothing is found and nothing breaks', found.every((a) => !a.found) && find(found, 'ollama').models.length === 0);
} finally {
  ollama.close();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
