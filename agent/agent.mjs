#!/usr/bin/env node
// tegami-agent: puts an AI on your own computer into Tegami as a friend.
//
//   tegami-agent pair [--name Claude] [--minutes 10] [--browser]
//       Shows the AI's invite link with a one-time code as a QR code. Reading it in Tegami
//       adds the AI, and the app sends the code back: the AI trusts that person and registers.
//   tegami-agent backend [claude-code | codex | ollama | local | anthropic | openai | gemini | openrouter | command]
//       [--model <name>] [--url <address>] [--run "<command line>"] [--prompt-arg]
//       [--run-with-tools "<command line>"] [--label <shown model>]
//       Which AI writes the replies (default: Claude Code). Without a name, shows the current one.
//       claude-code and codex are programs on this computer, run as ready-made command lines.
//       command: any AI's command line, saved with --run. It gets one plain text (the instructions,
//       the conversation so far, the new message) on stdin and prints the reply. With --prompt-arg
//       the text is the last argument instead (no shell: the program must be an .exe on Windows).
//       --run-with-tools: the line used for everyday replies when the setting "tools" is on.
//       It runs in an empty folder (command-work) inside the AI friend's folder. Example:
//         tegami-agent backend command --run "codex exec --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules -s read-only -" --label "Codex"
//       If you use a command signed in with a service account (ChatGPT and so on), check
//       that service's terms yourself.
//   tegami-agent key [backend] [--remove]
//       Saves the API key for a backend, typed hidden or piped on stdin.
//   tegami-agent try [text]
//       Asks the AI once with the current backend.
//   tegami-agent init [--name Claude] [--model "Anthropic Claude"]
//       Makes the AI's own Tegami key and prints its invite link.
//       Open the link in Tegami to add the AI as a friend.
//   tegami-agent add <your invite link> [--trust]
//       Adds you to the AI's contacts. --trust lets the watcher reply to you.
//   tegami-agent contacts | invite | send <name or link> <text>
//   tegami-agent watch [--command "<cmd>"]
//       Keeps running. Each message from a trusted contact is answered by the AI.
//       The backend writes the reply (Claude Code by default). The conversation per person is kept in history.json.
//       --command: a command line for this run only (instead of the one saved by `backend command --run`).
//       --log <file>: also write the log to a file (used when started at login).
//       Only one watcher runs per AI friend; a second one exits (code 3).
//       Messages that arrived while the watcher was off (up to a day) are answered.
//       Also answers a trusted contact's app when it asks for a reply draft for one of
//       their chats (the app decides what the AI may read: its AI permissions). The chat
//       is kept in memory only, and the AI runs once, with no tools and no saved conversation.
//   tegami-agent autostart on | off | status
//       Runs `keep` every time you log in: a Task Scheduler task (Windows), a launchd agent
//       (macOS) or a systemd user unit (Linux).
//   tegami-agent keep [--log <file>]
//       Runs `watch` and starts it again 10 seconds after it stops.
//   tegami-agent mcp [--include-contacts] [--include-ai] [--include-groups]
//       MCP server over stdio, so Claude Code (or any MCP client) can read and send
//       Tegami messages during a conversation. It shows what trusted people wrote; the
//       flags also show other contacts, other people's AIs and groups, marked as others' words.
//   tegami-agent setting [<name> <value>]
//       Shows or changes this AI friend's settings (settings.json): tools, remember, keepDays,
//       dailyReplies, mcpContacts, mcpPeerAis, mcpGroups,
//       modelCheck (AIの検査: the backend checks what goes out unseen by the owner; on by default).
//   tegami-agent audit
//       Lists the settings that are riskier than the defaults, and how to put each back. Changes
//       nothing, connects to nothing, asks no AI. Exit code 1 when there is a warning.
//   tegami-agent stop | resume
//       Stops the AI (no replies, nothing sent) until resume. The owner's app can do the same.
//
// Options: --agent <folder name> (default "claude") picks which AI friend to use.
// --allow-tools (everyday replies use the backend's tool-open line, runWithTools: Claude Code opens its tools), --no-memory (keep nothing) and --no-model-check
// (no AIの検査 by a model) on watch and mcp, for one run.
// --insecure-store: where the computer has no secret store (a server with no keyring), keep the
// AI's key and API keys unencrypted in its folder. Without it, init and key refuse there.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { autostartCommands, autostartFile, carriedEnv, keepArgs, launchdPlist, systemdUnit } from './autostart.mjs';
import { aboutOf } from './about.mjs';
import { runAudit } from './audit.mjs';
import { BACKENDS, backendLabel, endPrograms, loadBackend, loadKeys, ownEnv, ownerFileNote, saveBackend, saveKey } from './backends.mjs';
import { Agent, DRAFT_DETAIL, PAIR_TTL, loadSettings, needsInit, parseInvite, saveSettings, shortId } from './lib.mjs';
import { heldNotice } from './check.mjs';
import { qrHtml, qrTerminal } from './qr.mjs';
import { TOOLS_OPEN, createGateway } from './gateway.mjs';

export { ownEnv };

const SCRIPT = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, v && !v.startsWith('--') ? 2 : 1);
  return v && !v.startsWith('--') ? v : true;
};
// An on/off flag takes no value: the word after it (a command, a link) stays where it is.
const on = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};
const agentName = flag('agent') ?? 'claude';
// Where the computer has no secret store: keep the AI's key and API keys unencrypted, on purpose.
if (on('insecure-store')) process.env.TEGAMI_INSECURE_STORE = '1';
// `audit` changes nothing, so no Agent is made for it (making one moves old files to their new form).
const agent = argv.find((a) => !a.startsWith('--')) === 'audit' ? null : new Agent(agentName);
// Flags that open something for this run only (settings.json keeps what is chosen for good).
const runFlags = {
  tools: on('allow-tools') ? true : undefined,
  remember: on('no-memory') ? false : undefined,
  modelCheck: on('no-model-check') ? false : undefined,
  mcpContacts: on('include-contacts') ? true : undefined,
  mcpPeerAis: on('include-ai') ? true : undefined,
  mcpGroups: on('include-groups') ? true : undefined,
};
for (const [k, v] of Object.entries(runFlags)) if (agent && v !== undefined) agent.settings[k] = v;
const gw = agent ? createGateway(agent) : {};
const { log, runningPid, takeLock, tellAlive, responder, checker, onPair } = gw;
const keepLockFile = gw.keepLockFile;
const cmd = argv.shift();

// The ways to connect an AI (README.md says more).
const WAYS = [
  'Which AI writes the replies (tegami-agent backend <name>):',
  '  claude-code  Claude Code signed in with your own account (the default).',
  '  codex        Codex signed in with your own account.',
  '  ollama/local A model on this computer. Messages do not leave it.',
  '  anthropic, openai, gemini, openrouter',
  '               Your own API key.',
  '  command      Any AI command line (backend command --run "<command>" [--prompt-arg]).',
].join('\n');

const commands = {
  init() {
    const name = flag('name');
    const model = flag('model');
    agent.init({ name: typeof name === 'string' ? name : undefined, model: typeof model === 'string' ? model : undefined });
    console.log(`AI friend: ${agent.profile.name}${agent.profile.model ? ` (${agent.profile.model})` : ''}`);
    console.log(`Folder:    ${agent.dir}`);
    console.log(`\nOpen this link in Tegami to add the AI as a friend:\n${agent.invite}`);
    console.log(`\nThen pair it with your app (the owner is the one person it is paired with):\n  tegami-agent pair`);
    console.log(`\n${WAYS}`);
  },
  invite() {
    needsInit(agent);
    console.log(agent.invite);
  },
  async add() {
    needsInit(agent);
    let trusted = on('trust');
    const name = flag('name');
    const p = parseInvite(argv[0] ?? '');
    if (!p) throw new Error('Give an invite link or an npub.');
    // An AI has one owner. --trust makes this person the owner only when there is none yet;
    // everyone else the AI answers comes from the owner's app (its list), never from here.
    let kept = false;
    if (trusted) {
      if (agent.owner && agent.owner.pubkey !== p.pubkey) {
        trusted = false;
        kept = true;
      } else if (!agent.owner) agent.setOwner(p.pubkey, 'add');
    }
    const c = agent.addContact({ pubkey: p.pubkey, name: typeof name === 'string' ? name : p.name, trusted });
    console.log(`Added ${c.name}${c.trusted ? ' (the owner of this AI)' : ''}`);
    if (kept) console.log('Not made the owner: this AI already has one. Other people it may answer come from the owner\'s app. To change the owner, pair again (tegami-agent pair).');
    // The relay only takes messages from registered keys. An invite link carries its
    // owner's invite code (&c=); the AI registers with it, as invited by that person.
    if (p.code) {
      const r = await agent.register({ invite: p.code }).catch((e) => ({ member: false, error: e.message }));
      if (r.member && !r.inviteError) console.log('Registered with the Tegami relay (invited by this person).');
      else if (!r.member) console.log(`Could not register with the relay: ${r.error ?? 'unknown'}. Ask for a new invite link.`);
    }
  },
  contacts() {
    needsInit(agent);
    for (const c of agent.contacts) console.log(`${agent.isOwner(c.pubkey) ? '*' : ' '} ${c.name}  ${c.pubkey}`);
  },
  async send() {
    needsInit(agent);
    const name = argv[0] ?? '';
    const to = name.includes(',') ? (agent.groupApproved(name) ? { pubkey: name, name: 'group' } : null) : agent.contact(name);
    if (!to) throw new Error(`Unknown contact: ${argv[0]}`);
    const body = argv.slice(1).join(' ');
    // The list of people may have changed on the relay since the last run.
    await agent.connect();
    // Only the owner, and another person's AI the owner allowed, get it from this AI's key. The rest
    // waits for the owner to press send in the app (askOwnerToSend returns once the relay has the ask).
    const why = agent.ownerReason(to.pubkey, body);
    if (!why) {
      await agent.send(to.pubkey, body);
      console.log(`Sent to ${to.name}`);
    } else {
      try {
        await agent.askOwnerToSend(to.pubkey, body, why);
        console.log(`Not sent yet: your owner was asked in the app to send it to ${to.name}. Do not send it again.`);
      } catch (e) {
        if (e.code !== 'GROUP' || !agent.owner) throw e;
        await agent.send(agent.owner.pubkey, heldNotice(to.name, why === 'DRAFT' ? DRAFT_DETAIL : why, body), { notice: true });
        console.log('Not sent: this AI does not write to a group by itself. Your owner was told.');
      }
    }
    agent.close();
  },
  async watch() {
    needsInit(agent);
    const command = flag('command');
    const logTo = flag('log');
    // Run by the desktop app as its own process: it asks this process to leave by a message, so the lock file is let go.
    process.parentPort?.on('message', (e) => {
      if (e.data?.type !== 'stop') return;
      endPrograms();
      void tellAlive(false).then(() => process.exit(0), () => process.exit(0));
    });
    const r = await gw.watch({ command: typeof command === 'string' ? command : undefined, logTo: typeof logTo === 'string' ? logTo : undefined });
    if (!r.ok) process.exit(r.code);
  },
  async pair() {
    // Shows the AI's invite link with a one-time code as a QR code. Reading it with Tegami's
    // QR code scan adds the AI as a friend, and the app sends the code back: the AI then
    // trusts that person and registers with the code in their invite link.
    const name = flag('name');
    const minutes = Number(flag('minutes') ?? PAIR_TTL / 60);
    const browser = on('browser');
    if (!(minutes > 0 && minutes <= 60)) throw new Error('--minutes is 1 to 60.');
    if (!agent.ready) agent.init({ name: typeof name === 'string' ? name : undefined, model: backendLabel(loadBackend(agent.dir)), about: aboutOf(loadBackend(agent.dir)) });
    else if (typeof name === 'string') agent.init({ name });
    const { link, expires } = agent.startPairing(Math.round(minutes * 60));
    const until = new Date(expires * 1000).toLocaleTimeString();
    console.log(`AI friend: ${agent.profile.name}${agent.profile.model ? ` (${agent.profile.model})` : ''}\n`);
    console.log(qrTerminal(link));
    console.log(`In Tegami, open 友だち追加 > QRコードスキャン and read this code (works once, until ${until}).`);
    console.log(`Or open this link on your phone:\n${link}\n`);
    const page = join(agent.dir, 'pair.html');
    if (browser) {
      writeFileSync(page, qrHtml(link, agent.profile.name, until));
      openFile(page);
      console.log(`The QR code is also open in your browser (${page}).`);
    }
    const end = () => {
      agent.stopPairing();
      rmSync(page, { force: true });
    };
    process.on('SIGINT', () => {
      end();
      process.exit(130);
    });
    const done = new Promise((resolve) => agent.pairListeners.add(async (r) => (await onPair(r, console.log)) && resolve(true)));
    await agent.connect();
    const ok = await Promise.race([done, new Promise((r) => setTimeout(() => r(false), expires * 1000 - Date.now()))]);
    end();
    agent.close();
    if (!ok) {
      console.log('The code has expired. Run `tegami-agent pair` again for a new one.');
      process.exit(1);
    }
    console.log('\nNext: keep the AI answering with `tegami-agent autostart on` (or `tegami-agent watch`).');
    process.exit(0);
  },
  backend() {
    // Which AI writes the replies. Without arguments, shows the current one.
    const model = flag('model');
    const url = flag('url');
    const label = flag('label');
    const run = flag('run');
    const runWithTools = flag('run-with-tools');
    const promptArg = on('prompt-arg');
    const type = argv[0];
    if (!type) {
      const b = loadBackend(agent.dir);
      const keys = loadKeys(agent.dir);
      console.log(`Backend: ${b.type}${b.model ? `  model: ${b.model}` : ''}${b.url ? `  url: ${b.url}` : ''}${b.run ? `  run: ${b.run}` : ''}${b.input === 'arg' ? '  (text as the last argument)' : ''}${b.runWithTools ? `  run with tools: ${b.runWithTools}` : ''}`);
      if (BACKENDS[b.type]?.key) console.log(`API key: ${keys[b.type] ? 'saved' : `not saved (tegami-agent key ${b.type})`}`);
      console.log(`Shown as: ${agent.profile.model || '(nothing)'}`);
      console.log(`\nBackends: ${Object.keys(BACKENDS).join(', ')}`);
      return;
    }
    const b = saveBackend(agent.dir, { type, model: typeof model === 'string' ? model : undefined, url: typeof url === 'string' ? url : undefined, run: typeof run === 'string' ? run : undefined, promptArg, runWithTools: typeof runWithTools === 'string' ? runWithTools : undefined });
    // The model people see (philosophy #93) follows the backend, unless --label says otherwise.
    agent.init({ model: typeof label === 'string' ? label : backendLabel(b) || agent.profile.model, about: aboutOf(b) });
    console.log(`Backend: ${b.type}${b.model ? ` (${b.model})` : ''}. Shown as: ${agent.profile.model}`);
    const note = ownerFileNote(b);
    if (note) console.log(note);
    if (BACKENDS[type].key === true && !loadKeys(agent.dir)[type]) console.log(`Now save the API key: tegami-agent key ${type}`);
    console.log('People who added this AI before see the new model after they read a new QR code (tegami-agent pair).');
    console.log('A watcher that is running uses the new backend after it starts again.');
  },
  async key() {
    // Saves an API key, read from the keyboard (hidden) or from stdin. Never from the command
    // line, so it does not end up in the shell's history. --remove deletes it.
    const remove = on('remove');
    const type = argv[0] ?? loadBackend(agent.dir).type;
    if (!BACKENDS[type]?.key) throw new Error(`${type} does not take an API key.`);
    if (remove) {
      saveKey(agent.dir, type, '');
      console.log(`Removed the API key for ${type}.`);
      return;
    }
    const value = (await readSecret(`API key for ${type} (hidden): `)).trim();
    if (!value) throw new Error('No key was given.');
    saveKey(agent.dir, type, value);
    const sealed = typeof JSON.parse(readFileSync(join(agent.dir, 'keys.json'), 'utf8')).store === 'string';
    console.log(`Saved the API key for ${type} in ${join(agent.dir, 'keys.json')}${sealed ? ', encrypted by this computer' : ' (not encrypted)'}.`);
    console.log("Set a monthly spending limit for this key in the company's console: replies are paid by use.");
  },
  setting() {
    // Shows the settings, or sets one: tegami-agent setting <name> <value>.
    const [name, value] = argv;
    if (name) {
      if (value === undefined) throw new Error('Use: tegami-agent setting <name> <value>');
      const s = saveSettings(agent.dir, { [name]: value });
      console.log(`${name}: ${s[name]}`);
      if (name === 'tools' && s.tools) console.log(TOOLS_OPEN);
      console.log('A watcher that is running uses it after it starts again.');
      return;
    }
    for (const [k, v] of Object.entries(loadSettings(agent.dir))) console.log(`${k}: ${v}`);
  },
  audit() {
    process.exitCode = runAudit(agentName);
  },
  async stop() {
    // The same as the app's stop: no replies, nothing sent, until resume.
    agent.setStopped(true, Math.floor(Date.now() / 1000), 'this computer');
    console.log(`${agent.profile.name} is stopped: no replies and nothing sent until: tegami-agent resume`);
    // The owner's app shows this AI as offline right away (best effort).
    await tellAlive(false);
  },
  async resume() {
    agent.setStopped(false, Math.floor(Date.now() / 1000), 'this computer');
    // The owner's app stop is the owner's: this computer cannot end it.
    if (agent.stoppedByApp) {
      console.log(`${agent.profile.name} is still stopped by your app. Resume it there (AI tab).`);
      return;
    }
    console.log(`${agent.profile.name} may reply and send again.`);
    // Only a running watcher is online again.
    if (runningPid()) await tellAlive(true);
  },
  async try() {
    // Asks the AI one question with the current backend, to check that it answers.
    needsInit(agent);
    const command = flag('command');
    const text = argv.join(' ') || 'こんにちは';
    const reply = responder(typeof command === 'string' ? command : undefined);
    console.log(await reply(text, { draft: true }));
  },
  autostart() {
    needsInit(agent);
    const action = argv[0] ?? 'status';
    const logPath = join(agent.dir, 'watch.log');
    const platform = process.env.TEGAMI_PLATFORM ?? process.platform;
    if (platform === 'darwin' || platform === 'linux') return autostartUnix(platform, action, logPath);
    if (platform !== 'win32') throw new Error(`autostart is not built for ${platform}. Run \`watch\` with your system's own service manager.`);
    const task = `Tegami agent ${agentName}`;
    // The first version put a script in the Startup folder; it vanished around a Windows upgrade.
    const legacy = join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `tegami-agent-${agentName}.vbs`);
    rmSync(legacy, { force: true });
    const schtasks = (...args) => execFileSync('schtasks', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const exists = () => {
      try {
        schtasks('/Query', '/TN', task);
        return true;
      } catch {
        return false;
      }
    };
    if (action === 'on') {
      const xml = join(agent.dir, 'task.xml');
      writeFileSync(xml, '﻿' + taskXml(logPath), 'utf16le');
      try {
        schtasks('/Create', '/TN', task, '/XML', xml, '/F');
      } finally {
        rmSync(xml, { force: true });
      }
      // Start it now too, so there is no need to sign out and in.
      if (!runningPid(keepLockFile())) schtasks('/Run', '/TN', task);
      console.log(`On. ${agent.profile.name} starts hidden every time you sign in (Task Scheduler: "${task}").`);
      console.log(`Log: ${logPath}`);
    } else if (action === 'off') {
      if (exists()) schtasks('/Delete', '/TN', task, '/F');
      let stopped = false;
      for (const pid of [runningPid(keepLockFile()), runningPid()]) {
        if (!pid) continue;
        try {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
          stopped = true;
        } catch {
          // already gone
        }
      }
      console.log(`Off. ${agent.profile.name} no longer starts at sign-in${stopped ? ', and the running watcher was stopped' : ''}.`);
    } else if (action === 'status') {
      const pid = runningPid();
      console.log(`Starts at sign-in: ${exists() ? 'yes' : 'no'}`);
      console.log(`Running now:       ${pid ? `yes (process ${pid})` : 'no'}`);
      if (agent.state.alive) console.log(`Last heartbeat:    ${new Date(agent.state.alive * 1000).toLocaleString()}`);
      if (existsSync(logPath)) {
        const tail = readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-5);
        console.log(`\nLast log lines (${logPath}):\n${tail.join('\n')}`);
      }
    } else {
      throw new Error('Use: autostart on | off | status');
    }
  },
  async keep() {
    // Runs the watcher and starts it again 10 seconds after it stops, unless another
    // watcher is already running (exit code 3). Task Scheduler starts this at sign-in.
    needsInit(agent);
    const logTo = flag('log');
    if (typeof logTo === 'string') gw.setLogFile(logTo);
    if (!takeLock(keepLockFile())) return log(`keep is already running (process ${runningPid(keepLockFile())}); not starting another`);
    for (;;) {
      const args = [SCRIPT, 'watch', '--agent', agentName, ...(gw.getLogFile() ? ['--log', gw.getLogFile()] : [])];
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
        child.on('exit', resolve);
        child.on('error', () => resolve(1));
      });
      if (code === 3) return;
      log(`watcher stopped (exit ${code}); starting again in 10 seconds`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  },
  async mcp() {
    needsInit(agent);
    const { startMcp } = await import('./mcp.mjs');
    await startMcp(agent, { check: checker(() => responder()) });
  },
};

/**
 * The Task Scheduler task: at this person's sign-in, run `keep` with no window
 * (conhost --headless), as this person, with no time limit and also on battery.
 */
function taskXml(logPath) {
  const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  const args = `--headless "${process.execPath}" "${SCRIPT}" keep --agent "${agentName}" --log "${logPath}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Tegami: keeps the AI friend "${x(agentName)}" answering messages (tegami-agent). Turn off with: node agent.mjs autostart off</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${x(user)}</UserId>
      <Delay>PT20S</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${x(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>10</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${x(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'conhost.exe'))}</Command>
      <Arguments>${x(args)}</Arguments>
      <WorkingDirectory>${x(agent.dir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** Reads one line without showing it (a terminal), or the first line piped in. */
function readSecret(prompt) {
  const input = process.stdin;
  if (!input.isTTY) {
    return new Promise((resolve) => {
      let s = '';
      input.setEncoding('utf8');
      input.on('data', (d) => (s += d)).on('end', () => resolve(s.split(/\r?\n/)[0] ?? ''));
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let s = '';
    input.setRawMode(true);
    input.setEncoding('utf8');
    const onData = (d) => {
      for (const ch of d) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stdout.write('\n');
          resolve(s);
          return;
        }
        if (ch === '\u0003') {
          input.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
        else s += ch;
      }
    };
    input.on('data', onData);
    input.resume();
  });
}

/** Opens a file with the system's default program (the browser for .html). */
function openFile(path) {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', path]] : process.platform === 'darwin' ? ['open', [path]] : ['xdg-open', [path]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    // the link is printed too
  }
}

/**
 * autostart on macOS (a launchd agent in ~/Library/LaunchAgents) and Linux (a systemd user
 * unit in ~/.config/systemd/user). For tests on Windows: TEGAMI_PLATFORM picks the system,
 * TEGAMI_AUTOSTART_HOME the home folder, and TEGAMI_AUTOSTART_DRY=1 writes the file but only
 * prints the launchctl / systemctl commands.
 */
function autostartUnix(platform, action, logPath) {
  const dry = !!process.env.TEGAMI_AUTOSTART_DRY;
  const home = process.env.TEGAMI_AUTOSTART_HOME ?? homedir();
  const file = autostartFile(platform, agentName, home);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const exec = (list) => {
    for (const { cmd, ignoreFail } of list) {
      if (dry) {
        console.log(`would run: ${cmd.join(' ')}`);
        continue;
      }
      try {
        execFileSync(cmd[0], cmd.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        if (!ignoreFail) throw new Error(`${cmd.join(' ')} failed: ${String(e.stderr || e.message).trim()}`);
      }
    }
  };
  if (action === 'on') {
    const spec = { agentName, args: keepArgs({ node: process.execPath, script: SCRIPT, agentName, logPath }), env: carriedEnv(), workDir: agent.dir };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, platform === 'darwin' ? launchdPlist(spec) : systemdUnit(spec));
    exec(autostartCommands(platform, 'on', { agentName, file, uid }));
    console.log(`On. ${agent.profile.name} starts every time you log in (${file}).`);
    if (platform === 'linux') console.log('To keep it running while you are logged out too: loginctl enable-linger');
    console.log(`Log: ${logPath}`);
  } else if (action === 'off') {
    exec(autostartCommands(platform, 'off', { agentName, file, uid }));
    rmSync(file, { force: true });
    console.log(`Off. ${agent.profile.name} no longer starts at login.`);
  } else if (action === 'status') {
    const pid = runningPid();
    console.log(`Starts at login:   ${existsSync(file) ? 'yes' : 'no'} (${file})`);
    console.log(`Running now:       ${pid ? `yes (process ${pid})` : 'no'}`);
    if (agent.state.alive) console.log(`Last heartbeat:    ${new Date(agent.state.alive * 1000).toLocaleString()}`);
    if (existsSync(logPath)) {
      const tail = readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-5);
      console.log(`\nLast log lines (${logPath}):\n${tail.join('\n')}`);
    }
  } else {
    throw new Error('Use: autostart on | off | status');
  }
}

const fn = commands[cmd];
if (!fn) {
  console.log('Commands: pair, init, invite, add, contacts, send, backend, key, try, setting, audit, stop, resume, watch, keep, autostart, mcp');
  process.exit(cmd ? 1 : 0);
}
// .then(fn): a command that throws at once (init where there is no store) is caught here too,
// and prints its one-line message instead of a stack trace.
Promise.resolve()
  .then(fn)
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
