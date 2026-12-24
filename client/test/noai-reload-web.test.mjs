// 友だちの「AIに読ませない」の知らせを受け取った直後、端末に書き終える前に開き直しても、
// その相手の文がAIに渡らないことを、実際のブラウザで確かめる試験。
//   1. 開き直してすぐ友だちAIに下書きを頼んでも、依頼は送られない
//   2. 開き直してすぐ iPhone のAI（APIキー）に下書きを頼んでも、提供元に送られない
//   3. リレーにつながらない時は、約10秒の後、端末にある物で下書きを頼める
//   4. ふつうの時は待たされない
//   5. 開き直してすぐ自分のAIに転送した相手の文には、AIに読ませない印が付く
//   6. 転送で待つ間は先に宛先のトークが開き、別の画面へ移っても後から戻されず、送信は続く
//   7. 「AIに読ませない」の印が変わった知らせはすぐ端末に書き、変わらない知らせでは急いで書かない
//   8. 友だちに加える前に届いた「AIに読ませない」は、加えた後も効く
//   9. すでに友だちの人を加え直しても（AIをつなぐ画面）、「AIに読ませない」は残る
//  10. 印を持たないタブで友だちの引っ越しを受け入れても、印を持つタブでは残り、開き直しても残る
//  11. 削除して加え直しても「AIに読ませない」は残り、残すのは印だけ
//  12. ほかのタブの削除が同期で届いた端末でも、印は残る
//  13. 転送で待つ間は「転送しています。」が出て、送ると消え、1通だけ届く
//  14. 待つ間に別のアカウントへ切り替えても、同じ友だちAIのトークに転送の知らせは出ない
//  15. 続けて2回転送すると、2回目が送られるまで「転送しています。」が残る
//
// 使い方：node test/noai-reload-web.test.mjs [--skip-build] [--only=1,3]
//   番地は RELAY_PORT（既定 7485）と WEB_PORT（既定 7486）で変える。書き出しに番地が焼き込まれるので、
//   変えた時は書き出し直す。手元のリレー（dev/relay.mjs、保存はメモリの中だけ）を新しく起動する。
//   提供元は偽物が答え、localhost 以外の名前は引けないようにした Chrome を使う。Google Chrome が要る。

import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { makeAuthEvent } from 'nostr-tools/nip42';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7485);
const WEB_PORT = Number(process.env.WEB_PORT || 7486);
const RELAY = `http://localhost:${RELAY_PORT}`;
const ORIGIN = `http://localhost:${WEB_PORT}`;
const ONLY = (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean);
const CHROME =
  process.env.CHROME_PATH ??
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));
const WORDS = 'らいしゅう会える？';
const DRAFT = '水曜なら空いています。';
// リレーの返事を止める長さ。nostr-tools が自分で打ち切る約4.4秒より短くする。
const HELD_MS = Number(process.env.HELD_MS || 3000);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 準備 ----------

function build() {
  return new Promise((ok, fail) => {
    const p = spawn('npx', ['expo', 'export', '--platform', 'web', '--output-dir', 'dist-test', '--clear'], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'inherit'],
      shell: true,
      env: {
        ...process.env,
        EXPO_NO_DOTENV: '1',
        EXPO_PUBLIC_TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`,
        EXPO_PUBLIC_TEGAMI_FILES: RELAY,
        EXPO_PUBLIC_TURNSTILE_SITEKEY: '',
        EXPO_PUBLIC_TEGAMI_TEST_HOOKS: '1',
        EXPO_PUBLIC_TEGAMI_AI_STAGE: '3',
        EXPO_PUBLIC_TEGAMI_AI_FEATURES: '1',
        EXPO_PUBLIC_TEGAMI_FEEDBACK: getPublicKey(new Uint8Array(32).fill(7)),
      },
    });
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`expo export exited ${code}`))));
  });
}

let relay = null;
async function startRelay() {
  relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${RELAY}/`)).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('手元のリレーが起動しなかった');
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf' };
function serve() {
  const server = createServer((req, res) => {
    let file = join(DIST, decodeURIComponent(new URL(req.url, ORIGIN).pathname));
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, fail) => server.once('error', fail).listen(WEB_PORT, () => ok(server)));
}

// ---------- リレー ----------

/** `secret` でログインして、1回だけやり取りする。 */
function session(secret, onReady, onMessage) {
  const url = `ws://localhost:${RELAY_PORT}`;
  const ws = new WebSocket(url);
  let login = null;
  return new Promise((done, fail) => {
    const late = setTimeout(() => (ws.close(), fail(new Error('リレーが返事をしない'))), 10000);
    const finish = (value) => (clearTimeout(late), ws.close(), done(value));
    ws.onerror = () => fail(new Error('リレーにつながらない'));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m[0] === 'AUTH') return ws.send(JSON.stringify(['AUTH', (login = finalizeEvent(makeAuthEvent(url, m[1]), secret))]));
      if (m[0] === 'OK' && m[1] === login?.id) return onReady(ws);
      onMessage(m, finish, fail);
    };
  });
}

/** 友だちが送る（kind 14 は文、10100 はプロフィールの知らせ）。 */
async function sendFrom(friend, to, kind, content, created_at = Math.floor(Date.now() / 1000)) {
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: friend.hex }) });
  const wrap = nip59.wrapEvent({ kind, content, tags: [['p', to]], created_at }, friend.secret, to);
  await session(
    friend.secret,
    (ws) => ws.send(JSON.stringify(['EVENT', wrap])),
    (m, finish, fail) => m[0] === 'OK' && m[1] === wrap.id && (m[2] ? finish() : fail(new Error(`リレーが断った：${m[3]}`))),
  );
}

/** `who` あてにリレーにある物を、開いて返す。 */
async function inboxOf(who) {
  const got = [];
  await session(
    who.secret,
    (ws) => ws.send(JSON.stringify(['REQ', 'q', { kinds: [1059], '#p': [who.hex] }])),
    (m, finish) => {
      if (m[0] === 'EVENT') got.push(m[2]);
      if (m[0] === 'EOSE') finish();
    },
  );
  return got.map((w) => nip59.unwrapEvent(w, who.secret));
}
const asksTo = async (ai) => (await inboxOf(ai)).filter((r) => r.kind === 25060).length;

// ---------- ページの操作 ----------

const contexts = new Set();
// window.__noContacts の間は、友だちの一覧を端末に書けないことにする。
const FAULTS = () => {
  const put = IDBObjectStore.prototype.put;
  const later = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) => later.call(window, fn, window.__slowTimers && !ms ? 5000 : ms, ...rest);
  window.__contactPuts = 0;
  IDBObjectStore.prototype.put = function (value, key) {
    if (this.transaction.db.name === 'tegami-store' && String(key).endsWith('.contacts')) window.__contactPuts++;
    if (window.__noContacts && this.transaction.db.name === 'tegami-store' && String(key).endsWith('.contacts')) throw new DOMException('held', 'UnknownError');
    return put.call(this, value, key);
  };
};

const button = (page, name) => page.getByRole('button', { name, exact: true }).last();
const text = (page) => page.evaluate(() => document.body.innerText);
async function waitText(page, s, ms = 15000) {
  try {
    await page.waitForFunction((s) => document.body.innerText.includes(s), s, { timeout: ms });
  } catch {
    throw new Error(`文字が出ない：${s}（画面：${(await text(page)).replace(/\s+/g, ' ').slice(0, 200)}）`);
  }
}

async function waitOpen(page) {
  const skip = page.getByRole('heading', { name: 'プロフィールを設定' });
  const kept = page.getByRole('button', { name: '保管しました', exact: true });
  for (const end = Date.now() + 20000; Date.now() < end; ) {
    if (await kept.isVisible().catch(() => false)) await kept.click().catch(() => {});
    else if (await skip.isVisible().catch(() => false)) {
      await page.getByPlaceholder('名前', { exact: true }).fill('テストA').catch(() => {});
      await button(page, '次へ').click().catch(() => {});
    } else if (await page.evaluate(() => !!document.querySelector('[aria-label="友だち追加"], [role="tab"]') && !document.body.innerText.includes('アカウントを作成')).catch(() => false)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('アカウントが開かない');
}

/**
 * パスキーを使わないアカウントと、友だち（テストB）、自分のAI（クロード）を用意し、テストBから文が1通届いた
 * トークを開いた所まで。u.gate.until までは、リレーからの返事を止める。
 */
async function start(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
  contexts.add(context);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('tegami.nameAsked', 'true');
    } catch {}
  });
  await context.addInitScript(FAULTS);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('    page error:', e.message));
  page.setDefaultTimeout(20000);
  // PRF の無いパスキー：「パスキーを使わずに始める」が出る。
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: false },
  });

  const gate = { until: 0 };
  await page.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    // Held answers go out in the order they came: a timer each could put CLOSED before AUTH.
    const held = [];
    const release = () => {
      const wait = gate.until - Date.now();
      if (wait === Infinity) held.length = 0;
      else if (wait > 0) setTimeout(release, wait);
      else for (const m of held.splice(0)) ws.send(m);
    };
    server.onMessage((m) => {
      if (gate.until === Infinity) return;
      if (!held.length && gate.until <= Date.now()) return ws.send(m);
      if (held.push(m) === 1) release();
    });
  });
  const asked = [];
  await page.route('https://api.anthropic.com/**', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    asked.push({ at: Date.now(), body: req.postData() || '' });
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ content: [{ type: 'text', text: DRAFT }] }) });
  });

  await page.goto(ORIGIN + '/');
  await button(page, 'アカウントを作成').click();
  await button(page, 'パスキーを使わずに始める').click();
  await waitOpen(page);

  const person = () => {
    const secret = generateSecretKey();
    return { secret, hex: getPublicKey(secret) };
  };
  const friend = person();
  const ai = person();
  const add = async (who, name, more = '') => {
    await page.goto(ORIGIN + '/add');
    await waitText(page, 'マイQRコード');
    await page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(`https://app.tegami.chat/i#${nip19.npubEncode(who.hex)}&n=${encodeURIComponent(name)}${more}`);
    await button(page, '追加').click();
    await page.getByPlaceholder('メッセージ').waitFor();
  };
  await page.goto(ORIGIN + '/add');
  await waitText(page, 'マイQRコード');
  const me = nip19.decode((await text(page)).match(/npub1[0-9a-z]+/)[0]).data;
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: ai.hex }) });

  await add(ai, 'クロード', `&m=${encodeURIComponent('Anthropic Claude')}`);
  await button(page, 'メニュー').click();
  await page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
  await button(page, '自分の友だちAIにする').click();
  await page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), ai.hex);
  await add(friend, 'テストB');
  await page.evaluate((hex) => {
    const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{"all":{},"models":{},"ais":{},"friends":{},"peerAis":{}}');
    Object.assign(s.all, { read: true, draft: true });
    s.friends[hex] = { ...s.friends[hex], read: true, draft: true };
    __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
    return __tegamiStore.flush();
  }, friend.hex);
  await sendFrom(friend, me, 14, WORDS);
  await waitText(page, WORDS);
  await page.waitForTimeout(1000);
  return { page, gate, asked, me, friend, ai };
}

/** APIキー（偽物）を保存して、テストBのトークに戻る。 */
async function saveKey(u) {
  await u.page.goto(ORIGIN + '/ai/phone');
  await u.page.getByLabel('APIキー', { exact: true }).fill('sk-ant-test-0000000000000000wxyz');
  await button(u.page, 'APIキーを保存').click();
  await waitText(u.page, '最後の4文字：wxyz');
  await u.page.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await u.page.getByPlaceholder('メッセージ').waitFor();
}

const onDisk = (u) => u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h), u.friend.hex);

/** 開き直す。`hold` の間は、リレーが答えない。 */
async function reopen(u, hold = 0) {
  u.gate.until = hold ? Date.now() + hold : 0;
  await u.page.reload();
  await u.page.getByText(WORDS).last().waitFor();
}

/** テストBの「AIに読ませない」の知らせが届き、端末に書けないまま、開き直す。 */
async function loseTheMark(u, hold) {
  await u.page.evaluate(() => (window.__noContacts = true));
  await sendFrom(u.friend, u.me, 10100, JSON.stringify({ name: 'テストB', avatar: null, noai: true }));
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), u.friend.hex);
  await u.page.waitForTimeout(500);
  await reopen(u, hold);
  assert(!(await onDisk(u))?.noai, '端末に印が書けてしまい、試験の形になっていない');
}

/** 「その他」から下書きを頼み、最初の確認が出れば進める。 */
async function ask(u, label, confirm) {
  await button(u.page, 'その他').click();
  await button(u.page, label).click();
  const yes = u.page.getByRole('button', { name: confirm, exact: true });
  if (await yes.waitFor({ timeout: 1000 }).then(() => true, () => false)) await yes.click();
  return Date.now();
}
const askFriendAi = (u) => ask(u, 'クロードに下書きを頼む', '読ませる');
const askPhoneAi = (u) => ask(u, 'AIで返事の下書きを作る', '許可して送る');

// ----- 試験 -----

async function friendAiRefused(browser) {
  const u = await start(browser);
  await loseTheMark(u, HELD_MS);
  await askFriendAi(u);
  await waitText(u.page, '下書きを頼めません').catch(() => {});
  await u.page.waitForTimeout(3000);
  const sent = await asksTo(u.ai);
  assert(sent === 0, `友だちAIへ依頼が ${sent} 通送られた`);
  await waitText(u.page, '下書きを頼めません', 1000);
}

async function phoneAiRefused(browser) {
  const u = await start(browser);
  await saveKey(u);
  await loseTheMark(u, HELD_MS);
  await askPhoneAi(u);
  await waitText(u.page, '下書きを頼めません').catch(() => {});
  await u.page.waitForTimeout(3000);
  assert(!u.asked.some((a) => a.body.includes(WORDS)), '相手の文が提供元へ送られた');
  assert(u.asked.length === 0, `提供元へ ${u.asked.length} 回送られた`);
  await waitText(u.page, '下書きを頼めません', 1000);
}

async function relaySilent(browser) {
  const u = await start(browser);
  await saveKey(u);
  relay.kill();
  try {
    await askWithoutRelay(u);
  } finally {
    await startRelay();
  }
}

async function askWithoutRelay(u) {
  await reopen(u);
  const pressed = await askPhoneAi(u);
  for (let i = 0; i < 200 && !u.asked.length; i++) await sleep(100);
  assert(u.asked.length === 1, 'リレーにつながらないと、下書きを頼めない');
  const waited = u.asked[0].at - pressed;
  assert(waited > 7000 && waited < 14000, `待った時間が ${waited}ms`);
  await u.page.waitForFunction((d) => document.querySelector('textarea[placeholder="メッセージ"]')?.value === d, DRAFT);
}

async function noWait(browser) {
  const u = await start(browser);
  await saveKey(u);
  await reopen(u);
  await u.page.waitForTimeout(1500);
  let pressed = await askPhoneAi(u);
  for (let i = 0; i < 100 && !u.asked.length; i++) await sleep(100);
  assert(u.asked.length === 1 && u.asked[0].at - pressed < 2000, `iPhone のAIが待たされた（${u.asked[0]?.at - pressed}ms）`);
  await u.page.waitForFunction((d) => document.querySelector('textarea[placeholder="メッセージ"]')?.value === d, DRAFT);
  await u.page.getByPlaceholder('メッセージ').fill('');
  pressed = await askFriendAi(u);
  while ((await asksTo(u.ai)) === 0 && Date.now() - pressed < 5000) await sleep(200);
  assert((await asksTo(u.ai)) === 1, '友だちAIへの依頼がすぐに送られない');
}

async function forwardMarked(browser) {
  const u = await start(browser);
  await loseTheMark(u, HELD_MS);
  await u.page.getByText(WORDS, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  await button(u.page, 'クロード').click();
  let copy;
  for (let i = 0; i < 100 && !copy; i++) {
    await sleep(200);
    copy = (await inboxOf(u.ai)).find((r) => r.kind === 14 && r.content === WORDS);
  }
  assert(copy, '転送が届かない');
  assert(copy.tags.some((t) => t[0] === 'noai'), '自分のAIへの転送に、AIに読ませない印が無い');
}

async function forwardStays(browser) {
  const u = await start(browser);
  await reopen(u, HELD_MS);
  await u.page.getByText(WORDS, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  await button(u.page, 'クロード').click();
  await u.page.waitForTimeout(500);
  const opened = u.page.url().includes(u.ai.hex);
  await u.page.evaluate(() => document.querySelector('[aria-label="戻る"]')?.click());
  await u.page.waitForTimeout(500);
  const left = u.page.url();
  await u.page.waitForTimeout(HELD_MS + 2000);
  assert(u.page.url() === left, '別の画面へ移った後に、画面が差し替わった');
  assert(opened, '待つ間に、宛先のトークが開いていない');
  const got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  assert(got.length === 1, `転送が ${got.length} 通`);
}

async function markWritten(browser) {
  const u = await start(browser);
  // 画面が隠れた時のように、待ち時間 0 のタイマーが遅れる。
  await u.page.evaluate(() => (window.__slowTimers = true));
  const puts = () => u.page.evaluate(() => window.__contactPuts);
  const card = (name) => sendFrom(u.friend, u.me, 10100, JSON.stringify({ name, avatar: null, noai: true }));
  const kept = (key, value) =>
    u.page.waitForFunction(([h, k, v]) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c[k] === v), [u.friend.hex, key, value]);
  let before = await puts();
  await card('テストB');
  await kept('noai', true);
  await u.page.waitForTimeout(1000);
  assert((await puts()) > before, '印が変わったのに、すぐ書かれない');
  await u.page.waitForTimeout(6000);
  before = await puts();
  await card('テストB改');
  await kept('profileName', 'テストB改');
  await u.page.waitForTimeout(1000);
  assert((await puts()) === before, '印が変わらない知らせで、すぐ書かれた');
}

const contactOnDisk = (u, who) => u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h), who.hex);

// 友だちに加えた後は開き直さない（開き直すと、知らせをリレーから読み直すことがある）。
async function strangerMark(browser) {
  const u = await start(browser);
  await saveKey(u);
  const secret = generateSecretKey();
  const c = { secret, hex: getPublicKey(secret) };
  const words = 'これは読ませない文';
  await sendFrom(c, u.me, 14, words);
  // 名前も写真も無い知らせでも、印は覚えておく。
  await sendFrom(c, u.me, 10100, JSON.stringify({ name: '', avatar: null, noai: true }));
  await u.page.waitForTimeout(2000);
  await u.page.evaluate(() => document.querySelector('[aria-label="戻る"]')?.click());
  await u.page.getByText('知らない人から').last().click();
  await u.page.getByText(words).last().click();
  await button(u.page, '友だちに追加').click();
  await u.page.waitForTimeout(1000);
  await askPhoneAi(u);
  await waitText(u.page, '下書きを頼めません', 6000).catch(() => {});
  await u.page.waitForTimeout(2000);
  assert(!u.asked.some((a) => a.body.includes(words)), '相手の文が提供元へ送られた');
  assert((await contactOnDisk(u, c))?.noai === true, '友だちに印が無い');
  await waitText(u.page, '下書きを頼めません', 1000);
}

// 友だちを加え直せるのは、AIをつなぐ画面だけ。加え直すと AI の扱いになり、下書きは頼めないので、印が残ることを見る。
async function addedAgainMark(browser) {
  const u = await start(browser);
  await u.page.goto(`${ORIGIN}/i#${nip19.npubEncode(u.friend.hex)}&n=${encodeURIComponent('テストB')}&p=abcdefghabcdefgh`);
  await u.page.getByTestId('connect-add').waitFor();
  await u.page.waitForTimeout(1000);
  await sendFrom(u.friend, u.me, 10100, JSON.stringify({ name: 'テストB', avatar: null, noai: true }));
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), u.friend.hex);
  await u.page.getByTestId('connect-add').click();
  await u.page.getByPlaceholder('メッセージ').waitFor();
  await u.page.waitForTimeout(1000);
  assert((await contactOnDisk(u, u.friend))?.noai === true, '加え直すと印が消えた');
}

/** 引っ越しの知らせ（src/lib/move.ts の signMove と同じ形）。 */
function moveNotice(oldSecret, newSecret, at) {
  const tags = [['old', getPublicKey(oldSecret)], ['new', getPublicKey(newSecret)]];
  const half = (sk) => finalizeEvent({ kind: 10107, created_at: at, tags, content: 'tegami-move' }, sk);
  return JSON.stringify({ v: 1, o: half(oldSecret), n: half(newSecret) });
}

async function markAfterMove(browser) {
  const u = await start(browser);
  const other = await u.page.context().newPage();
  other.on('pageerror', (e) => console.log('    page error:', e.message));
  other.setDefaultTimeout(20000);
  await other.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await other.getByText(WORDS).last().waitFor();
  await other.waitForTimeout(2000);
  // The first tab never gets the card: what the relay answers meanwhile is dropped.
  u.gate.until = Infinity;
  await sendFrom(u.friend, u.me, 10100, JSON.stringify({ name: 'テストB', avatar: null, noai: true }));
  await other.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), u.friend.hex);
  u.gate.until = 0;
  assert((await onDisk(u))?.noai !== true, '最初のタブにも印が届いた');
  const next = generateSecretKey();
  const nextHex = getPublicKey(next);
  await sendFrom(u.friend, u.me, 10107, moveNotice(u.friend.secret, next, Math.floor(Date.now() / 1000)));
  await button(u.page, '切り替える').click();
  const row = (h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h);
  await other.waitForFunction(row, nextHex);
  await other.waitForTimeout(1500);
  assert((await other.evaluate(row, nextHex)).noai === true, 'ほかのタブで印が消えた');
  await other.goto(`${ORIGIN}/chat/${nextHex}`);
  await other.getByText(WORDS).last().waitFor();
  await other.waitForTimeout(1000);
  assert((await other.evaluate(row, nextHex))?.noai === true, '開き直すと印が消えた');
}

const cardOnDisk = (page, h) => page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.strangerCards') || '{}')[h], h);

/** いま開いているページで、テストBを友だちから削除する（開き直さない）。 */
async function removeFriend(u, page) {
  await page.evaluate(() => document.querySelector('[aria-label="戻る"]')?.click());
  await page.waitForTimeout(500);
  const tab = page.getByRole('tab', { name: /友だち/ }).last();
  if (await tab.count()) await tab.click();
  else await page.getByText('友だち', { exact: true }).last().click();
  await page.getByText('テストB', { exact: true }).last().click({ button: 'right' });
  await button(page, '削除').click();
  await waitText(page, '友だちから削除しますか');
  await button(page, '削除').click();
  await page.waitForFunction((h) => !JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h), u.friend.hex);
}

/** 残ったトークから、知らない人になったテストBを友だちに加える。 */
async function addBack(u, page, before = async () => {}) {
  await page.getByText('トーク', { exact: true }).first().click();
  await page.waitForTimeout(500);
  if (await page.getByText('知らない人から').count()) await page.getByText('知らない人から').last().click();
  await page.getByText(WORDS).last().click();
  await before();
  await button(page, '友だちに追加').click();
  await page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h), u.friend.hex);
}

/** 印と、その印が来たプロフィールの時刻だけが残っている（名前も写真も無い）。 */
const onlyMark = (card, at) => !!card && Object.keys(card).sort().join() === 'at,noai' && card.noai === true && card.at === at;

async function removedAndAdded(browser) {
  const u = await start(browser);
  await saveKey(u);
  const at = Math.floor(Date.now() / 1000);
  await sendFrom(u.friend, u.me, 10100, JSON.stringify({ name: 'テストB', avatar: null, noai: true }), at);
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), u.friend.hex);
  await u.page.waitForTimeout(1000);
  await removeFriend(u, u.page);
  const kept = await cardOnDisk(u.page, u.friend.hex);
  assert(onlyMark(kept, at), `削除の後に残ったカード：${JSON.stringify(kept)}`);
  await addBack(u, u.page, async () => {
    // Blocking and unblocking keeps the mark too.
    // The button to block is on the warning a stranger's link brings.
    await sendFrom(u.friend, u.me, 14, 'https://example.com を見て');
    await button(u.page, 'ブロック').click();
    await waitText(u.page, 'をブロックしますか');
    await button(u.page, 'ブロック').click();
    await button(u.page, 'ブロック解除').click();
    await waitText(u.page, 'ブロックを解除しますか');
    await button(u.page, 'ブロック解除').click();
    const still = await cardOnDisk(u.page, u.friend.hex);
    assert(onlyMark(still, at), `ブロックの後に残ったカード：${JSON.stringify(still)}`);
  });
  await u.page.waitForTimeout(1000);
  assert((await contactOnDisk(u, u.friend))?.noai === true, '加え直すと印が消えた');
  await askPhoneAi(u);
  await waitText(u.page, '下書きを頼めません', 6000).catch(() => {});
  await u.page.waitForTimeout(2000);
  assert(!u.asked.some((a) => a.body.includes(WORDS)), '相手の文が提供元へ送られた');
}

async function removedElsewhere(browser) {
  const u = await start(browser);
  const other = await u.page.context().newPage();
  other.on('pageerror', (e) => console.log('    page error:', e.message));
  other.setDefaultTimeout(20000);
  await other.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await other.getByText(WORDS).last().waitFor();
  await other.waitForTimeout(2000);
  // The first tab never gets the card, and removes the friend without knowing the mark.
  u.gate.until = Infinity;
  await sendFrom(u.friend, u.me, 10100, JSON.stringify({ name: 'テストB', avatar: null, noai: true }));
  await other.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), u.friend.hex);
  await other.waitForTimeout(1500);
  await removeFriend(u, u.page);
  await other.waitForFunction((h) => !JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h), u.friend.hex);
  await other.waitForTimeout(3000);
  await other.evaluate(() => document.querySelector('[aria-label="戻る"]')?.click());
  await other.waitForTimeout(500);
  await addBack(u, other);
  await other.waitForTimeout(1000);
  const row = await other.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h), u.friend.hex);
  assert(row?.noai === true, 'ほかのタブで削除した後、加え直すと印が消えた');
}

async function forwardSaysWaiting(browser) {
  const u = await start(browser);
  await reopen(u, HELD_MS);
  await u.page.getByText(WORDS, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  await button(u.page, 'クロード').click();
  await waitText(u.page, '転送しています。', HELD_MS - 500);
  await u.page.waitForFunction(() => !document.body.innerText.includes('転送しています。'), null, { timeout: HELD_MS + 8000 });
  await u.page.waitForTimeout(1500);
  const got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  assert(got.length === 1, `転送が ${got.length} 通`);
}

const NOTE = '転送しています。';
const LOST = '転送できませんでした';

/** テストBの文を、クロードへ転送する。 */
async function forwardToAi(u) {
  await u.page.getByText(WORDS, { exact: true }).last().waitFor();
  await u.page.waitForTimeout(700);
  await u.page.getByText(WORDS, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  await button(u.page, 'クロード').click();
}

async function noteStaysInItsAccount(browser) {
  const u = await start(browser);
  const p = u.page;
  const name = async (n) => {
    await p.goto(ORIGIN + '/add');
    await waitText(p, 'マイQRコード');
    await p.getByPlaceholder('自分の名前').fill(n);
    await p.waitForTimeout(1200);
  };
  await name('一つめ');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await p.getByRole('tab', { name: /^設定/ }).click();
  await button(p, 'アカウント').click();
  await button(p, 'アカウントを追加').click();
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
  await name('二つめ');
  await p.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(`https://app.tegami.chat/i#${nip19.npubEncode(u.ai.hex)}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`);
  await button(p, '追加').click();
  await p.getByPlaceholder('メッセージ').waitFor();
  const swap = async (n) => {
    if (await p.getByPlaceholder('メッセージ').isVisible().catch(() => false)) await p.getByRole('button', { name: '戻る', exact: true }).last().click();
    await button(p, 'アカウントを切り替える').click();
    await p.getByRole('button', { name: n, exact: true }).first().click();
    await p.waitForFunction((n) => {
      const i = JSON.parse(localStorage.getItem('tegami.accounts'));
      return i.list.find((a) => a.id === i.current)?.name === n;
    }, n);
    await waitOpen(p);
  };
  await swap('一つめ');
  u.gate.until = Infinity;
  await p.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await forwardToAi(u);
  await waitText(p, NOTE, 5000);
  await swap('二つめ');
  await p.getByText('友だち', { exact: true }).filter({ visible: true }).first().click();
  await p.waitForTimeout(300);
  await p.getByText(/クロード/).filter({ visible: true }).last().click();
  await p.waitForTimeout(500);
  if (!(await p.getByPlaceholder('メッセージ').isVisible())) await p.getByText('トーク', { exact: true }).filter({ visible: true }).last().click();
  await p.getByPlaceholder('メッセージ').waitFor();
  // Past the end of the wait, where the first account's note changes.
  for (const end = Date.now() + 12000; Date.now() < end; await p.waitForTimeout(100)) {
    const t = await p.evaluate(() => document.body.innerText);
    assert(!t.includes(NOTE) && !t.includes(LOST), '別のアカウントの画面に、転送の知らせが出た');
  }
}

async function twoForwardsKeepTheNote(browser) {
  const u = await start(browser);
  u.gate.until = Infinity;
  await u.page.reload();
  await forwardToAi(u);
  await u.page.waitForTimeout(4000);
  await u.page.evaluate(() => document.querySelector('[aria-label="戻る"]')?.click());
  await u.page.waitForTimeout(500);
  await u.page.getByText('テストB', { exact: true }).last().click();
  await forwardToAi(u);
  const sent = (n) =>
    u.page.waitForFunction(([h, n]) => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').filter((m) => m.peer === h).length >= n, [u.ai.hex, n], { timeout: 20000 });
  await sent(1);
  await u.page.waitForTimeout(500);
  const count = await u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').filter((m) => m.peer === h).length, u.ai.hex);
  assert(count === 1, `1回目の後の文が ${count} 通`);
  assert((await u.page.evaluate(() => document.body.innerText)).includes(NOTE), '1回目が送られると、2回目の知らせも消えた');
  await sent(2);
  await u.page.waitForFunction((s) => !document.body.innerText.includes(s), NOTE, { timeout: 5000 });
  // Both were kept waiting to go out: they go once the relay answers again.
  await u.page.evaluate(() => __tegamiStore.flush());
  u.gate.until = 0;
  await u.page.reload();
  let got = [];
  for (const end = Date.now() + 15000; Date.now() < end && got.length < 2; await u.page.waitForTimeout(300))
    got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  await u.page.waitForTimeout(1500);
  got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  assert(got.length === 2, `転送が ${got.length} 通`);
}

const results = [];
async function test(id, name, fn) {
  if (ONLY.length && !ONLY.includes(id)) return;
  const started = Date.now();
  try {
    await fn();
    results.push(true);
    console.log(`  ok    ${id} ${name}（${Math.round((Date.now() - started) / 1000)}秒）`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL  ${id} ${name}（${Math.round((Date.now() - started) / 1000)}秒）\n        ${e.message.split('\n').slice(0, 8).join('\n        ')}`);
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    contexts.clear();
  }
}

if (!process.argv.includes('--skip-build')) await build();
let server;
let browser;
try {
  await startRelay();
  server = await serve();
  browser = await chromium.launch({ executablePath: CHROME, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
  await test('1', '開き直してすぐ友だちAIに頼んでも、依頼は送られない', () => friendAiRefused(browser));
  await test('2', '開き直してすぐ iPhone のAIに頼んでも、提供元に送られない', () => phoneAiRefused(browser));
  await test('3', 'リレーにつながらない時は、約10秒の後に端末の物で頼める', () => relaySilent(browser));
  await test('4', 'ふつうの時は待たされない', () => noWait(browser));
  await test('5', '自分のAIへの転送に、AIに読ませない印が付く', () => forwardMarked(browser));
  await test('6', '転送を待つ間に別の画面へ移っても、戻されずに送られる', () => forwardStays(browser));
  await test('7', '印が変わった時だけ、すぐ端末に書く', () => markWritten(browser));
  await test('8', '友だちに加える前の「AIに読ませない」は、加えた後も効く', () => strangerMark(browser));
  await test('9', '加え直しても「AIに読ませない」は残る', () => addedAgainMark(browser));
  await test('10', '友だちの引っ越しの後も「AIに読ませない」は残る', () => markAfterMove(browser));
  await test('11', '削除して加え直しても「AIに読ませない」は残る', () => removedAndAdded(browser));
  await test('12', 'ほかのタブで削除した後も「AIに読ませない」は残る', () => removedElsewhere(browser));
  await test('13', '転送で待つ間は、そのことが画面に出る', () => forwardSaysWaiting(browser));
  await test('14', '転送の知らせは、別のアカウントに出ない', () => noteStaysInItsAccount(browser));
  await test('15', '続けて2回の転送で、知らせは2回目まで残る', () => twoForwardsKeepTheNote(browser));
} finally {
  await browser?.close();
  server?.close();
  relay?.kill();
}
console.log(`${results.filter(Boolean).length} passed, ${results.filter((r) => !r).length} failed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);
