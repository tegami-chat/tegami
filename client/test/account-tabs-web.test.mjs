// ブラウザのタブを2つ開いた時の一覧の伝わり方と、端末の記録が読めない時の画面を、実際のブラウザで確かめる試験。
//   1. 片方のタブでログアウトしたアカウントは、もう片方のタブでも閉じ、記録が端末に戻らない
//   2. 開いていないアカウントのログアウトは、もう片方のタブの一覧だけを変える
//   3. アカウントを追加している途中のタブは、もう片方の一覧の変化で壊れない
//   4. 端末の記録が読めない時は、何も書かず、もう一度試せる
//   5. 端末の鍵が読めない時は、新しく始める画面へ進まない
//   6. 失敗の画面から、この端末のほかのアカウントを開ける
//   7. 記録や鍵が読めない時は、パスキーの失敗とは違う言葉を出し、パスキーを作らない
//   SHOTS に置き場を指定すると、失敗の画面と失敗の言葉の写真を幅390と1280で残す。
//
// 使い方：node test/account-tabs-web.test.mjs [--skip-build] [--only=1,3b]
//   番地は RELAY_PORT（既定 7497）と WEB_PORT（既定 7498）で変える。書き出しに番地が焼き込まれるので、
//   変えた時は書き出し直す。手元のリレー（dev/relay.mjs、保存はメモリの中だけ）を毎回新しく起動する。
//   localhost 以外の名前は引けないようにした Chrome を使う。Google Chrome が要る（CHROME_PATH で変えられる）。

import { spawn } from 'node:child_process';
import { register } from 'node:module';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { extname, join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { makeAuthEvent } from 'nostr-tools/nip42';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7497);
const WEB_PORT = Number(process.env.WEB_PORT || 7498);
const RELAY = `http://localhost:${RELAY_PORT}`;
const ORIGIN = `http://localhost:${WEB_PORT}`;
const UNREADABLE = 'この端末に保存した内容を読み込めませんでした。もう一度お試しください。';
const ONLY = (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean);
const CHROME =
  process.env.CHROME_PATH ??
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));
const AUTH = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };

// ---------- 準備 ----------

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (hex) => (hex ? hex.slice(0, 8) : String(hex));

function portFree(port) {
  const tryOn = (host) =>
    new Promise((ok) => {
      const s = createNetServer();
      s.once('error', (e) => ok(e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL'));
      s.listen({ port, host, exclusive: true }, () => s.close(() => ok(true)));
    });
  return Promise.all(['0.0.0.0', '127.0.0.1', '::', '::1'].map(tryOn)).then((r) => r.every(Boolean));
}

function build() {
  return new Promise((ok, fail) => {
    const p = spawn('npx', ['expo', 'export', '--platform', 'web', '--output-dir', 'dist-test', '--clear'], {
      cwd: ROOT,
      stdio: 'inherit',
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
  return new Promise((ok) => server.listen(WEB_PORT, () => ok(server)));
}

// ---------- ページの操作 ----------

const contexts = new Set();
// 端末の暗号化した記録の読み取りを失敗させる口。sessionStorage に印がある間のページだけで働き、
// window.__readable を立てると元に戻る。
const FAULTS = () => {
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (key) {
    if (sessionStorage.getItem('breakKey') && !window.__readable && this.transaction.db.name === 'tegami') {
      window.__failedKeyReads = (window.__failedKeyReads || 0) + 1;
      throw new DOMException('broken', 'UnknownError');
    }
    // '1' は全部の記録、ほかの値はその名前で始まる記録だけ。
    const broken = sessionStorage.getItem('breakRead');
    if (broken && !window.__readable && this.transaction.db.name === 'tegami-store' && (broken === '1' || String(key).startsWith(broken))) {
      window.__failedReads = (window.__failedReads || 0) + 1;
      throw new DOMException('broken', 'UnknownError');
    }
    return get.call(this, key);
  };
  // パスキーを作る所でキャンセルする。
  const create = navigator.credentials.create.bind(navigator.credentials);
  navigator.credentials.create = (o) => {
    window.__creates = (window.__creates || 0) + 1;
    return window.__cancelCreate ? Promise.reject(new DOMException('cancelled', 'NotAllowedError')) : create(o);
  };
  // window.__full の名前だけ、保存の空きが無いことにする。
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    if (this === localStorage && window.__full === k) {
      window.__refused = (window.__refused || 0) + 1;
      throw new DOMException('full', 'QuotaExceededError');
    }
    // 鍵を保存する時点で、復旧の設定があるか。開いた後は別の端末との同期でも作られるので、ここで見る。
    if (this === localStorage && (k === 'tegami.vault' || k === 'tegami.device')) window.__recoveryAtKey = this.getItem('tegami.recovery') !== null;
    return setItem.call(this, k, v);
  };
  // 端末の鍵で秘密鍵（32バイト）を包んだ回数。window.__slowVault の間は、そこを遅くする。
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  crypto.subtle.encrypt = async (alg, key, data) => {
    if (data?.byteLength === 32) {
      window.__sealedKeys = (window.__sealedKeys || 0) + 1;
      if (window.__slowVault) await new Promise((r) => setTimeout(r, window.__slowVault));
    }
    return encrypt(alg, key, data);
  };
};

async function newUser(browser, { prf = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
  contexts.add(context);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('tegami.nameAsked', 'true');
    } catch {}
  });
  await context.addInitScript(FAULTS);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { ...AUTH, hasPrf: prf } });
  page.on('pageerror', (e) => console.log('    page error:', e.message));
  page.setDefaultTimeout(20000);
  await page.goto(ORIGIN + '/');
  return { context, page, cdp, authenticatorId };
}

const button = (page, name) => page.getByRole('button', { name, exact: true }).last();
const text = (page) => page.evaluate(() => document.body.innerText);
const screen = async (page) => (await text(page)).replace(/\s+/g, ' ').slice(0, 200);

async function waitText(page, s, ms = 15000) {
  try {
    await page.waitForFunction((s) => document.body.innerText.includes(s), s, { timeout: ms });
  } catch {
    throw new Error(`文字が出ない：${s}（画面：${await screen(page)}）`);
  }
}

async function waitOpen(page) {
  const skip = page.getByRole('heading', { name: 'プロフィールを設定' });
  const kept = page.getByRole('button', { name: '保管しました', exact: true });
  for (const end = Date.now() + 20000; Date.now() < end; ) {
    if (await kept.isVisible().catch(() => false)) await kept.click().catch(() => {});
    else if (await skip.isVisible().catch(() => false)) {
      await page.getByPlaceholder('名前', { exact: true }).fill('なまえ').catch(() => {});
      await button(page, '次へ').click().catch(() => {});
    } else if (
      await page
        .evaluate(() => {
          const t = document.body.innerText;
          return !!document.querySelector('[aria-label="友だち追加"], [role="tab"]') && !t.includes('アカウントを作成') && !t.includes('ロックを解除');
        })
        .catch(() => false)
    )
      return;
    await page.waitForTimeout(100);
  }
  throw new Error(`アカウントが開かない（画面：${await screen(page)}）`);
}

/** 読み直した後、ロックの画面が出れば解除して待つ。 */
async function unlockIfAsked(page) {
  await page.waitForFunction(() => /ロックを解除|友だち|トーク/.test(document.body.innerText), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  const lock = page.getByRole('button', { name: 'ロックを解除', exact: true });
  if (await lock.isVisible().catch(() => false)) await lock.click();
  await waitOpen(page);
}

/** いま開いているアカウントの番号、公開鍵と、この端末のアカウントの一覧。 */
const index = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('tegami.accounts')));
const prefixOf = (id, first) => (id === first ? 'tegami.' : `tegami@${id}.`);

/** パスキーを使わないアカウントを、いまの最初の画面から作る。 */
async function createPlain(page) {
  await button(page, 'アカウントを作成').click();
  await button(page, 'パスキーを使わずに始める').click();
  await waitOpen(page);
}

/** 名前を付けて、自分の公開鍵を読む。 */
async function nameSelf(page, name) {
  await page.goto(ORIGIN + '/add');
  await unlockIfAsked(page).catch(() => {});
  await waitText(page, 'マイQRコード');
  if (name) await page.getByPlaceholder('自分の名前').fill(name);
  const link = (await text(page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
  return nip19.decode(link.match(/npub1[0-9a-z]+/)[0]).data;
}

/** 鍵だけの友だちを招待のリンクで足し、その人とのトークを開いた状態にする。 */
async function befriend(page, name) {
  const secret = generateSecretKey();
  const hex = getPublicKey(secret);
  await page.goto(ORIGIN + '/add');
  // パスキーのアカウントは、開き直すとロックの画面になる。
  await page.waitForFunction(() => /ロックを解除|マイQRコード/.test(document.body.innerText));
  const lock = page.getByRole('button', { name: 'ロックを解除', exact: true });
  if (await lock.isVisible().catch(() => false)) await lock.click();
  await waitText(page, 'マイQRコード');
  await page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(`https://app.tegami.chat/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent(name)}`);
  await button(page, '追加').click();
  await page.getByPlaceholder('メッセージ').waitFor();
  return { secret, hex, name };
}

async function say(page, words) {
  await page.getByPlaceholder('メッセージ').fill(words);
  await button(page, '送る').click();
  await waitText(page, words);
}

/** 画面の操作だけで「アカウントを追加」を押す（ページは読み直さない）。アカウントが1つの間は、切り替えのボタンが出ないので設定から。 */
async function startAdding(page) {
  await page.getByRole('tab', { name: /^設定/ }).click();
  await button(page, 'アカウント').click();
  await button(page, 'アカウントを追加').click();
}

/** 画面の操作だけで別のアカウントに切り替える（ページは読み直さない）。トークの画面からでも一覧からでもよい。 */
async function switchTo(page, name) {
  const back = page.getByRole('button', { name: '戻る', exact: true });
  if (await page.getByPlaceholder('メッセージ').isVisible().catch(() => false)) await back.last().click();
  await button(page, 'アカウントを切り替える').click();
  await page.getByRole('button', { name, exact: true }).first().click();
  await page.waitForFunction((n) => {
    const i = JSON.parse(localStorage.getItem('tegami.accounts'));
    return i.list.find((a) => a.id === i.current)?.name === n;
  }, name);
  await waitOpen(page);
}
async function openChatFromList(page, name) {
  await page.getByText(name, { exact: true }).last().click();
  await page.getByPlaceholder('メッセージ').waitFor();
}

/** SHOTS がある時、いまの画面を2つの幅で撮る。 */
async function shot(page, name) {
  const dir = process.env.SHOTS;
  if (!dir) return;
  const before = page.viewportSize();
  for (const [width, height] of [[390, 760], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(dir, `${name}-${width}.png`) });
  }
  await page.setViewportSize(before);
  await page.waitForTimeout(500);
}

// ---------- 場合 ----------

/** 友だちの鍵で1通を作り、手元のリレーに置く。 */
async function sendAsFriend(friend, to, words, kind = 14) {
  const wrap = nip59.wrapEvent({ kind, content: words, tags: [['p', to]] }, friend.secret, to);
  // 手元のリレーだけの窓口で、友だちの鍵を登録する。
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: friend.hex }) });
  const url = `ws://localhost:${RELAY_PORT}`;
  const ws = new WebSocket(url);
  let login = null;
  try {
    await new Promise((done, fail) => {
      const late = setTimeout(() => fail(new Error('リレーが返事をしない')), 10000);
      ws.onerror = () => fail(new Error('リレーにつながらない'));
      ws.onmessage = (e) => {
        const [type, id, ok, why] = JSON.parse(String(e.data));
        // 置く前に、友だちの鍵でログインする。
        if (type === 'AUTH') return ws.send(JSON.stringify(['AUTH', (login = finalizeEvent(makeAuthEvent(url, id), friend.secret))]));
        if (type === 'OK' && id === login?.id) return ws.send(JSON.stringify(['EVENT', wrap]));
        if (type !== 'OK' || id !== wrap.id) return;
        clearTimeout(late);
        ok ? done() : fail(new Error(`リレーが断った：${why}`));
      };
    });
  } finally {
    ws.close();
  }
}

/** 片方のタブだけが受け取った文は、そのタブの送信をもう片方が取り込んでも消えない。 */
async function onlyOneTabHasIt(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  const me = await nameSelf(p, 'テストA');
  const friend = await befriend(p, 'ともだちC');
  await say(p, '前の手紙');
  const other = await secondTab(u);
  await openChatFromList(other, friend.name);
  // 1つ目のタブだけ、リレーにつながらなくする。
  await p.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => ws.close());
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await openChatFromList(p, friend.name);
  await sendAsFriend(friend, me, 'タブ2だけの手紙');
  await waitText(other, 'タブ2だけの手紙');
  await other.waitForTimeout(1000);
  await say(other, 'タブ2からの送信');
  await waitText(p, 'タブ2からの送信');
  await p.waitForTimeout(1500);
  await other.close();
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await openChatFromList(p, friend.name);
  await waitText(p, 'タブ2からの送信');
  await waitText(p, 'タブ2だけの手紙', 5000);
}

const results = [];
async function test(id, name, fn) {
  if (ONLY.length && !ONLY.some((o) => id === o || (id.startsWith(o) && /^[a-z]/.test(id.slice(o.length))))) return;
  const started = Date.now();
  try {
    await fn();
    results.push([id, true]);
    console.log(`  ok    ${id} ${name}（${Math.round((Date.now() - started) / 1000)}秒）`);
  } catch (e) {
    results.push([id, false]);
    console.log(`  FAIL  ${id} ${name}（${Math.round((Date.now() - started) / 1000)}秒）\n        ${e.message.split('\n').slice(0, 8).join('\n        ')}`);
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    contexts.clear();
  }
}

/** 2つ目のタブ（同じ端末の保存）を開く。 */
async function secondTab(u) {
  const page = await u.context.newPage();
  page.on('pageerror', (e) => console.log('    page error (2):', e.message));
  page.setDefaultTimeout(20000);
  // 仮の認証器はタブごと。追加の途中のタブで、本物のパスキーの画面を待たないようにする。
  const cdp = await u.context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { ...AUTH, hasPrf: false } });
  await page.goto(ORIGIN + '/');
  await waitOpen(page);
  return page;
}

/** このアカウントの名前で端末に残っている物（localStorage の名前と、IndexedDB の暗号化した記録の名前）。 */
const leftOf = (page, id) =>
  page.evaluate(async (id) => {
    const wide = ['tegami.accounts', 'tegami.theme', 'tegami.crashReports', 'tegami.filesSealed', 'tegami.pushGone', 'tegami.nameAsked']; // nameAsked は試験がページを開くたびに書く
    const prefix = id === 'main' ? 'tegami.' : `tegami@${id}.`;
    const mine = (n) => n.startsWith(prefix) && !wide.includes(n);
    const names = Object.keys(localStorage).filter(mine);
    const db = await new Promise((ok, fail) => {
      const r = indexedDB.open('tegami-store');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error);
    });
    const keys = await new Promise((ok, fail) => {
      const r = db.transaction('records').objectStore('records').getAllKeys();
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error);
    });
    db.close();
    return { names, records: keys.filter(mine) };
  }, id);

/** A（最初のアカウント）と B（追加したアカウント）を作り、A を開いた状態にする。 */
async function twoAccounts(u) {
  const p = u.page;
  await createPlain(p);
  await nameSelf(p, 'テストA');
  await befriend(p, 'ともだちC');
  await say(p, 'Aの元の手紙');
  const a = (await index(p)).current;
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await startAdding(p);
  await createPlain(p);
  await nameSelf(p, 'テストB');
  await befriend(p, 'ともだちD');
  await say(p, 'Bの元の手紙');
  const b = (await index(p)).current;
  assert(a !== b, '準備：2つ目のアカウントができていない');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await switchTo(p, 'テストA');
  return { a, b };
}

async function logoutOpen(page) {
  await page.goto(ORIGIN + '/settings/account');
  await button(page, 'ログアウト').click();
  await page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
}

const gone = (page, id) =>
  page.waitForFunction((id) => !JSON.parse(localStorage.getItem('tegami.accounts')).list.some((a) => a.id === id), id, { timeout: 20000 });

// ----- 1. 開いているアカウントが、ほかのタブで消される -----

async function removedElsewhere(browser, which) {
  const u = await newUser(browser);
  const p = u.page;
  let id;
  if (which === 'added') {
    ({ b: id } = await twoAccounts(u));
    await switchTo(p, 'テストB');
  } else {
    await createPlain(p);
    await nameSelf(p, 'テストA');
    await befriend(p, 'ともだちC');
    await say(p, 'Aの元の手紙');
    id = (await index(p)).current;
    await p.goto(ORIGIN + '/');
    await waitOpen(p);
  }
  const q = await secondTab(u);
  const before = await leftOf(q, id);
  assert(before.records.length && before.names.length, `準備：記録が無い ${JSON.stringify(before)}`);
  // 2つ目のタブは、消される間も保存を続ける（受信などで記録を書くのと同じ）。
  await q.evaluate((id) => {
    window.__sameLoad = true;
    const name = (id === 'main' ? 'tegami.' : `tegami@${id}.`) + 'messages';
    let n = 0;
    setInterval(() => __tegamiStore.setItem(name, JSON.stringify([{ id: String(n++), peer: 'x', from: 'x', text: 'あとから書いた', at: 1 }])), 5);
  }, id);
  await logoutOpen(p);
  await gone(p, id);
  try {
    await q.waitForFunction(() => !window.__sameLoad, null, { timeout: 10000 });
  } catch {
    throw new Error(`もう片方のタブが読み直されない。端末に残った物：${JSON.stringify(await leftOf(q, id))}`);
  }
  await q.waitForTimeout(2000);
  const left = await leftOf(q, id);
  assert(!left.names.length && !left.records.length, `消したアカウントの記録が端末に戻った：${JSON.stringify(left)}`);
  assert(!(await index(q)).list.some((a) => a.id === id), '消したアカウントが一覧に戻った');
  const shown = await text(q);
  assert(!shown.includes('あとから書いた'), '消したアカウントの画面が残っている');
}

// ----- 2. 開いていないアカウントが消される -----

async function otherRemoved(browser) {
  const u = await newUser(browser);
  const p = u.page;
  const { a, b } = await twoAccounts(u);
  const q = await secondTab(u);
  await q.evaluate(() => (window.__sameLoad = true));
  const switcher = q.getByRole('button', { name: 'アカウントを切り替える', exact: true });
  assert(await switcher.last().isVisible(), '準備：切り替えのボタンが無い');
  await switchTo(p, 'テストB');
  await logoutOpen(p);
  await gone(p, b);
  try {
    await switcher.last().waitFor({ state: 'hidden', timeout: 10000 });
  } catch {
    throw new Error(`もう片方のタブの一覧に、消したアカウントが残っている（画面：${await screen(q)}）`);
  }
  assert(await q.evaluate(() => window.__sameLoad === true), '開いていないアカウントなのに読み直された');
  await openChatFromList(q, 'ともだちC');
  await say(q, 'Aのあとの手紙');
  assert((await index(q)).list.some((x) => x.id === a), 'A が一覧から消えた');
  const left = await leftOf(q, b);
  assert(!left.names.length && !left.records.length, `消したアカウントの記録がある：${JSON.stringify(left)}`);
}

// ----- 3. 追加の途中のタブ、古い一覧の上書き -----

/** ほかのタブが、この番号を知らない古い一覧を書いたのと同じにする。 */
const writeWithout = (page, id) =>
  page.evaluate((id) => {
    const i = JSON.parse(localStorage.getItem('tegami.accounts'));
    const list = i.list.filter((a) => a.id !== id);
    localStorage.setItem('tegami.accounts', JSON.stringify({ ...i, current: list[0].id, list }));
  }, id);

async function addingSurvives(browser) {
  const u = await newUser(browser);
  const p = u.page;
  const { a, b } = await twoAccounts(u);
  const q = await secondTab(u);
  await startAdding(q);
  await button(q, 'アカウントを作成').waitFor();
  await q.evaluate(() => (window.__sameLoad = true));
  const x = (await index(q)).current;
  assert(x !== a && x !== b, '準備：追加が始まらない');
  // 一覧の変化を2つ：B のログアウトと、追加中の番号を知らない上書き。
  await switchTo(p, 'テストB');
  await logoutOpen(p);
  await gone(p, b);
  await writeWithout(p, x);
  await q.waitForTimeout(2000);
  assert(await q.evaluate(() => window.__sameLoad === true), '追加の途中のタブが読み直された');
  await createPlain(q);
  await nameSelf(q, 'テストE');
  const i = await index(q);
  const names = i.list.map((e) => e.name).sort();
  assert(i.current === x && JSON.stringify(names) === JSON.stringify(['テストA', 'テストE']), `追加の後の一覧がおかしい：${JSON.stringify(i)}`);
}

async function staleListKeeps(browser) {
  const u = await newUser(browser);
  const p = u.page;
  const { b } = await twoAccounts(u);
  await switchTo(p, 'テストB');
  const q = await secondTab(u);
  await q.evaluate(() => (window.__sameLoad = true));
  await writeWithout(p, b);
  await q.waitForTimeout(3000);
  assert(await q.evaluate(() => window.__sameLoad === true), '鍵が残っているのに読み直された');
  const left = await leftOf(q, b);
  assert(left.names.length && left.records.length, `鍵が残っているのに記録を消した：${JSON.stringify(left)}`);
  await openChatFromList(q, 'ともだちD');
  await say(q, 'Bのあとの手紙');
}

// ----- 4. 記録が読めない -----

/** 暗号化した記録の中身（1バイトも変わらないことを比べる）。 */
const records = (page) =>
  page.evaluate(async () => {
    const db = await new Promise((ok) => (indexedDB.open('tegami-store').onsuccess = (e) => ok(e.target.result)));
    const out = [];
    await new Promise((ok) => {
      const tx = db.transaction('records');
      tx.objectStore('records').openCursor().onsuccess = (e) => {
        const c = e.target.result;
        if (!c) return;
        out.push([c.key, Array.from(c.value.iv).join(), Array.from(c.value.ct).join()]);
        c.continue();
      };
      tx.oncomplete = ok;
    });
    db.close();
    return JSON.stringify(out);
  });

async function unreadableAtStart(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  await nameSelf(p, 'テストA');
  await befriend(p, 'ともだちC');
  await say(p, 'Aの元の手紙');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await p.waitForTimeout(1000);
  const before = await records(p);
  const key = await p.evaluate(() => localStorage.getItem('tegami.device'));
  await p.evaluate(() => sessionStorage.setItem('breakRead', '1'));
  await p.reload();
  await waitText(p, '問題が起きて、画面を表示できませんでした');
  assert((await p.evaluate(() => window.__failedReads)) >= 3, '準備：3回読んでいない');
  assert((await records(p)) === before, '読めないのに記録が書き換わった');
  assert((await p.evaluate(() => localStorage.getItem('tegami.device'))) === key, '鍵が書き換わった');
  await p.evaluate(() => (window.__readable = true));
  await button(p, 'もう一度').click();
  await waitOpen(p);
  await openChatFromList(p, 'ともだちC');
  await waitText(p, 'Aの元の手紙');
}

async function unreadableAtUnlock(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await waitOpen(p);
  await nameSelf(p, 'テストA');
  await befriend(p, 'ともだちC');
  await say(p, 'Aの元の手紙');
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await p.waitForTimeout(1000);
  await p.evaluate(() => sessionStorage.setItem('breakRead', '1'));
  await p.reload();
  await button(p, 'ロックを解除').waitFor();
  const before = await records(p);
  const vault = await p.evaluate(() => localStorage.getItem('tegami.vault'));
  await button(p, 'ロックを解除').click();
  await waitText(p, UNREADABLE);
  assert(!(await text(p)).includes('パスキーを使えませんでした'), 'パスキーの失敗の言葉が出た');
  await shot(p, 'f6-unlock');
  assert((await records(p)) === before, '読めないのに記録が書き換わった');
  assert((await p.evaluate(() => localStorage.getItem('tegami.vault'))) === vault, '鍵が書き換わった');
  await p.evaluate(() => (window.__readable = true));
  await button(p, 'ロックを解除').click();
  await waitOpen(p);
  await openChatFromList(p, 'ともだちC');
  await waitText(p, 'Aの元の手紙');
}

// ----- 5. 端末の鍵が読めない -----

async function unreadableKey(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  await nameSelf(p, 'テストA');
  await befriend(p, 'ともだちC');
  await say(p, 'Aの元の手紙');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await p.waitForTimeout(1000);
  const before = await records(p);
  const key = await p.evaluate(() => localStorage.getItem('tegami.device'));
  await p.evaluate(() => sessionStorage.setItem('breakKey', '1'));
  await p.reload();
  await p.waitForFunction(() => /問題が起きて|アカウントを作成/.test(document.body.innerText));
  assert((await text(p)).includes('問題が起きて、画面を表示できませんでした'), `失敗の画面ではない（画面：${await screen(p)}）`);
  assert((await p.evaluate(() => window.__failedKeyReads)) >= 3, '準備：3回読んでいない');
  assert((await records(p)) === before, '読めないのに記録が書き換わった');
  assert((await p.evaluate(() => localStorage.getItem('tegami.device'))) === key, '鍵が書き換わった');
  await p.evaluate(() => (window.__readable = true));
  await button(p, 'もう一度').click();
  await waitOpen(p);
  await openChatFromList(p, 'ともだちC');
  await waitText(p, 'Aの元の手紙');
}

// ----- 6. 失敗の画面から、ほかのアカウントへ -----

async function otherFromFailure(browser) {
  const u = await newUser(browser);
  const p = u.page;
  const { a, b } = await twoAccounts(u);
  await p.waitForTimeout(1000);
  const before = (await leftOf(p, a)).records.length;
  // 最初のアカウントの記録だけが読めない。
  await p.evaluate(() => sessionStorage.setItem('breakRead', 'tegami.'));
  await p.reload();
  await waitText(p, '問題が起きて、画面を表示できませんでした');
  const shown = await text(p);
  assert(shown.includes('テストB'), `ほかのアカウントの行が無い（画面：${await screen(p)}）`);
  assert(!shown.includes('ログアウト') && !shown.includes('アカウントを追加'), '記録を消す操作か追加がある');
  await shot(p, 'f2-failure');
  await p.getByRole('button', { name: 'テストB', exact: true }).click();
  await waitOpen(p);
  assert((await index(p)).current === b, 'B に切り替わっていない');
  await openChatFromList(p, 'ともだちD');
  await waitText(p, 'Bの元の手紙');
  assert((await leftOf(p, a)).records.length === before, 'A の記録が変わった');
}

// ----- 7. 作る時に読めない -----

async function unreadableAtCreate(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').waitFor();
  await p.evaluate(() => sessionStorage.setItem('breakRead', '1'));
  await button(p, 'アカウントを作成').click();
  await waitText(p, UNREADABLE);
  const { credentials } = await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.authenticatorId });
  assert(credentials.length === 0, '読めないのにパスキーが作られた');
  await shot(p, 'f6-create');
  await p.evaluate(() => (window.__readable = true));
  await button(p, 'アカウントを作成').click();
  await waitOpen(p);
}

async function unreadableWithoutPasskey(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await p.evaluate(() => sessionStorage.setItem('breakKey', '1'));
  await button(p, 'パスキーを使わずに始める').click();
  await waitText(p, UNREADABLE);
  assert((await p.evaluate(() => localStorage.getItem('tegami.device'))) === null, '鍵が保存された');
  await shot(p, 'f6-without-passkey');
  await p.evaluate(() => (window.__readable = true));
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
}

// ----- 保存先を開く間に、別のタブがアカウントを作った時 -----

async function madeElsewhereWhileOpening(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  const theirs = JSON.stringify({ secretHex: '11'.repeat(32) });
  await p.evaluate((record) => {
    const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
    crypto.subtle.deriveKey = (algorithm, ...rest) => {
      // 端末の記録を開く鍵を作る所で、別のタブの鍵の記録が入る。
      if (algorithm.name === 'HKDF' && !window.__made) {
        window.__made = true;
        localStorage.setItem('tegami.account', record);
        localStorage.setItem('tegami.setupAt', '123');
      }
      return derive(algorithm, ...rest);
    };
  }, theirs);
  await button(p, 'パスキーを使わずに始める').click();
  await p.waitForTimeout(5000);
  assert(await p.evaluate(() => window.__made), '準備：別のタブの分を入れられていない');
  const kept = await p.evaluate(() => ({ account: localStorage.getItem('tegami.account'), device: localStorage.getItem('tegami.device'), setupAt: localStorage.getItem('tegami.setupAt') }));
  assert(kept.setupAt === '123', '別のタブのアカウントの値を書き換えた');
  assert(kept.account === theirs && kept.device === null, `別のタブのアカウントがある所に、鍵を書いた（device ${kept.device === null ? 'なし' : 'あり'}、account ${kept.account === theirs ? 'そのまま' : '変わった'}）`);
}

// ----- 8. パスキーが通るまで、保存済みの記録に触らない -----

/** 暗号化の前の形で残っている記録。 */
const setPlain = (p) => p.evaluate(() => localStorage.setItem('tegami.readAt', '{"plain":1}'));
const plain = (p) => p.evaluate(() => localStorage.getItem('tegami.readAt'));
const credentialsOf = async (u) => (await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.authenticatorId })).credentials.length;

async function cancelledCreate(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').waitFor();
  await setPlain(p);
  await p.evaluate(() => (window.__cancelCreate = true));
  await button(p, 'アカウントを作成').click();
  await p.waitForTimeout(3000);
  assert((await plain(p)) === '{"plain":1}', 'キャンセルしたのに、前の形の記録が動いた');
}

/** 復旧コードの控えがあるアカウントを作り、ロックの画面にする。 */
async function lockedWithCode(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  const shown = p.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(p);
  await nameSelf(p, 'テストA');
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await p.waitForTimeout(4000);
  await p.reload();
  await button(p, 'ロックを解除').waitFor();
  await p.getByRole('button', { name: 'パスキーを使えない時は復旧コードで戻す', exact: true }).click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  return { u, p };
}

async function cancelledRecovery(browser) {
  const { p } = await lockedWithCode(browser);
  await p.evaluate(() => (window.__cancelCreate = true));
  await button(p, '復旧する').click();
  await waitText(p, 'パスキーを作れませんでした');
  assert(!(await p.evaluate(() => __tegamiStore.open())), 'パスキーを作れなかったのに、記録が開いたまま');
}

async function unreadableRecovery(browser) {
  const { u, p } = await lockedWithCode(browser);
  const before = await credentialsOf(u);
  await p.evaluate(() => sessionStorage.setItem('breakRead', '1'));
  await button(p, '復旧する').click();
  await waitText(p, UNREADABLE);
  assert((await credentialsOf(u)) === before, '読めないのにパスキーが作られた');
}

async function unreadableKeyWithoutPasskey(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await setPlain(p);
  await p.evaluate(() => sessionStorage.setItem('breakKey', '1'));
  await button(p, 'パスキーを使わずに始める').click();
  await waitText(p, UNREADABLE);
  const left = await p.evaluate(() => [localStorage.getItem('tegami.device'), localStorage.getItem('tegami.account')]);
  assert(left[0] === null && left[1] === null, '鍵が保存された');
  assert((await plain(p)) === '{"plain":1}', '鍵が読めないのに、前の形の記録が動いた');
}

// ----- 8e. 前の形の鍵と、開けない端末の記録 -----

async function staleDeviceRecord(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').waitFor();
  await p.evaluate(() => {
    localStorage.setItem('tegami.account', JSON.stringify({ secretHex: '07'.repeat(32) }));
    localStorage.setItem('tegami.device', JSON.stringify({ v: 2, kind: 'device', iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAA' }));
  });
  await p.reload();
  await waitOpen(p);
  assert(await p.evaluate(() => localStorage.getItem('tegami.account') !== null), '前の形の鍵が消えた');
}

// ----- 11. 鍵の保存に失敗して、やり直す -----

/** `press` を押して、`name` の保存が断られるまで待ち、空きを戻す。 */
async function refused(p, name, press) {
  await p.evaluate((n) => (window.__full = n), name);
  await button(p, press).click();
  await p.waitForFunction(() => window.__refused > 0);
  await p.waitForTimeout(1500);
  await p.evaluate(() => (window.__full = null));
}

async function failedCreate(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').waitFor();
  await refused(p, 'tegami.vault', 'アカウントを作成');
  assert(await p.evaluate(() => localStorage.getItem('tegami.codeUnsaved') === null), '鍵が無いのに、コードの控え待ちが残った');
}

/** src/lib/recovery.ts を、この試験の中で読む。 */
let recovery;
function recoveryLib() {
  if (!recovery) {
    register(
      'data:text/javascript,' +
        encodeURIComponent(`export async function resolve(spec, ctx, next) {
  if (spec === 'react-native') return { url: 'data:text/javascript,export const Platform={OS:"web"}', shortCircuit: true };
  if (spec.startsWith('.') && !/\\.(ts|mjs|js)$/.test(spec)) return next(spec + '.ts', ctx);
  return next(spec, ctx);
}`),
    );
    recovery = import('../src/lib/recovery.ts');
  }
  return recovery;
}

/** 復旧コードのあるアカウントを別の端末で作り、この端末の最初の画面でコードを入れる。 */
async function restoring(browser, prf) {
  const a = await newUser(browser, { prf: true });
  await button(a.page, 'アカウントを作成').click();
  const shown = a.page.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(a.page);
  await nameSelf(a.page, 'テストA');
  await a.page.waitForTimeout(5000);
  const { page: p } = await newUser(browser, { prf });
  await p.getByRole('button', { name: '復旧コードを入力', exact: true }).click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  // 戻す控えから、控えの中の復旧コードを抜く。復旧の設定は、入れたコードの鍵だけで残ることになる。
  await p.route('**/backup/*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    const { deriveKeys, openBackup, sealBackup } = await recoveryLib();
    const keys = await deriveKeys(code);
    const bundle = await openBackup(keys, await res.text());
    delete bundle.sync?.['r:code'];
    await route.fulfill({ response: res, body: await sealBackup(keys, bundle) });
  });
  await button(p, '復旧する').click();
  await button(p, 'この端末で使う').waitFor();
  return p;
}
const recoveryKept = (p) => p.evaluate(() => window.__recoveryAtKey === true);

async function restoreRetried(browser) {
  const p = await restoring(browser, true);
  await refused(p, 'tegami.vault', 'この端末で使う');
  await button(p, 'この端末で使う').click();
  await waitOpen(p);
  assert(await recoveryKept(p), 'やり直した後、復旧の設定が無い');
}

async function restoreRetriedWithoutPasskey(browser) {
  const p = await restoring(browser, false);
  await button(p, 'この端末で使う').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await refused(p, 'tegami.device', 'パスキーを使わずに始める');
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
  assert(await recoveryKept(p), 'やり直した後、復旧の設定が無い');
}

// ----- 12. 「アカウントを作成」の二度押し -----

async function createdTwice(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').waitFor();
  // 同じ描画の中で2回押す。
  await button(p, 'アカウントを作成').evaluate((el) => {
    el.click();
    el.click();
  });
  await p.waitForTimeout(5000);
  const times = await p.evaluate(() => window.__creates);
  assert(times === 1, `パスキーの作成が ${times} 回走った`);
  await waitOpen(p);
}

// ----- 13. 前の形の記録と、保存のやり直し -----

async function plainThenRetry(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await setPlain(p);
  await refused(p, 'tegami.device', 'パスキーを使わずに始める');
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
  // 鍵の無い端末に残った記録はほかの人の物なので、'aside' にまとめて退ける。失われず、新しい鍵で読める。
  const putAside = async () => {
    const found = await p.evaluate(() => [__tegamiStore.getItem('tegami.aside'), localStorage.getItem('tegami.readAt')]);
    assert(JSON.parse(found[0] || '{}').readAt?.plain === 1, `前の形の記録が残っていない（${found[0]}）`);
    assert(found[1] === null, `暗号化していない記録が残っている（${found[1]}）`);
  };
  await putAside();
  // 端末から読み直しても同じ。
  await p.reload();
  await waitOpen(p);
  await putAside();
}

// ----- 9. 二度押し -----

async function pressedTwice(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await p.evaluate(() => (window.__slowVault = 1500));
  // 同じ描画の中で2回押す。
  await button(p, 'パスキーを使わずに始める').evaluate((el) => {
    el.click();
    el.click();
  });
  await p.waitForTimeout(100);
  await button(p, 'パスキーを使わずに始める').click({ timeout: 500 }).catch(() => {});
  await waitOpen(p);
  await p.waitForTimeout(3000);
  const times = await p.evaluate(() => window.__sealedKeys);
  assert(times === 1, `始める処理が ${times} 回走った`);
}

// ----- 14. 戻した鍵は、戻したアカウントだけに使う -----

async function restoredKeysStay(browser) {
  // X：パスキーで作り、控えを上げる。
  const x = await newUser(browser, { prf: true });
  const p = x.page;
  await button(p, 'アカウントを作成').click();
  const shown = p.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(p);
  await nameSelf(p, 'テストA');
  await p.waitForTimeout(5000);
  // C：引っ越し用のリンクを作る。
  const c = await newUser(browser, { prf: true });
  await button(c.page, 'アカウントを作成').click();
  await waitOpen(c.page);
  await nameSelf(c.page, 'テストB');
  await c.page.goto(ORIGIN + '/settings/devices');
  const lock = c.page.getByRole('button', { name: 'ロックを解除', exact: true });
  await lock.or(c.page.getByText('ほかの端末でも使う')).first().waitFor();
  if (await lock.isVisible()) await lock.click();
  await c.page.getByText('ほかの端末でも使う').click();
  await waitText(c.page, 'まで有効です');
  const link = (await text(c.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
  assert(link, 'リンクが出ない');
  // X の端末の記録を消して、パスキーでログインする。鍵の保存で止める。
  await p.goto('about:blank');
  await x.cdp.send('Storage.clearDataForOrigin', { origin: ORIGIN, storageTypes: 'all' });
  await p.goto(ORIGIN + '/');
  await button(p, 'パスキーでログイン').waitFor();
  await refused(p, 'tegami.vault', 'パスキーでログイン');
  // 同じ画面で C を受け取る。
  await button(p, 'ほかの端末から受け取る').click();
  await p.getByPlaceholder('ほかの端末で作ったリンクを貼る').fill(link);
  await button(p, '受け取る').click();
  await button(p, 'この端末で使う').click();
  await waitOpen(p);
  await p.waitForTimeout(8000);
  const { deriveKeys, openBackup } = await recoveryLib();
  const keys = await deriveKeys(code);
  const res = await fetch(`${RELAY}/backup/${keys.id}`);
  assert(res.ok, `控えが無い（${res.status}）`);
  const bundle = await openBackup(keys, await res.text());
  assert(bundle.myName === 'テストA', `X の控えが別のアカウントになった（${bundle.myName}）`);
}

// ----- 15. ロック画面の「復旧する」の二度押し -----

async function restorePressedTwice(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  const shown = p.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(p);
  await nameSelf(p, 'テストA');
  await p.waitForTimeout(5000);
  await p.goto(ORIGIN + '/');
  await p.getByRole('button', { name: 'パスキーを使えない時は復旧コードで戻す', exact: true }).click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  const before = await p.evaluate(() => window.__creates || 0);
  // 同じ描画の中で2回押す。
  await button(p, '復旧する').evaluate((el) => {
    el.click();
    el.click();
  });
  await p.waitForTimeout(8000);
  const times = (await p.evaluate(() => window.__creates || 0)) - before;
  assert(times === 1, `パスキーの作成が ${times} 回走った`);
  await waitOpen(p);
}

// ----- 16. 復旧コードの確認が返らない時 -----

async function relayTroubleIsNotAWrongCode(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  const shown = p.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(p);
  await p.waitForTimeout(5000);
  await p.goto(ORIGIN + '/');
  await p.getByRole('button', { name: 'パスキーを使えない時は復旧コードで戻す', exact: true }).click();
  const answers = [
    ['つながらない', (route) => route.abort(), '通信できませんでした'],
    ['500', (route) => route.fulfill({ status: 500, headers: { 'access-control-allow-origin': '*' } }), '通信できませんでした'],
    ['429', (route) => route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' } }), '通信できませんでした'],
    ['404', (route) => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } }), 'コードが正しくありません'],
  ];
  const problems = [];
  for (const [name, answer, words] of answers) {
    await p.route('**/backup/*', answer);
    await p.getByPlaceholder('復旧コード', { exact: true }).fill('');
    await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
    await button(p, '復旧する').click();
    await p.waitForFunction(() => /通信できませんでした|コードが正しくありません/.test(document.body.innerText), null, { timeout: 15_000 });
    if (!(await p.evaluate((w) => document.body.innerText.includes(w), words))) problems.push(`${name}：「${words}」が出ない`);
    await p.unroute('**/backup/*');
  }
  assert(!problems.length, problems.join('\n'));
}

async function wrapNeverAnswers(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  await p.getByTestId('recovery-code').waitFor();
  await waitOpen(p);
  await p.waitForTimeout(3000);
  await startAdding(p);
  // 包んだコードの答えを返さない。
  await p.route('**/wrap/*', (route) => (route.request().method() === 'GET' ? undefined : route.continue()));
  await button(p, 'パスキーでログイン').click();
  await waitText(p, '通信できませんでした', 24_000);
  assert(!(await button(p, 'パスキーでログイン').isDisabled()), '時間切れの後も「パスキーでログイン」が押せない');
  assert(!(await button(p, 'アカウントを作成').isDisabled()), '時間切れの後も「アカウントを作成」が押せない');
}

async function restoreNeverAnswers(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  await button(p, 'アカウントを作成').click();
  const shown = p.getByTestId('recovery-code');
  await shown.waitFor();
  const code = (await shown.innerText()).trim();
  await waitOpen(p);
  await p.waitForTimeout(5000);
  // 控えの答えを、時間切れより後まで返さない。
  await p.route('**/backup/*', async (route) => {
    await new Promise((r) => setTimeout(r, 26_000));
    await route.continue().catch(() => {});
  });
  await p.goto(ORIGIN + '/');
  await p.getByRole('button', { name: 'パスキーを使えない時は復旧コードで戻す', exact: true }).click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  await button(p, '復旧する').click();
  await button(p, '確認中').waitFor();
  assert(await button(p, 'ロックを解除').isDisabled(), '確認中なのに「ロックを解除」が押せる見た目のまま');
  const creates = await p.evaluate(() => window.__creates || 0);
  await waitText(p, '通信できませんでした', 24_000);
  assert(!(await button(p, 'ロックを解除').isDisabled()), '時間切れの後も「ロックを解除」が押せない');
  assert(!(await button(p, '復旧する').isDisabled()), '時間切れの後も「復旧する」が押せない');
  // 遅れて届く答えは、何も変えない。
  await p.waitForTimeout(8000);
  assert((await p.evaluate(() => window.__creates || 0)) === creates, '時間切れの後の答えで、パスキーを作った');
  assert(await button(p, 'ロックを解除').isVisible(), '時間切れの後の答えで、画面が変わった');

  // 追加の画面：確認中でもキャンセルできる。
  await p.unroute('**/backup/*');
  await button(p, 'ロックを解除').click();
  await waitOpen(p);
  await startAdding(p);
  await p.route('**/backup/*', () => {});
  await button(p, '復旧コードを入力').click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  await button(p, '復旧する').click();
  await button(p, '確認中').waitFor();
  assert(await button(p, 'アカウントを作成').isDisabled(), '確認中なのに「アカウントを作成」が押せる見た目のまま');
  assert(await button(p, 'パスキーでログイン').isDisabled(), '確認中なのに「パスキーでログイン」が押せる見た目のまま');
  await button(p, 'キャンセル').click();
  await button(p, 'ロックを解除').or(p.getByRole('button', { name: '友だち追加' })).or(p.getByRole('tab').first()).first().waitFor();
}

/** 別のタブが取り消して、知らせる前に閉じた文は、自動では送らない。 */
async function cancelledWithoutWord(browser) {
  const u = await newUser(browser);
  let up = false;
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => (up ? ws.connectToServer() : ws.close()));
  const a = u.page;
  await a.goto(ORIGIN + '/');
  await createPlain(a);
  await befriend(a, 'ともだち');
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  const unsent = (page) => page.getByLabel('未送信のメッセージ');
  await say(a, 'とりけすぶん');
  await unsent(b).waitFor();
  await b.waitForTimeout(1500);
  await b.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {}));
  // 印を書かない版のタブが取り消した形にする（印がある時は 17b と 22 が見る）。書いた後で印を消すと、
  // その間に A の送る前の確認が走って印を読むことがある（その時は文が消えるのが正しい）ので、初めから別の名前に書く。
  await b.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.__unmarked = 0;
    IDBObjectStore.prototype.put = function (value, key) {
      const mark = String(key).includes('.cancelled:');
      if (mark) window.__unmarked++;
      return put.call(this, value, mark ? String(key).replace('.cancelled:', '.unmarked:') : key);
    };
  });
  await unsent(b).click();
  await button(b, '削除する').click();
  await b.waitForTimeout(1500); // 端末に書かれるまで
  const unmarked = await b.evaluate(() => window.__unmarked);
  assert(unmarked === 1, `準備：取り消しの印が1件ではない（${unmarked}）`);
  await b.close();
  // 確かめるのは、A の送る前の確認が先に走る場合。消えた文は「本人に聞く」印を付けて端末に残るので、それを待つ。
  await a
    .waitForFunction(
      () => {
        window.dispatchEvent(new Event('online')); // 送る前の確認を動かす
        return JSON.parse(__tegamiStore.getItem('tegami.outbox') || '[]').some((o) => o.ask);
      },
      null,
      { polling: 500, timeout: 30000 },
    )
    .catch(() => console.log('    送る前の確認の印が出ない')); // 印を付けない版でも、下の確認まで進める
  up = true;
  await say(a, 'つぎのぶん');
  await a.waitForTimeout(10000);
  assert((await unsent(a).count()) === 1, `取り消した文が「未送信」で残っていない（画面：${await screen(a)}）`);
  assert((await unsent(a).innerText()).includes('とりけすぶん'), '「未送信」で残ったのが別の文');
  await a.reload();
  await waitOpen(a).catch(() => {});
  if (!(await a.getByPlaceholder('メッセージ').isVisible().catch(() => false))) await openChatFromList(a, 'ともだち');
  await a.waitForTimeout(8000);
  assert((await unsent(a).count()) === 1, `読み直した後、送っていない文が送信済みに見えるか、消えた（画面：${await screen(a)}）`);
  // 本人が選べば送る。
  await unsent(a).click();
  await button(a, '再送する').click();
  await a.waitForFunction(() => !document.querySelector('[aria-label="未送信のメッセージ"]'), null, { timeout: 20000 });
  assert((await text(a)).includes('とりけすぶん'), '再送した文が画面に無い');
}

/** 別のタブが取り消した文は、知らせが届かなくても、両方のタブから消えて送られない。 */
async function cancelledInBoth(browser) {
  const u = await newUser(browser);
  let up = false;
  let friend;
  const wraps = new Map();
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    if (!up) return ws.close();
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      if (type === 'EVENT' && event.kind === 1059 && event.tags.some((t) => t[0] === 'p' && t[1] === friend?.hex)) wraps.set(event.id, event);
      server.send(m);
    });
  });
  const a = u.page;
  await a.goto(ORIGIN + '/');
  await createPlain(a);
  friend = await befriend(a, 'ともだち');
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  const unsent = (page) => page.getByLabel('未送信のメッセージ');
  await say(a, 'とりけすぶん');
  await unsent(b).waitFor();
  await b.waitForTimeout(1500);
  await b.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {}));
  await unsent(b).click();
  await button(b, '削除する').click();
  await b.waitForTimeout(1500);
  up = true;
  await say(a, 'つぎのぶん');
  await a.waitForTimeout(10000);
  const words = [...wraps.values()].map((e) => nip59.unwrapEvent(e, friend.secret).content);
  assert(words.includes('つぎのぶん'), `準備：新しい文が届いていない（${words}）`);
  assert(!words.includes('とりけすぶん'), `取り消した文を送った（届いた文：${words}）`);
  for (const [name, page] of [['A', a], ['B', b]]) assert(!(await text(page)).includes('とりけすぶん'), `取り消した文が ${name} の画面に残った（画面：${await screen(page)}）`);
  await a.reload();
  await waitOpen(a).catch(() => {});
  if (!(await a.getByPlaceholder('メッセージ').isVisible().catch(() => false))) await openChatFromList(a, 'ともだち');
  await a.waitForTimeout(8000);
  assert(!(await text(a)).includes('とりけすぶん'), `読み直した後、取り消した文が戻った（画面：${await screen(a)}）`);
}

/** 保存し損ねた文を待っている間にタブを閉じても、送信済みに見えず、勝手に送られず、本人が選べば1通だけ届く。 */
async function closedWhileWaiting(browser) {
  const u = await newUser(browser);
  let up = false;
  const wraps = new Map(); // 送られた封筒（同じ封筒は1つ）
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    if (!up) return ws.close();
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      if (type === 'EVENT' && event.kind === 1059) wraps.set(event.id, event);
      server.send(m);
    });
  });
  const a = u.page;
  await a.goto(ORIGIN + '/');
  await createPlain(a);
  const friend = await befriend(a, 'ともだち');
  const unsent = (page) => page.getByLabel('未送信のメッセージ');
  await say(a, 'まっていたぶん');
  await unsent(a).waitFor();
  await a.waitForTimeout(1500); // 端末に書かれるまで
  // ほかのタブが古い一覧を書いたのと同じように、送信待ちから消す。
  await a.evaluate(async () => {
    __tegamiStore.setItem('tegami.outbox', '[]');
    await __tegamiStore.flush();
  });
  // 送る前の確認を1回動かし、消えた文を待ちに入れる。その間に別の文を保存して閉じる。
  await a.evaluate(() => window.dispatchEvent(new Event('online')));
  await a.waitForTimeout(500);
  await say(a, 'あとのぶん');
  await a.waitForTimeout(700);
  const b = await u.context.newPage();
  await a.close();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  up = true;
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  await b.waitForTimeout(8000);
  const words = () => [...wraps.values()].filter((e) => e.tags.some((t) => t[0] === 'p' && t[1] === friend.hex)).map((e) => nip59.unwrapEvent(e, friend.secret).content).sort();
  assert((await unsent(b).count()) === 1, `待っていた文が「未送信」になっていない（画面：${await screen(b)}）`);
  assert((await unsent(b).innerText()).includes('まっていたぶん'), '「未送信」で残ったのが別の文');
  assert(words().join() === 'あとのぶん', `勝手に送ったか、ほかの文が届いていない（${words()}）`);
  await unsent(b).click();
  await button(b, '再送する').click();
  await b.waitForFunction(() => !document.querySelector('[aria-label="未送信のメッセージ"]'), null, { timeout: 20000 });
  await b.waitForTimeout(3000);
  assert(words().join() === ['あとのぶん', 'まっていたぶん'].sort().join(), `1通ずつ届いていない（${words()}）`);
}

/** 知らせより先に A が保存する順番：取り消した文は、書き戻されても送らない。 */
async function savedBeforeWord(browser) {
  const u = await newUser(browser);
  const relay = new RegExp(`localhost:${RELAY_PORT}`);
  let up = false; // つながる
  let mute = false; // A の封筒だけを飲み込む（A の送信が返事待ちのままになる）
  let friend;
  let stuck = 0;
  const wraps = new Map();
  await u.context.routeWebSocket(relay, (ws) => (up ? ws.connectToServer() : ws.close()));
  const a = u.page;
  await a.routeWebSocket(relay, (ws) => {
    if (!up && !mute) return ws.close();
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      if (type === 'EVENT' && event.kind === 1059 && event.tags.some((t) => t[0] === 'p' && t[1] === friend?.hex)) {
        if (mute) return void stuck++;
        wraps.set(event.id, event);
      }
      server.send(m);
    });
  });
  await a.goto(ORIGIN + '/');
  await createPlain(a);
  friend = await befriend(a, 'ともだち');
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  const unsent = (page) => page.getByLabel('未送信のメッセージ');
  await say(a, 'とりけすぶん');
  await unsent(b).waitFor();
  await b.waitForTimeout(1500);
  await b.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {})); // 知らせは届かない
  mute = true;
  for (let i = 0; i < 80 && !stuck; i++) await a.waitForTimeout(500);
  assert(stuck, '準備：A の送信が返事待ちにならない');
  await unsent(b).click();
  await button(b, '削除する').click();
  await b.waitForTimeout(1500);
  await b.close();
  mute = false;
  up = true;
  await say(a, 'つぎのぶん'); // A の次の確認より先の保存
  await a.waitForTimeout(40000);
  const words = [...wraps.values()].map((e) => nip59.unwrapEvent(e, friend.secret).content);
  assert(words.includes('つぎのぶん'), `準備：新しい文が届いていない（${words}）`);
  assert(!words.includes('とりけすぶん'), `取り消した文を送った（届いた文：${words}）`);
  assert(!(await text(a)).includes('とりけすぶん'), `取り消した文が画面に残った（画面：${await screen(a)}）`);
}

/** 片方のタブで取り消した友だちAIの依頼は、もう片方のタブで「送る」を押しても送り直さない。 */
async function cancelledAiAsk(browser) {
  const u = await newUser(browser);
  let friend;
  let me = null;
  let swallow = false; // 友だち宛ての封筒を飲み込む（送信待ちのままになる）
  const words = [];
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      if (type === 'AUTH') me = event.pubkey;
      if (type === 'EVENT' && event.kind === 1059 && event.tags.some((t) => t[0] === 'p' && t[1] === friend?.hex)) {
        words.push(nip59.unwrapEvent(event, friend.secret).content);
        if (swallow) return;
      }
      server.send(m);
    });
  });
  const a = u.page;
  await a.reload(); // 上の窓口を通す
  await createPlain(a);
  friend = await befriend(a, 'ともだち');
  const ai = await befriend(a, 'えーあい');
  await a.evaluate(async ([hex, to]) => {
    const list = JSON.parse(__tegamiStore.getItem('tegami.contacts'));
    __tegamiStore.setItem('tegami.contacts', JSON.stringify(list.map((c) => (c.pubkey === hex ? { ...c, mine: true, model: 'Claude' } : c))));
    // 「確認なしで送る」は毎回確かめる：依頼が来ると確認の窓が出る。
    const on = { contacts: true, read: true, draft: true, send: true, autosend: 'ask' };
    const v = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{}');
    __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify({ ...v, all: { ...v.all, ...on }, friends: { ...v.friends, [to]: on } }));
    await __tegamiStore.flush();
  }, [ai.hex, friend.hex]);
  await a.goto(ORIGIN + '/');
  await waitOpen(a);
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  const quiet = (page) => page.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {}));
  await quiet(a); // A の知らせは B に届かない
  await a.waitForTimeout(3000);
  assert(me, '準備：自分の公開鍵が分からない');
  swallow = true;
  await sendAsFriend(ai, me, JSON.stringify({ v: 1, to: friend.hex, text: 'AIのぶん', readOthers: false }), 25062);
  const confirm = (page) => page.getByTestId('ai-confirm').getByRole('button', { name: '送る', exact: true });
  await confirm(a).waitFor();
  await confirm(b).waitFor();
  await confirm(a).click();
  await a.waitForTimeout(2000);
  await a.reload();
  await waitOpen(a);
  await openChatFromList(a, 'ともだち');
  await quiet(a);
  await a.getByLabel('未送信のメッセージ').click();
  await button(a, '削除する').click();
  await a.waitForTimeout(2000);
  swallow = false;
  const before = words.length;
  await confirm(b).click();
  await b.waitForTimeout(8000);
  assert(!words.slice(before).includes('AIのぶん'), `取り消した文を送り直した（届いた文：${words.slice(before)}）`);
  await a.reload();
  await waitOpen(a).catch(() => {});
  if (!(await a.getByPlaceholder('メッセージ').isVisible().catch(() => false))) await openChatFromList(a, 'ともだち');
  await a.waitForTimeout(3000);
  assert(!(await text(a)).includes('AIのぶん'), `取り消した文が戻った（画面：${await screen(a)}）`);
}

/** 終わらない写真の送信は、「再送する」で打ち切って始め直す。 */
async function hungUpload(browser) {
  const u = await newUser(browser);
  let puts = 0;
  await u.context.route('**/upload', (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    puts += 1;
    if (puts === 1) return route.abort();
    if (puts === 2) return; // 返事が来ない
    return route.continue();
  });
  const a = u.page;
  await createPlain(a);
  await befriend(a, 'ともだち');
  await openChatFromList(a, 'ともだち');
  const png = Buffer.from(
    await a.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 300;
      c.height = 200;
      c.getContext('2d').fillRect(0, 0, 100, 100);
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  const chooser = a.waitForEvent('filechooser');
  await button(a, '写真').click();
  await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
  await waitText(a, '未送信');
  for (let i = 0; i < 60 && puts < 2; i++) await a.waitForTimeout(1000);
  assert(puts === 2, `準備：2回目の送信が始まらない（${puts}回）`);
  await a.waitForTimeout(65_000);
  await a.getByText('未送信', { exact: true }).last().click();
  await button(a, '再送する').click();
  for (let i = 0; i < 30 && ((await text(a)).includes('未送信') || puts < 3); i++) await a.waitForTimeout(1000);
  assert(puts >= 3, `「再送する」を押しても送り直さない（送信は${puts}回）`);
  assert(!(await text(a)).includes('未送信'), `送り直しても「未送信」のまま（画面：${await screen(a)}）`);
}

/** 端末に書けない間に送った文も、書けるようになったら、ほかのタブに知らせる。 */
async function toldOnceStored(browser) {
  const u = await newUser(browser);
  let friend;
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      // 友だち宛ての封筒は飲み込む。自分宛ての写しも送らないので、ほかのタブは知らせでしか知れない。
      if (type === 'EVENT' && event.kind === 1059) return;
      server.send(m);
    });
  });
  const a = u.page;
  await a.reload();
  await createPlain(a);
  friend = await befriend(a, 'ともだち');
  await openChatFromList(a, 'ともだち');
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  await a.evaluate(() => {
    window.__put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
  });
  await say(a, 'あとで書ける文');
  await a.waitForTimeout(3000);
  assert(!(await text(b)).includes('あとで書ける文'), '準備：書けないうちに届いた');
  await a.evaluate(() => (IDBObjectStore.prototype.put = window.__put));
  await waitText(b, 'あとで書ける文', 25_000);
}

/** 待っている送信は、端末の読み出しが一度失敗しても、読めるようになったら書き戻す。閉じても消えない。 */
async function writtenOnceReadable(browser) {
  const u = await newUser(browser);
  let up = true;
  let friend;
  const words = [];
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const [type, event] = JSON.parse(String(m));
      if (type === 'EVENT' && event.kind === 1059 && !up) return;
      if (type === 'EVENT' && event.kind === 1059 && event.tags.some((t) => t[0] === 'p' && t[1] === friend?.hex)) words.push(nip59.unwrapEvent(event, friend.secret).content);
      server.send(m);
    });
  });
  const a = u.page;
  await a.reload();
  await createPlain(a);
  friend = await befriend(a, 'ともだち');
  await openChatFromList(a, 'ともだち');
  up = false;
  await say(a, 'のこるぶん');
  const unsent = a.getByLabel('未送信のメッセージ');
  await unsent.waitFor({ timeout: 30_000 });
  // 端末の送信待ちが、ほかのタブの古い一覧で上書きされた形にする（記録ごと消える）。
  await a.evaluate(
    () =>
      new Promise((done) => {
        const open = indexedDB.open('tegami-store');
        open.onsuccess = () => {
          const tx = open.result.transaction('records', 'readwrite');
          const store = tx.objectStore('records');
          store.getAllKeys().onsuccess = (e) => e.target.result.filter((k) => String(k).endsWith('.outbox')).forEach((k) => store.delete(k));
          tx.oncomplete = () => done();
        };
      }),
  );
  // 次に送る時の、2回目の送信待ちの読み出しだけを失敗させる。
  await a.evaluate(() => {
    const get = IDBObjectStore.prototype.get;
    let n = 0;
    IDBObjectStore.prototype.get = function (key) {
      if (String(key).endsWith('.outbox') && ++n === 2) {
        window.__failed = true;
        throw new DOMException('busy', 'UnknownError');
      }
      return get.call(this, key);
    };
  });
  await unsent.click();
  await a.waitForTimeout(100);
  await a.evaluate(() => window.dispatchEvent(new Event('online')));
  for (let i = 0; i < 100 && !(await a.evaluate(() => window.__failed)); i++) await a.waitForTimeout(100);
  assert(await a.evaluate(() => window.__failed), '準備：読み出しを失敗させられなかった');
  await a.waitForTimeout(1500);
  await a.reload();
  up = true;
  await waitOpen(a).catch(() => {});
  await a.waitForTimeout(8000);
  // 残っていれば、「未送信」で出て「再送する」で送れる（待っている間に書いたものは、聞き直しの印が付く）。
  if (!words.includes('のこるぶん')) {
    const kept = a.getByLabel('未送信のメッセージ');
    await kept.waitFor({ timeout: 30_000 }).catch(async () => assert(false, `閉じると送信待ちが消えた（画面：${await screen(a)}）`));
    await kept.click();
    await button(a, '再送する').click();
  }
  for (let i = 0; i < 30 && !words.includes('のこるぶん'); i++) await a.waitForTimeout(1000);
  assert(words.includes('のこるぶん'), `閉じると送信待ちが消えた（画面：${await screen(a)}）`);
}

/** 同じアカウントの2つのタブで同じ友だちとのトークを開き、友だちから文を届かせる用意。 */
async function twoTabs(browser) {
  const u = await newUser(browser);
  let relay;
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    relay = server;
    ws.onMessage((m) => server.send(m));
  });
  const a = u.page;
  await a.reload();
  await createPlain(a);
  const me = await nameSelf(a, '');
  const friend = await befriend(a, 'ともだち');
  await openChatFromList(a, 'ともだち');
  await say(a, 'けすぶん');
  await say(a, 'のこすぶん');
  await a.waitForTimeout(2000);
  const b = await u.context.newPage();
  b.on('pageerror', (e) => console.log('    page error:', e.message));
  b.setDefaultTimeout(20000);
  await b.goto(ORIGIN + '/');
  await waitOpen(b);
  await openChatFromList(b, 'ともだち');
  Object.assign(u, { me, relay: () => relay });
  return { u, a, b, friend };
}

async function remove(page, words) {
  await page.getByText(words, { exact: true }).locator('visible=true').last().click({ button: 'right' });
  await button(page, '削除').last().click();
  await page.getByText('この端末から削除', { exact: true }).click();
  await page.waitForTimeout(500);
}

/** 開いているトークの吹き出しに、この文があるか（友だちの一覧の抜粋は数えない）。 */
const shows = async (page, words) =>
  (await page.getByText(words, { exact: true }).evaluateAll((els) => els.filter((el) => el.closest('[data-testid="chat-list"]') && el.getClientRects().length).length)) > 0;

async function goneIn(page, words, ms = 8000) {
  for (let i = 0; i < ms / 500 && (await shows(page, words)); i++) await page.waitForTimeout(500);
  assert(!(await shows(page, words)), `ほかのタブに残る：${words}（画面：${await screen(page)}）`);
}

/** 片方のタブで1件を消すと、ほかのタブの画面からも消える。 */
async function deletedReachesOtherTab(browser) {
  const { a, b } = await twoTabs(browser);
  assert((await shows(b, 'けすぶん')) && (await shows(b, 'のこすぶん')), '準備：ほかのタブに文が出ていない');
  await remove(a, 'けすぶん');
  assert(!(await shows(a, 'けすぶん')), '準備：消せていない');
  await goneIn(b, 'けすぶん');
  assert(await shows(b, 'のこすぶん'), '消していない文が消えた');
}

/** 知らせを聞いていないタブで別の1件を消しても、先に消した分の記録は残る。 */
async function deletionsAdded(browser) {
  const { a, b } = await twoTabs(browser);
  await a.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {}));
  await remove(a, 'けすぶん');
  await a.waitForTimeout(1000);
  await remove(b, 'のこすぶん');
  await b.waitForTimeout(1500);
  await a.close();
  await b.reload();
  await waitOpen(b).catch(() => {});
  if (!(await b.getByPlaceholder('メッセージ').isVisible().catch(() => false))) await openChatFromList(b, 'ともだち');
  await b.waitForTimeout(2000);
  assert(!(await shows(b, 'けすぶん')) && !(await shows(b, 'のこすぶん')), `消した文が戻った（画面：${await screen(b)}）`);
}

/** 引っ越しの知らせ（src/lib/move.ts の signMove と同じ形）。 */
function moveNotice(oldSecret, newSecret, at) {
  const tags = [['old', getPublicKey(oldSecret)], ['new', getPublicKey(newSecret)]];
  const half = (sk) => finalizeEvent({ kind: 10107, created_at: at, tags, content: 'tegami-move' }, sk);
  return JSON.stringify({ v: 1, o: half(oldSecret), n: half(newSecret) });
}

/** 友だちの引っ越しを片方のタブで受け入れると、ほかのタブの友だちと文も新しい鍵になる。 */
async function moveReachesOtherTab(browser) {
  const { u, a, b, friend } = await twoTabs(browser);
  const next = generateSecretKey();
  const nextHex = getPublicKey(next);
  const at = Math.floor(Date.now() / 1000);
  const rumor = nip59.createRumor({ kind: 10107, content: moveNotice(friend.secret, next, at), tags: [['p', u.me]], created_at: at }, friend.secret);
  u.relay().send(JSON.stringify(['EVENT', nip59.createWrap(nip59.createSeal(rumor, friend.secret, u.me), u.me)]));
  await button(a, '切り替える').click();
  await b.waitForFunction(() => !document.body.innerText.includes('引っ越したと知らせています'), null, { timeout: 8000 }).catch(async () => assert(false, `ほかのタブに引っ越しの確認が残る（画面：${await screen(b)}）`));
  // ほかのタブで何か保存しても、友だちは新しい鍵のまま。
  await b.goto(`${ORIGIN}/chat/${nextHex}`);
  await waitOpen(b).catch(() => {});
  await waitText(b, 'のこすぶん');
  await say(b, 'あとのぶん');
  await b.reload();
  await waitText(b, 'のこすぶん');
}

/** 知らせを聞いていないタブが古い行を保存しても、削除したトークの文は戻らない。 */
async function clearedStaysCleared(browser) {
  const { a, b } = await twoTabs(browser);
  await a.evaluate(() => (BroadcastChannel.prototype.postMessage = () => {}));
  await a.goto(`${ORIGIN}${new URL(a.url()).pathname}/info`);
  await button(a, 'トークを削除').click();
  await button(a, '削除').last().click();
  await a.waitForTimeout(2000);
  await a.close();
  await say(b, 'あとのぶん');
  await b.waitForTimeout(1500);
  await b.reload();
  await waitOpen(b).catch(() => {});
  await waitText(b, 'あとのぶん');
  await b.waitForTimeout(2000);
  assert(!(await shows(b, 'けすぶん')) && !(await shows(b, 'のこすぶん')), `削除したトークの文が戻った（画面：${await screen(b)}）`);
}

// ---------- 実行 ----------

async function main() {
  assert(CHROME, 'Google Chrome が見つからない。CHROME_PATH を指定する');
  for (const port of [RELAY_PORT, WEB_PORT]) assert(await portFree(port), `番地 ${port} は使われている。RELAY_PORT と WEB_PORT で変える`);
  if (!process.argv.includes('--skip-build')) await build();
  assert(existsSync(join(DIST, 'index.html')), '書き出しが無い。--skip-build を外す');
  let server;
  let browser;
  try {
    await startRelay();
    server = await serve();
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: !process.env.HEADED,
      // localhost 以外の名前は引けない（本番へは通信しない）。
      args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
    });
    await test('1', '追加したアカウントをほかのタブでログアウトすると、このタブも閉じて読み直し、記録は戻らない', () => removedElsewhere(browser, 'added'));
    await test('1b', '最後の1つ（最初のアカウント）でも同じ', () => removedElsewhere(browser, 'first'));
    await test('2', '開いていないアカウントのログアウトは、一覧だけを変える', () => otherRemoved(browser));
    await test('3', '追加の途中のタブは、ほかのタブの一覧の変化で壊れない', () => addingSurvives(browser));
    await test('3b', '鍵が残っているのに一覧から消えた時は、消さず、読み直さない', () => staleListKeeps(browser));
    await test('4', '記録が読めない時は失敗の画面を出し、何も書かず、「もう一度」で開く', () => unreadableAtStart(browser));
    await test('4b', 'ロックの解除でも、読めない時は何も書かず、もう一度押せる', () => unreadableAtUnlock(browser));
    await test('5', '端末の鍵が読めない時は失敗の画面を出し、直ると元の履歴で開く', () => unreadableKey(browser));
    await test('6', '失敗の画面から、この端末のほかのアカウントを開ける', () => otherFromFailure(browser));
    await test('7', '作る時に記録が読めなければ、パスキーを作らずに言葉を出す', () => unreadableAtCreate(browser));
    await test('7b', '「パスキーを使わずに始める」の失敗も画面に出る', () => unreadableWithoutPasskey(browser));
    await test('8', '作るのをキャンセルしても、前の形の記録は動かない', () => cancelledCreate(browser));
    await test('8b', '復旧でパスキーを作らなければ、記録は開いたままにならない', () => cancelledRecovery(browser));
    await test('8c', '復旧の時に記録が読めなければ、パスキーを作らない', () => unreadableRecovery(browser));
    await test('8d', '端末の鍵が読めない時、「パスキーを使わずに始める」は何も残さない', () => unreadableKeyWithoutPasskey(browser));
    await test('8e', '開けない端末の記録があっても、前の形の鍵があればその鍵で開く', () => staleDeviceRecord(browser));
    await test('11', '鍵が保存できなければ、控えていないコードを残さない', () => failedCreate(browser));
    await test('11b', '復旧コードで戻す途中で保存に失敗しても、やり直せば復旧の設定が残る', () => restoreRetried(browser));
    await test('11c', 'パスキーを使わない場合も同じ', () => restoreRetriedWithoutPasskey(browser));
    await test('12', '「アカウントを作成」を2回押しても、パスキーは1回だけ作る', () => createdTwice(browser));
    await test('13', '新しいアカウントの保存をやり直しても、前の形の記録が失われない', () => plainThenRetry(browser));
    await test('10', '片方のタブだけにある受信済みの文は、そのタブの送信の後も残る', () => onlyOneTabHasIt(browser));
    await test('16', '復旧コードの確認が返らなければ時間切れで失敗になり、ボタンが戻る', () => restoreNeverAnswers(browser));
    await test('18', '復旧で通信に失敗した時は、コードの誤りと言わない', () => relayTroubleIsNotAWrongCode(browser));
    await test('19', 'パスキーのログインで答えが返らなければ時間切れになり、ボタンが戻る', () => wrapNeverAnswers(browser));
    await test('20', '保存先を開く間に別のタブがアカウントを作ったら、「パスキーを使わずに始める」は何も書かない', () => madeElsewhereWhileOpening(browser));
    await test('9', '「パスキーを使わずに始める」を2回押しても、1回だけ始まる', () => pressedTwice(browser));
    await test('14', 'パスキーのログインに失敗した画面で別のアカウントを受け取っても、戻した鍵の控えは変わらない', () => restoredKeysStay(browser));
    await test('15', 'ロック画面の「復旧する」を2回押しても、パスキーは1回だけ作る', () => restorePressedTwice(browser));
    await test('22', '知らせより先に保存しても、取り消した文は送らない', () => savedBeforeWord(browser));
    await test('23', '片方で取り消した友だちAIの依頼は、もう片方で許可しても送り直さない', () => cancelledAiAsk(browser));
    await test('24', '終わらない写真の送信は、「再送する」で打ち切って始め直す', () => hungUpload(browser));
    await test('25', '端末に書けない間に送った文は、書けるようになったら、ほかのタブに知らせる', () => toldOnceStored(browser));
    await test('26', '待っている送信は、読み出しが一度失敗しても書き戻し、閉じても消えない', () => writtenOnceReadable(browser));
    await test('27', '片方のタブで1件を消すと、ほかのタブからも消える', () => deletedReachesOtherTab(browser));
    await test('28', '知らせを聞いていないタブで消しても、先に消した分は戻らない', () => deletionsAdded(browser));
    await test('29', '友だちの引っ越しの受け入れは、ほかのタブにも届く', () => moveReachesOtherTab(browser));
    await test('30', '削除したトークの文は、知らせを聞いていないタブが保存しても戻らない', () => clearedStaysCleared(browser));
    await test('17', '別のタブが知らせずに取り消した文は、自動では送らない', () => cancelledWithoutWord(browser));
    await test('17b', '別のタブが取り消した文は、知らせが届かなくても両方のタブから消えて送らない', () => cancelledInBoth(browser));
    await test('21', '保存し損ねた文を待っている間に閉じても「未送信」で残り、選べば1通だけ届く', () => closedWhileWaiting(browser));
  } finally {
    await browser?.close();
    server?.closeAllConnections?.();
    server?.close();
    relay?.kill();
  }
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed || !results.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  relay?.kill();
  process.exit(1);
});
