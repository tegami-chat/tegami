// Forwarding and my friend AI, on the real screens: someone else's words forwarded to my AI are
// not read unless that person is one the AI may answer, and a forward to another person carries
// only the "not for AIs" tag. Also: an AI added by hand answers only once it is marked as mine.
//
//   node test/forward-web.test.mjs            (builds the web app, then runs)
//   SKIP_BUILD=1 node test/forward-web.test.mjs
// DIST = where the build goes (default dist-test/forward); RELAY_PORT, WEB_PORT as in web.test.mjs.
// The AI is the real tegami-agent with test/echo.mjs; its folder is a temporary one.

import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const AGENT = join(ROOT, '../agent');
const DIST = resolve(process.env.DIST || join(ROOT, 'dist-test', 'forward'));
const RELAY_PORT = Number(process.env.RELAY_PORT || 7481);
const WEB_PORT = Number(process.env.WEB_PORT || 8797);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const NOTICE = 'AIに読ませない相手の文か、「AIに読ませない」が付いた文なので、読みませんでした。';

if (!process.env.SKIP_BUILD) {
  await new Promise((ok, fail) => {
    const p = spawn('npx', ['expo', 'export', '--platform', 'web', '--output-dir', `"${DIST}"`, '--clear'], {
      cwd: ROOT,
      stdio: 'inherit',
      shell: true,
      env: {
        ...process.env,
        EXPO_PUBLIC_TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`,
        EXPO_PUBLIC_TEGAMI_FILES: `http://localhost:${RELAY_PORT}`,
        EXPO_PUBLIC_TURNSTILE_SITEKEY: '',
        EXPO_PUBLIC_TEGAMI_TEST_HOOKS: '1',
        EXPO_PUBLIC_TEGAMI_AI_STAGE: '3',
        EXPO_PUBLIC_TEGAMI_AI_FEATURES: '1',
      },
    });
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`expo export exited ${code}`))));
  });
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ttf': 'font/ttf' };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, ORIGIN).pathname);
  let file = join(DIST, path);
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(WEB_PORT, ok));
const relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
for (let i = 0; i < 100; i++) {
  try {
    if ((await fetch(`http://localhost:${RELAY_PORT}/`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`, TEGAMI_SECRET_STORE: 'plain' };
const cli = (...a) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...a], { env, encoding: 'utf8' });
let watch;

// ---------- helpers (the same ways as test/web.test.mjs) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const text = (p) => p.evaluate(() => document.body.innerText);
const button = (p, name) => p.getByRole('button', { name, exact: true });
async function waitText(p, s) {
  try {
    await p.waitForFunction((s) => document.body.innerText.includes(s), s, { timeout: 20000 });
  } catch {
    throw new Error(`text not shown: ${s} (page: ${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)})`);
  }
}
async function person(name) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
  await context.addInitScript(() => localStorage.setItem('tegami.nameAsked', 'true'));
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('    page error:', e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: false },
  });
  await page.goto(ORIGIN + '/');
  await button(page, 'アカウントを作成').click();
  await button(page, 'パスキーを使わずに始める').click();
  await page.waitForSelector('[aria-label="友だち追加"], [role="tab"]', { timeout: 15000 });
  await page.goto(ORIGIN + '/add');
  await waitText(page, 'マイQRコード');
  await page.getByPlaceholder('自分の名前').fill(name);
  // My link carries my invite code once the relay has answered.
  await page.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
  const link = (await text(page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
  const hex = nip19.decode(link.match(/npub1[0-9a-z]+/)[0]).data;
  return { context, page, link, hex };
}
async function befriend(u, link) {
  await u.page.goto(ORIGIN + '/add');
  await waitText(u.page, 'マイQRコード');
  await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(link);
  await button(u.page, '追加').click();
  await u.page.getByPlaceholder('メッセージ').waitFor();
}
const stored = (p, key) => p.evaluate((k) => JSON.parse(__tegamiStore.getItem(k) || '[]'), key);
const setPerms = (page, update) =>
  page.evaluate((u) => {
    const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{"all":{},"models":{},"ais":{},"friends":{},"peerAis":{}}');
    for (const [layer, v] of Object.entries(u)) {
      if (layer === 'all') Object.assign(s.all, v);
      else for (const [id, sw] of Object.entries(v)) s[layer][id] = { ...s[layer][id], ...sw };
    }
    __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
  }, update);
/** Opens a chat and sends; waits until the relay has it. */
async function say(u, to, s) {
  await u.page.goto(`${ORIGIN}/chat/${to}`);
  await u.page.getByPlaceholder('メッセージ').fill(s);
  await button(u.page, '送る').click();
  await u.page.waitForFunction((t) => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').some((m) => m.text === t && !m.pending), s, { timeout: 15000 });
}
/** Forwards the message with these words from the chat `from` to the friend shown as `target`. */
async function forward(u, from, words, target) {
  await u.page.goto(`${ORIGIN}/chat/${from}`);
  await u.page.getByText(words, { exact: true }).last().waitFor();
  // Opened just after sending, a message can still be drawn as unsent, and that row has no menu.
  await u.page.waitForFunction(() => !document.querySelector('[aria-label="未送信のメッセージ"]'));
  await u.page.getByText(words, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  await button(u.page, target).click();
}
/** What the AI's chat has from the AI after the forwarded copy (my newest message with these words). */
async function aiAnswer(u, ai, words) {
  const after = async () => {
    const list = (await stored(u.page, 'tegami.messages')).filter((m) => m.peer === ai);
    const mine = list.map((m) => m.from === u.hex && m.text === words).lastIndexOf(true);
    return mine < 0 ? { sent: null, replies: [] } : { sent: list[mine], replies: list.slice(mine + 1).filter((m) => m.from === ai) };
  };
  for (let i = 0; i < 200; i++) {
    const r = await after();
    if (r.replies.length) {
      await sleep(1500);
      return after();
    }
    await sleep(100);
  }
  throw new Error(`the AI said nothing about ${words}`);
}
const homeHas = (needle) =>
  readdirSync(home, { recursive: true, withFileTypes: true }).some((e) => e.isFile() && readFileSync(join(e.parentPath, e.name)).includes(needle));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}

try {
  const a = await person('テストA');
  const b = await person('テストB');
  const c = await person('テストC');
  await befriend(b, a.link);
  await befriend(a, b.link);
  await befriend(c, a.link);
  await befriend(a, c.link);

  const aiLink = cli('init', '--name', 'アシスタント', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
  const ai = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;

  await test('(e) an AI added by hand stays silent until 「自分の友だちAI」 is turned on, then answers', async () => {
    await befriend(a, aiLink.replace('https://app.tegami.chat', ORIGIN));
    cli('add', a.link, '--name', 'テストA', '--trust');
    watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
    await new Promise((r) => watch.stdout.once('data', r));
    await say(a, ai, 'つないだだけの時の文');
    await sleep(5000);
    assert(!(await stored(a.page, 'tegami.messages')).some((m) => m.from === ai), 'the AI answered before it was marked as mine');
    await button(a.page, 'メニュー').click();
    await a.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
    await waitText(a.page, 'を自分の友だちAIにしますか？');
    await button(a.page, '自分の友だちAIにする').click();
    for (let i = 0; i < 150 && !existsSync(join(home, 'owner-card.json')); i++) await sleep(100);
    assert(existsSync(join(home, 'owner-card.json')), "the app's card did not reach the AI");
    await say(a, ai, 'オンにした後の文');
    await waitText(a.page, 'echo: テストA: オンにした後の文');
  });

  const theirs = '土曜は駅前に十時でどうかな';
  await test("(a) B's words forwarded to my AI are not read, and the fixed sentence comes back", async () => {
    await say(b, a.hex, theirs);
    await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
    await waitText(a.page, theirs);
    await forward(a, b.hex, theirs, 'アシスタント');
    const r = await aiAnswer(a, ai, theirs);
    assert(r.sent.noai === true, 'the forwarded copy has no mark');
    assert(r.replies.length === 1 && r.replies[0].text === NOTICE, `the AI said: ${JSON.stringify(r.replies.map((m) => m.text))}`);
    assert(!homeHas(theirs), "B's words are in the AI's folder");
  });

  await test('(c) my own words forwarded to my AI are read', async () => {
    const mine = '私が自分で書いた予定の文';
    await say(a, b.hex, mine);
    await forward(a, b.hex, mine, 'アシスタント');
    const r = await aiAnswer(a, ai, mine);
    assert(!r.sent.noai, 'my own words were marked');
    assert(r.replies.length === 1 && r.replies[0].text === `echo: テストA: ${mine}`, `the AI said: ${JSON.stringify(r.replies.map((m) => m.text))}`);
  });

  await test("(d) B's words forwarded to C carry the mark, and nothing about B", async () => {
    await forward(a, b.hex, theirs, 'テストC');
    await c.page.goto(`${ORIGIN}/chat/${a.hex}`);
    await waitText(c.page, theirs);
    const got = (await stored(c.page, 'tegami.messages')).find((m) => m.text === theirs);
    assert(got.from === a.hex && got.noai === true, `what C stored: ${JSON.stringify(got)}`);
    // Everything C's device keeps: localStorage, and every record of the store by its name.
    const all = await c.page.evaluate(async () => {
      const names = await new Promise((ok, fail) => {
        const r = indexedDB.open('tegami-store', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('records');
        r.onerror = () => fail(r.error);
        r.onsuccess = () => {
          const g = r.result.transaction('records').objectStore('records').getAllKeys();
          g.onsuccess = () => {
            r.result.close();
            ok(g.result);
          };
          g.onerror = () => fail(g.error);
        };
      });
      const keys = ['tegami.messages', 'tegami.contacts', ...names.map(String)];
      return JSON.stringify([Object.entries(localStorage), keys.map((k) => [k, __tegamiStore.getItem(k)])]);
    });
    assert(all.includes(theirs), 'the dump of C does not see the message (the check would prove nothing)');
    assert(!all.includes('テストB'), "B's name is on C's device");
    assert(!all.includes(b.hex), "B's key is on C's device");
    assert(!(await text(c.page)).includes('テストB'), "C's screen shows B");
  });

  await test('(b) once B is someone my AI may answer, the same forward is read', async () => {
    await a.page.goto(ORIGIN + '/');
    // A save before the account is open is dropped.
    await a.page.waitForFunction(() => globalThis.__tegamiStore?.open());
    // Reading and drafting: what puts B on the list the AI is sent (peopleAiMayAnswer).
    await setPerms(a.page, { all: { read: true, draft: true }, friends: { [b.hex]: { read: true, draft: true } } });
    await a.page.evaluate(() => __tegamiStore.flush());
    await a.page.goto(ORIGIN + '/');
    const listed = () => existsSync(join(home, 'allowed.json')) && homeHas(b.hex);
    for (let i = 0; i < 150 && !listed(); i++) await sleep(100);
    assert(listed(), "B did not reach the AI's list");
    await forward(a, b.hex, theirs, 'アシスタント');
    const r = await aiAnswer(a, ai, theirs);
    assert(!r.sent.noai, 'the forwarded copy is still marked');
    assert(r.replies.length === 1 && r.replies[0].text === `echo: テストA: ${theirs}`, `the AI said: ${JSON.stringify(r.replies.map((m) => m.text))}`);
  });
} finally {
  watch?.kill();
  await browser.close();
  server.close();
  relay.kill();
  await sleep(500);
  rmSync(home, { recursive: true, force: true });
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
