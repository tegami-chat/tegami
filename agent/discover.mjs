// Finds the AIs on this computer: Claude Code, Codex (programs, signed in or not) and Ollama
// (a server on this computer). Nothing here sends a message to an AI.
//
// Where a program is looked for: not only the PATH this process was started with. A person may
// install Claude Code after Tegami was opened, and the PATH the app holds stays old. On Windows
// the PATH saved in the registry is read again every time, and ~\.local\bin and %APPDATA%\npm are
// looked at directly. On macOS and Linux the login shell tells its PATH (an app opened from
// Finder does not get the PATH a person set in the shell).

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, posix, win32 } from 'node:path';
import { ownEnv } from './backends.mjs';

const isWin = (platform) => platform === 'win32';

/** Registry values of the PATH on Windows: the system's, then this person's. */
function registryPaths() {
  const read = (key) => {
    try {
      const out = execFileSync('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 });
      return out.match(/^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im)?.[1]?.trim() ?? '';
    } catch {
      return '';
    }
  };
  return [read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'), read('HKCU\\Environment')];
}

/** The PATH a login shell would give (macOS and Linux), or '' when it cannot be read. */
function shellPath() {
  try {
    const shell = process.env.SHELL || '/bin/sh';
    return execFileSync(shell, ['-ilc', 'printf %s "$PATH"'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return '';
  }
}

/**
 * The folders to look in, in order: what the system saved for this person (Windows) or what the
 * login shell says (macOS, Linux), this process's PATH, and the places where Claude Code and npm
 * put programs. env, platform, registry and shell are replaceable for tests.
 */
export function freshPath({ env = process.env, platform = process.platform, registry = registryPaths, shell = shellPath } = {}) {
  const join = isWin(platform) ? win32.join : posix.join;
  const home = env.USERPROFILE || env.HOME || homedir();
  const expand = (s) => s.replace(/%([^%]+)%/g, (m, k) => env[k] ?? env[k.toUpperCase()] ?? m);
  const list = [];
  if (isWin(platform)) {
    for (const v of registry()) list.push(...expand(v).split(';'));
    list.push(...String(env.Path ?? env.PATH ?? '').split(';'));
    list.push(join(home, '.local', 'bin'));
    if (env.APPDATA) list.push(join(env.APPDATA, 'npm'));
  } else {
    list.push(...String(shell()).split(':'));
    list.push(...String(env.PATH ?? '').split(':'));
    list.push(join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
  }
  const seen = new Set();
  const out = [];
  for (const d of list.map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    const k = isWin(platform) ? d.toLowerCase().replace(/[\\/]+$/, '') : d;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(d);
    }
  }
  return out;
}

/** The environment to start a program with: this process's, with the PATH read again and Claude Code's own session variables removed (ownEnv). */
export function freshEnv(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const next = { ...ownEnv(env), ...(options.extra ?? {}) };
  const key = isWin(platform) ? (Object.keys(next).find((k) => k.toLowerCase() === 'path') ?? 'Path') : 'PATH';
  next[key] = freshPath(options).join(isWin(platform) ? ';' : delimiter);
  return next;
}

/** The full path of a program found in the folders, or null. On Windows the endings in PATHEXT are tried (.exe before .cmd). */
export function findCommand(name, dirs, { platform = process.platform } = {}) {
  const join = isWin(platform) ? win32.join : posix.join;
  const exts = isWin(platform) ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try {
        if (existsSync(p) && statSync(p).isFile()) return p;
      } catch {
        // not readable: look on
      }
    }
  }
  return null;
}

/** Runs a program to read its answer. A .cmd or .bat (npm's programs on Windows) goes through the shell. Never rejects. */
export function probe(file, args, { env, timeout = 15_000, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const viaShell = isWin(platform) && /\.(cmd|bat)$/i.test(file);
    let out = '';
    let err = '';
    let done = false;
    const end = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    let child;
    try {
      child = spawn(viaShell ? `"${file}" ${args.join(' ')}` : file, viaShell ? [] : args, { env, shell: viaShell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message });
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // gone
      }
      end(-2);
    }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      err += e.message;
      end(-1);
    });
    child.on('close', (code) => end(code ?? -1));
  });
}

const OLLAMA_URL = () => (process.env.TEGAMI_OLLAMA_URL || 'http://localhost:11434').replace(/\/+$/, '');

/** The models Ollama has, or null when no server answers. */
export async function askOllama(base = OLLAMA_URL()) {
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = await res.json();
    return (body.models ?? []).map((m) => String(m.name ?? m.model)).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The AIs found on this computer, for the screen that picks one:
 *   { id, name, found, path?, loggedIn: true | false | null, detail?, models? }
 * loggedIn null: the program is there but its answer was not understood.
 * options: env, platform, registry, shell (for tests), ollama (the server's address).
 */
export async function discoverAis(options = {}) {
  const platform = options.platform ?? process.platform;
  const dirs = freshPath(options);
  const env = freshEnv(options);
  const claudePath = findCommand('claude', dirs, { platform });
  const codexPath = findCommand('codex', dirs, { platform });

  const claude = { id: 'claude-code', name: 'Claude Code', found: !!claudePath, path: claudePath, loggedIn: null, detail: '' };
  if (claudePath) {
    const r = await probe(claudePath, ['auth', 'status'], { env, platform });
    try {
      claude.loggedIn = !!JSON.parse(r.stdout).loggedIn;
    } catch {
      claude.loggedIn = r.code === 0 && /logged in/i.test(r.stdout) ? true : /not logged in/i.test(r.stdout + r.stderr) ? false : null;
    }
  }

  const codex = { id: 'codex', name: 'Codex', found: !!codexPath, path: codexPath, loggedIn: null, detail: '' };
  if (codexPath) {
    const r = await probe(codexPath, ['login', 'status'], { env, platform });
    const first = (r.stdout.trim() || r.stderr.trim()).split(/\r?\n/)[0] ?? '';
    codex.detail = first.slice(0, 120);
    codex.loggedIn = /^not logged in/i.test(first) ? false : r.code === 0 && /logged in/i.test(first) ? true : r.code === 0 ? null : false;
  }

  const models = await askOllama(options.ollama);
  const ollama = { id: 'ollama', name: 'Ollama', found: models !== null, loggedIn: null, models: models ?? [] };

  return [claude, codex, ollama];
}

/** What starts the sign-in of a program: the browser opens, so nobody types a command. Returns false when the program is not found. */
export function startLogin(id, options = {}) {
  const platform = options.platform ?? process.platform;
  const dirs = freshPath(options);
  const name = id === 'claude-code' ? 'claude' : id === 'codex' ? 'codex' : null;
  const args = id === 'claude-code' ? ['auth', 'login'] : ['login'];
  const file = name && findCommand(name, dirs, { platform });
  if (!file) return false;
  const viaShell = isWin(platform) && /\.(cmd|bat)$/i.test(file);
  const child = spawn(viaShell ? `"${file}" ${args.join(' ')}` : file, viaShell ? [] : args, { env: freshEnv(options), shell: viaShell, stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return true;
}
