// The backends that write replies (backends.mjs), against a stand-in API server on this
// computer that answers like Anthropic, OpenAI (and OpenRouter, Ollama, llama.cpp) and Gemini.
// Nothing here reaches a real AI service.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BACKENDS, backendLabel, callApi, commandSpec, loadBackend, loadKeys, makeResponder, saveBackend, saveKey, tokenize } from '../backends.mjs';
import { Vault } from '../vault.mjs';

const ROOT = resolve(import.meta.dirname, '..');
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const throws = async (fn) => {
  try {
    await fn();
    return '';
  } catch (e) {
    return e.message;
  }
};

const KEY = 'sk-test-ABCDEFGHIJKLMNOP1234';
const requests = [];
let mode = 'ok';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    const json = body ? JSON.parse(body) : {};
    requests.push({ path: req.url, headers: req.headers, body: json });
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (mode === 'echo-key') return send(401, { error: { message: `bad key ${req.headers['x-api-key'] ?? req.headers.authorization}` } });
    if (mode === 'refusal') return send(200, { stop_reason: 'refusal', content: [] });
    const last = (list) => list[list.length - 1];
    if (req.url === '/v1/messages') {
      const text = last(json.messages).content;
      return send(200, { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: `anthropic: ${text}` }] });
    }
    if (req.url === '/v1/chat/completions') return send(200, { choices: [{ message: { role: 'assistant', content: `openai: ${last(json.messages).content}` } }] });
    const g = req.url.match(/^\/v1beta\/models\/([^:]+):generateContent$/);
    if (g) return send(200, { candidates: [{ content: { role: 'model', parts: [{ text: `gemini(${decodeURIComponent(g[1])}): ${last(json.contents).parts[0].text}` }] } }] });
    send(404, { error: { message: 'no such route' } });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const DIR = mkdtempSync(join(tmpdir(), 'tegami-backends-'));

try {
  const state = { lastRead: 0, replied: [] };
  // The records key stands in for one from the AI's key (vault.mjs).
  const vault = new Vault(DIR, () => randomBytes(32));
  const responder = () => makeResponder({ dir: DIR, config: loadBackend(DIR), system: 'SYS', draftSystem: 'DRAFT', state, saveState: () => {}, vault });

  // ---------- Anthropic ----------
  saveBackend(DIR, { type: 'anthropic', model: 'claude-test', url: `${BASE}/v1` });
  check('without a key, an API backend says how to save one', (await throws(() => responder()('x', { peer: 'a' }))).includes('tegami-agent key anthropic'));
  saveKey(DIR, 'anthropic', KEY);
  requests.length = 0;
  check('Anthropic: the reply is the text, without thinking blocks', (await responder()('こんにちは', { peer: 'a' })) === 'anthropic: こんにちは');
  const a = requests[0];
  check('Anthropic: the key goes in x-api-key with an anthropic-version', a.headers['x-api-key'] === KEY && !!a.headers['anthropic-version'] && !a.headers.authorization);
  check('Anthropic: model, system and message are sent', a.body.model === 'claude-test' && a.body.system === 'SYS' && a.body.messages.length === 1 && a.body.max_tokens > 0);
  await responder()('2回目', { peer: 'a' });
  const second = requests[1].body.messages;
  check('Anthropic: the conversation with a person continues', second.length === 3 && second[0].content === 'こんにちは' && second[1].role === 'assistant' && second[2].content === '2回目');
  await responder()('別の人', { peer: 'b' });
  check('each person has their own conversation', requests[2].body.messages.length === 1);
  await responder()('下書き', { draft: true, peer: 'a' });
  check('a draft has no conversation and its own instructions', requests[3].body.messages.length === 1 && requests[3].body.system === 'DRAFT');
  check('a draft is not kept in the conversation', !JSON.stringify(vault.read('history.json', {})).includes('下書き') && JSON.stringify(vault.read('history.json', {})).includes('2回目'));
  check('history.json on disk shows no words', !readFileSync(join(DIR, 'history.json'), 'utf8').includes('2回目'));
  mode = 'refusal';
  check('Anthropic: a refusal is an error, not an empty reply', (await throws(() => responder()('x', { peer: 'a' }))).includes('declined'));
  mode = 'echo-key';
  const err = await throws(() => responder()('x', { peer: 'a' }));
  check(`an error that repeats the key does not show the key (${err})`, err.includes('401') && !err.includes(KEY) && err.includes('[key]'));
  mode = 'ok';

  // ---------- OpenAI and the servers that speak its API ----------
  for (const [type, label] of [
    ['openai', 'OpenAI gpt-test'],
    ['openrouter', 'vendor/model-test (OpenRouter)'],
  ]) {
    const model = type === 'openai' ? 'gpt-test' : 'vendor/model-test';
    saveBackend(DIR, { type, model, url: `${BASE}/v1` });
    saveKey(DIR, type, KEY);
    requests.length = 0;
    const r = await responder()('やあ', { peer: 'c' });
    const q = requests[0];
    check(`${type}: reply`, r === 'openai: やあ');
    check(`${type}: Bearer key, system first, model`, q.headers.authorization === `Bearer ${KEY}` && q.body.messages[0].role === 'system' && q.body.messages[0].content === 'SYS' && q.body.model === model);
    check(`${type}: the invite shows "${label}"`, backendLabel(loadBackend(DIR)) === label);
  }
  saveBackend(DIR, { type: 'ollama', model: 'llama3.2', url: `${BASE}/v1` });
  requests.length = 0;
  check('Ollama: works without a key and sends none', (await responder()('ローカル', { peer: 'd' })) === 'openai: ローカル' && !requests[0].headers.authorization);
  check('Ollama: the invite shows the model and Ollama', backendLabel(loadBackend(DIR)) === 'llama3.2 (Ollama)');
  check('Ollama: the default address is this computer', saveBackend(DIR, { type: 'ollama', model: 'llama3.2' }).url === 'http://localhost:11434/v1');
  check('local (llama.cpp) needs an address', (await throws(() => saveBackend(DIR, { type: 'local', model: 'm' }))).includes('--url'));
  saveBackend(DIR, { type: 'local', model: 'qwen', url: `${BASE}/v1/` });
  requests.length = 0;
  check('local: replies through the OpenAI chat API', (await responder()('llama', { peer: 'e' })) === 'openai: llama' && requests[0].path === '/v1/chat/completions');

  // ---------- Gemini ----------
  saveBackend(DIR, { type: 'gemini', model: 'gemini-test', url: `${BASE}/v1beta` });
  saveKey(DIR, 'gemini', KEY);
  requests.length = 0;
  check('Gemini: reply', (await responder()('はろー', { peer: 'f' })) === 'gemini(gemini-test): はろー');
  const g = requests[0];
  check('Gemini: key in x-goog-api-key, not in the address', g.headers['x-goog-api-key'] === KEY && !g.path.includes(KEY));
  check('Gemini: system instruction and user role', g.body.systemInstruction.parts[0].text === 'SYS' && g.body.contents[0].role === 'user');
  await responder()('つづき', { peer: 'f' });
  check('Gemini: earlier replies go back as the model role', requests[1].body.contents.map((c) => c.role).join() === 'user,model,user');

  // ---------- rules ----------
  check('Antigravity is refused', (await throws(() => saveBackend(DIR, { type: 'antigravity' }))).includes('not supported'));
  check('an API backend needs a model', (await throws(() => saveBackend(DIR, { type: 'openai' }))).includes('--model'));
  saveBackend(DIR, { type: 'openai', model: 'x', url: 'http://example.com/v1' });
  check('a key is never sent over plain http to another computer', (await throws(() => responder()('x', { peer: 'g' }))).includes('https'));
  check('Claude Code is the default and shows as Anthropic Claude', backendLabel({ type: 'claude-code' }) === 'Anthropic Claude' && loadBackend(mkdtempSync(join(tmpdir(), 'tegami-empty-'))).type === 'claude-code');
  check('the Anthropic API is called directly too', (await callApi('anthropic', { url: `${BASE}/v1`, model: 'm', key: KEY, system: 's', turns: [{ role: 'user', text: 'hi' }] })) === 'anthropic: hi');


  // ---------- any AI's command line ----------
  const ECHO = `node "${join(ROOT, 'test', 'echo-ai.mjs')}"`;
  const CDIR = mkdtempSync(join(tmpdir(), 'tegami-command-'));
  const cvault = new Vault(CDIR, () => randomBytes(32));
  const cstate = { lastRead: 0, replied: [] };
  const cresp = () => makeResponder({ dir: CDIR, config: loadBackend(CDIR), system: 'SYS', draftSystem: 'DRAFT', checkSystem: 'CHECK', state: cstate, saveState: () => {}, vault: cvault });
  check('backend command needs --run', (await throws(() => saveBackend(CDIR, { type: 'command' }))).includes('--run'));
  check('backend command: an empty --run is refused', (await throws(() => saveBackend(CDIR, { type: 'command', run: '  ' }))).includes('--run'));
  check('backend command: the run line is saved', saveBackend(CDIR, { type: 'command', run: ECHO }).run === ECHO && loadBackend(CDIR).run === ECHO);
  const r1 = await cresp()('こんにちは', { peer: 'p' });
  check('command: the instructions and the new message are in the input', r1.startsWith('SYS\n') && r1.includes('--- 新しいメッセージ ---\nこんにちは') && !r1.includes('これまでの会話'));
  const r2 = await cresp()('2回目', { peer: 'p' });
  check('command: the 2nd call carries the 1st conversation', r2.includes('--- これまでの会話 ---') && r2.includes('相手: こんにちは') && r2.includes('あなた: SYS') && r2.includes('--- 新しいメッセージ ---\n2回目'));
  const r3 = await cresp()('別の人', { peer: 'q' });
  check('command: each person has their own conversation', !r3.includes('これまでの会話') && !r3.includes('こんにちは'));
  const rc = await cresp()('安全確認', { check: true, peer: 'p', timeout: 20000 });
  check('command: the check uses its own instructions and no conversation', rc.startsWith('CHECK\n') && !rc.includes('これまでの会話'));
  const rd = await cresp()('下書き', { draft: true, peer: 'p' });
  check('command: a draft uses the draft instructions and no conversation', rd.startsWith('DRAFT\n') && !rd.includes('これまでの会話'));
  const kept = JSON.stringify(cvault.read('history.json', {}));
  check('command: checks and drafts are not kept', !kept.includes('安全確認') && !kept.includes('下書き') && kept.includes('2回目'));
  const cwd = r1.split('CWD:')[1].trim();
  check(`command: runs in command-work, not in the AI friend's folder (${cwd})`, cwd.replace(/\\/g, '/').toLowerCase().endsWith('/command-work') && cwd.toLowerCase() !== CDIR.toLowerCase());
  check('command: --command on watch beats the saved run', (await cresp()('x', { draft: true })).includes('CWD:') && (await makeResponder({ dir: CDIR, config: { type: 'claude-code' }, system: 'S', draftSystem: 'D', state: cstate, saveState: () => {}, command: ECHO, vault: cvault })('y', { draft: true })).startsWith('D\n'));
  saveBackend(CDIR, { type: 'command', run: `${ECHO} fail` });
  check('command: exit code other than 0 is an error', (await throws(() => cresp()('x', { peer: 'z' }))).includes('boom'));
  saveBackend(CDIR, { type: 'command', run: `${ECHO} empty` });
  check('command: an empty answer is an error', (await throws(() => cresp()('x', { peer: 'z' }))).includes('printed nothing'));
  check('command: nothing is kept after an error', !JSON.stringify(cvault.read('history.json', {})).includes('"z"'));
  rmSync(CDIR, { recursive: true, force: true });

  // ---------- command specs: presets, input 'arg', tokenizer ----------
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check('tokenize: spaces split words', same(tokenize('a b   c'), ['a', 'b', 'c']));
  check('tokenize: double and single quotes keep spaces and are dropped', same(tokenize("x \"a b\" 'c d' e"), ['x', 'a b', 'c d', 'e']));
  check('tokenize: an empty quoted word stays, the other kind of quote stays inside', same(tokenize('x "" "it\'s"'), ['x', '', "it's"]));
  check('tokenize: a path with spaces in quotes', same(tokenize('node "C:/Program Files/a b.mjs" -p'), ['node', 'C:/Program Files/a b.mjs', '-p']));
  check('tokenize: an open quote is an error', (await throws(() => tokenize('a "b'))).includes('quote'));
  check('codex preset: stdin, no tools line, shown as OpenAI Codex', (() => {
    const sp = commandSpec({ type: 'codex' });
    return sp.run.startsWith('codex exec ') && sp.run.endsWith(' -') && sp.input === 'stdin' && !sp.runWithTools && backendLabel({ type: 'codex' }) === 'OpenAI Codex';
  })());
  check('claude-code preset: closed line, open line, stdin', (() => {
    const sp = commandSpec({ type: 'claude-code' });
    return sp.run.includes('--tools ""') && sp.run.includes('--no-session-persistence') && !sp.runWithTools.includes('--tools') && sp.input === 'stdin';
  })());
  check('no backend.json: Claude Code preset', commandSpec(loadBackend(mkdtempSync(join(tmpdir(), 'tegami-empty-')))).run.startsWith('claude -p'));
  check('saved codex-like command (stdin, shell) still resolves', (() => {
    const sp = commandSpec({ type: 'command', run: 'codex exec --skip-git-repo-check --ephemeral -s read-only -' });
    return sp.run.startsWith('codex exec') && sp.input === 'stdin' && !sp.runWithTools;
  })());
  check('saved agy-stdin command still resolves', commandSpec({ type: 'command', run: 'node C:/x/agy-stdin.mjs' }).input === 'stdin');
  check('--command beats the preset and the saved line', commandSpec({ type: 'claude-code' }, 'my-ai').run === 'my-ai' && commandSpec({ type: 'command', run: 'a', input: 'arg' }, 'my-ai').input === 'stdin');
  check('an API backend has no command spec', commandSpec({ type: 'openai', model: 'x' }) === null && !BACKENDS.openai.preset);
  check('command without a line has no spec', commandSpec({ type: 'command' }) === null);
  const SD = mkdtempSync(join(tmpdir(), 'tegami-spec-'));
  check('saveBackend codex: only the type is saved', same(saveBackend(SD, { type: 'codex' }), { type: 'codex' }) && same(loadBackend(SD), { type: 'codex' }));
  check('saveBackend --prompt-arg stores input arg', saveBackend(SD, { type: 'command', run: 'foo "a b"', promptArg: true }).input === 'arg' && loadBackend(SD).input === 'arg');
  check('saveBackend --run-with-tools stores the open line', saveBackend(SD, { type: 'command', run: 'foo', runWithTools: ' foo --tools ' }).runWithTools === 'foo --tools' && !('input' in loadBackend(SD)));
  check('--prompt-arg and --run-with-tools go only with command', (await throws(() => saveBackend(SD, { type: 'codex', promptArg: true }))).includes('only with the command'));
  check('Antigravity stays refused (no built-in path)', (await throws(() => saveBackend(SD, { type: 'agy' }))).includes('not supported') && !BACKENDS.antigravity && !BACKENDS.agy);
  rmSync(SD, { recursive: true, force: true });

  const ARGAI = join(ROOT, 'test', 'argv-ai.mjs');
  const ADIR = mkdtempSync(join(tmpdir(), 'tegami-arg-'));
  const avault = new Vault(ADIR, () => randomBytes(32));
  const aresp = (command) => makeResponder({ dir: ADIR, config: saveBackend(ADIR, { type: 'command', run: `node "${ARGAI}"`, promptArg: true }), system: 'SYS', draftSystem: 'DRAFT', checkSystem: 'CHECK', state: {}, saveState: () => {}, vault: avault, command });
  const odd = '`a` & b | c "q" $(x) %PATH% 日本語';
  const ar1 = await aresp()(odd, { peer: 'p' });
  check('input arg: the text is the last argument, quoting characters arrive as they are (no shell)', ar1.includes('ARG:SYS\n') && ar1.includes(odd));
  check('input arg: stdin stays empty', ar1.includes('STDIN:0'));
  const ar2 = await aresp()('2回目', { peer: 'p' });
  check('input arg: the conversation is kept like any backend', ar2.includes('--- これまでの会話 ---') && ar2.includes('相手: ') && ar2.includes('--- 新しいメッセージ ---\n2回目'));
  process.env.CLAUDECODE = '1';
  const ar3 = await aresp()('env', { draft: true });
  delete process.env.CLAUDECODE;
  check('every command runs with the Claude Code session variable removed', ar3.includes('CC:\n') && !ar3.includes('CC:1'));
  // Long text: the oldest turns go first, in pairs.
  const LD = mkdtempSync(join(tmpdir(), 'tegami-long-'));
  const lvault = new Vault(LD, () => randomBytes(32));
  const lresp = makeResponder({ dir: LD, config: { type: 'command', run: `node "${ARGAI}"`, input: 'arg' }, system: 'SYS', draftSystem: 'D', state: {}, saveState: () => {}, vault: lvault });
  await lresp('FIRST' + 'x'.repeat(9000), { peer: 'p' });
  await lresp('SECOND' + 'y'.repeat(9000), { peer: 'p' });
  await lresp('THIRD' + 'z'.repeat(9000), { peer: 'p' });
  const lastOut = await lresp('LAST' + 'w'.repeat(9000), { peer: 'p' });
  const len = Number(lastOut.match(/LEN:(\d+)/)[1]);
  check('input arg: too long, so the oldest turns are dropped until it fits', len <= 30000 && len > 9000 && lastOut.includes('HAS_FIRST:false HAS_SECOND:true') && lastOut.includes('HAS_LAST:true'));
  check('and the history file still has everything', JSON.stringify(lvault.read('history.json', {})).includes('FIRST'));
  const tooLong = await throws(() => lresp('Q'.repeat(31000), { peer: 'other' }));
  check('input arg: a single message that is too long is a plain error', tooLong.includes('too long') && tooLong.includes('stdin'));
  if (process.platform === 'win32') {
    const wr = makeResponder({ dir: LD, config: { type: 'command', run: 'npm.cmd --version', input: 'arg' }, system: 'S', draftSystem: 'D', state: {}, saveState: () => {}, vault: lvault });
    const msg = await throws(() => wr('x', { draft: true }));
    check('input arg on Windows: a .cmd is refused with a plain message', msg.includes('.exe') && msg.includes('stdin'));
  }
  rmSync(LD, { recursive: true, force: true });
  rmSync(ADIR, { recursive: true, force: true });

  // ---------- the command line ----------
  const HOME = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
  const env = { ...process.env, TEGAMI_AGENT_HOME: HOME, TEGAMI_RELAYS: 'ws://127.0.0.1:1' };
  const cli = (args, input) => execFileSync(process.execPath, [join(ROOT, 'agent.mjs'), ...args], { env, encoding: 'utf8', input });
  cli(['init', '--name', 'テスト']);
  const set = cli(['backend', 'openai', '--model', 'gpt-test', '--url', `${BASE}/v1`]);
  check('backend: says the key is still needed', set.includes('tegami-agent key openai'));
  check('backend: the invite link now shows the model', decodeURIComponent(cli(['invite'])).includes('m=OpenAI gpt-test'));
  cli(['key', 'openai'], `${KEY}\n`);
  check('key: read from stdin and saved', loadKeys(HOME).openai === KEY);
  check('key: not readable in the file where the system has a store', process.env.TEGAMI_SECRET_STORE === 'plain' || process.platform !== 'win32' || !readFileSync(join(HOME, 'keys.json'), 'utf8').includes(KEY));
  check('backend: shows that a key is saved, not the key', (() => {
    const out = cli(['backend']);
    return out.includes('API key: saved') && !out.includes(KEY);
  })());
  requests.length = 0;
  // Not execFileSync: the stand-in server runs in this process and must keep answering.
  const tried = (await promisify(execFile)(process.execPath, [join(ROOT, 'agent.mjs'), 'try', 'テストです'], { env, encoding: 'utf8' })).stdout;
  check('try: asks the AI once', tried.trim() === 'openai: テストです');
  const files = readdirSync(HOME).filter((f) => f !== 'keys.json');
  check(`the key is in keys.json only (${files.join(', ')})`, files.every((f) => !readFileSync(join(HOME, f), 'utf8').includes(KEY)));
  cli(['key', 'openai', '--remove']);
  check('key --remove deletes it', !readFileSync(join(HOME, 'keys.json'), 'utf8').includes(KEY));
  check('backend --label overrides what is shown', cli(['backend', 'ollama', '--model', 'gemma', '--label', 'My Gemma']).includes('Shown as: My Gemma'));
  check('backend codex: saved as a preset, shown as OpenAI Codex', cli(['backend', 'codex']).includes('Shown as: OpenAI Codex') && loadBackend(HOME).type === 'codex');
  cli(['backend', 'command', '--run', `node "${join(ROOT, 'test', 'argv-ai.mjs')}"`, '--prompt-arg', '--run-with-tools', 'foo --open']);
  check('backend command --prompt-arg --run-with-tools are saved', loadBackend(HOME).input === 'arg' && loadBackend(HOME).runWithTools === 'foo --open');
  cli(['backend', 'command', '--run', ECHO, '--label', 'My AI']);
  const triedCmd = (await promisify(execFile)(process.execPath, [join(ROOT, 'agent.mjs'), 'try', 'コマンドで'], { env, encoding: 'utf8' })).stdout;
  check('try: runs the run line saved in backend.json', triedCmd.includes('--- 新しいメッセージ ---\nコマンドで') && triedCmd.includes('command-work'));
  check('backend command: --label is shown', decodeURIComponent(cli(['invite'])).includes('m=My AI'));
  rmSync(HOME, { recursive: true, force: true });
} finally {
  server.close();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
