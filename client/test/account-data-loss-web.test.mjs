// 履歴と鍵が失われる3件の不具合を、実際のブラウザで確かめる試験。
//   1. 写真などを送る途中でアカウントを切り替えると、前のアカウントのデータが次のアカウントに保存される
//   2. アカウントの追加をキャンセルした後も続きが動き、元のアカウントの鍵を上書きする
//   3. 引っ越しで履歴を写せなくても、古いアカウントが消える
// どの場合も「直した後のあるべき動き」を確かめる。
//
// 使い方：node test/account-data-loss-web.test.mjs [--skip-build] [--only=1,3b]
//   --only は場合の番号の前方一致（1 は 1 から 1e、3 は 3a から 3h）。
//   番地は RELAY_PORT（既定 7481）と WEB_PORT（既定 7482）で変える。書き出しに番地が焼き込まれるので、
//   変えた時は書き出し直す。手元のリレー（dev/relay.mjs、保存はメモリの中だけ）を毎回新しく起動する。
//   localhost 以外の名前は引けないようにした Chrome を使う。Google Chrome が要る（CHROME_PATH で変えられる）。

import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { extname, join, resolve } from 'node:path';
import * as nip17 from 'nostr-tools/nip17';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { chromium } from 'playwright-core';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7481);
const WEB_PORT = Number(process.env.WEB_PORT || 7482);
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
// ページの中の処理を、試験の側から遅くしたり失敗させたりする口。印（window.__…）が立つまで何も変えない。
const FAULTS = () => {
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  const bitmap = window.createImageBitmap.bind(window);
  window.createImageBitmap = async (...a) => {
    if (window.__slowShrink) await later(window.__slowShrink);
    return bitmap(...a);
  };
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  crypto.subtle.encrypt = async (alg, key, data) => {
    // 端末の鍵で秘密鍵（32バイト）を包む所だけを遅くする。
    if (window.__slowVault && data?.byteLength === 32) await later(window.__slowVault);
    return encrypt(alg, key, data);
  };
  // この端末の保存がいっぱい：印に書いた名前の書き込みだけを失敗させる。
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === window.localStorage && window.sessionStorage.getItem('fullKey') === key) throw new DOMException('full', 'QuotaExceededError');
    return setItem.call(this, key, value);
  };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    // 追加したアカウントのメッセージの保存だけを失敗させる（最初のアカウントは "tegami." なので当たらない）。
    if (window.__breakPut && typeof key === 'string' && /^tegami@[0-9a-z]+\.messages$/.test(key)) {
      window.__broke = (window.__broke || 0) + 1;
      throw new DOMException('full', 'QuotaExceededError');
    }
    return put.call(this, value, key);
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

/** 開いているアカウントの保存の中身（暗号化した記録の、開いた写し）。 */
async function kept(page, prefix) {
  await page.evaluate(() => __tegamiStore.flush());
  return page.evaluate((prefix) => {
    const raw = __tegamiStore.getItem(prefix + 'messages');
    const box = __tegamiStore.getItem(prefix + 'outbox');
    const messages = JSON.parse(raw || '[]');
    return {
      size: raw ? raw.length : 0,
      ids: messages.map((m) => m.id),
      texts: messages.map((m) => (m.text || '').slice(0, 20)),
      files: messages.filter((m) => m.file).map((m) => ({ id: m.id, type: m.file.type, pending: m.pending ?? null })),
      pending: messages.filter((m) => m.pending).length,
      outbox: JSON.parse(box || '[]').map((o) => o.id),
    };
  }, prefix);
}
const describe = (s) => `保存 ${s.size} 文字、${s.ids.length} 件（写真など ${s.files.length} 件）、outbox ${s.outbox.length} 件`;

/** 送る物が残っていない状態まで待つ。 */
async function settle(page, prefix) {
  await page.waitForFunction(
    (prefix) => {
      const m = JSON.parse(__tegamiStore.getItem(prefix + 'messages') || '[]');
      const o = JSON.parse(__tegamiStore.getItem(prefix + 'outbox') || '[]');
      return m.length > 0 && !m.some((x) => x.pending) && !o.length;
    },
    prefix,
    { timeout: 20000 },
  );
}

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

async function pickPhoto(page) {
  const png = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 240;
      const g = c.getContext('2d');
      g.fillStyle = '#2a7';
      g.fillRect(0, 0, 320, 240);
      g.fillStyle = '#fc3';
      g.fillRect(60, 60, 120, 90);
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  const chooser = page.waitForEvent('filechooser');
  await button(page, '写真').click();
  await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
}

/** この鍵に届いた封筒を開いて、中の rumor を返す。 */
async function inbox(secret) {
  const me = getPublicKey(secret);
  const wraps = await new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
    const got = [];
    const timer = setTimeout(() => (ws.close(), fail(new Error('リレーが答えない'))), 5000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m[0] === 'AUTH') {
        const auth = finalizeEvent(
          { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' },
          secret,
        );
        ws.send(JSON.stringify(['AUTH', auth]));
      } else if (m[0] === 'OK') ws.send(JSON.stringify(['REQ', 'in', { kinds: [1059], '#p': [me] }]));
      else if (m[0] === 'EVENT') got.push(m[2]);
      else if (m[0] === 'EOSE') {
        clearTimeout(timer);
        ws.close();
        ok(got);
      }
    });
  });
  return wraps.flatMap((w) => {
    try {
      return [nip59.unwrapEvent(w, secret)];
    } catch {
      return [];
    }
  });
}
const photosAt = async (friend) => (await inbox(friend.secret)).filter((r) => r.kind === 15);

/** 鍵だけの友だちから、この公開鍵へ手紙を1通送る。 */
async function sendFrom(friend, to, words) {
  await publishFrom(friend, nip17.wrapEvent(friend.secret, { publicKey: to }, words));
}

async function publishFrom(friend, wrap) {
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: friend.hex }) });
  await new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
    const timer = setTimeout(() => (ws.close(), fail(new Error('リレーが答えない'))), 5000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m[0] === 'AUTH') {
        const auth = finalizeEvent(
          { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' },
          friend.secret,
        );
        ws.send(JSON.stringify(['AUTH', auth]));
      } else if (m[0] === 'OK' && m[1] !== wrap.id) ws.send(JSON.stringify(['EVENT', wrap]));
      else if (m[0] === 'OK') {
        clearTimeout(timer);
        ws.close();
        m[2] ? ok() : fail(new Error(`送れない：${m[3]}`));
      }
    });
  });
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

/** アドレスの判定が合う依頼を遅らせる。seen は来た回数。 */
async function delay(context, match, method, ms) {
  const seen = { count: 0, done: 0 };
  await context.route(match, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    seen.count++;
    await sleep(ms);
    await route.continue().catch(() => {});
    seen.done++;
  });
  return seen;
}

// ---------- 場合 ----------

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

// ----- 1. 送っている途中の切り替え -----

async function switchWhileSending(browser, during) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  const hexA = await nameSelf(p, 'テストA');
  const friendA = await befriend(p, 'ともだちC');
  await say(p, 'Aの元の手紙');
  const first = (await index(p)).current;
  await settle(p, 'tegami.');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await startAdding(p);
  await createPlain(p);
  const hexB = await nameSelf(p, 'テストB');
  await befriend(p, 'ともだちD');
  await say(p, 'Bの元の手紙');
  const idB = (await index(p)).current;
  const B = `tegami@${idB}.`;
  assert(idB !== first && hexA !== hexB, '準備：2つ目のアカウントができていない');
  await settle(p, B);
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await switchTo(p, 'テストA');
  await openChatFromList(p, 'ともだちC');
  const aBefore = await kept(p, 'tegami.');

  let upload;
  if (during === 'upload') upload = await delay(u.context, `${RELAY}/upload`, 'PUT', 8000);
  else {
    upload = await delay(u.context, `${RELAY}/upload`, 'PUT', 500);
    await p.evaluate(() => (window.__slowShrink = 5000));
  }
  await pickPhoto(p);
  // 遅い端末では、上げ始めまでに500ミリ秒を超えて掛かる。決まった時間ではなく、来るまで待つ。
  if (during === 'upload') for (let i = 0; i < 100 && !upload.count; i++) await sleep(100);
  else await p.waitForTimeout(500);
  if (during === 'upload') assert(upload.count === 1, `準備：写真の上げ始めが来ていない（${upload.count} 回）`);
  else assert(upload.count === 0, '準備：縮小の途中ではなく、もう上げ始めている');
  await switchTo(p, 'テストB');
  await p.evaluate(() => (window.__slowShrink = 0));
  // 切り替えた直後の、B の元の保存。
  const bBefore = await kept(p, B);
  assert(upload.done === 0, '準備：切り替える前に上げ終わった');
  // 縮小の途中で切り替えた写真は、A を開き直すまで上げなくてもよい。古い作りが上げ終わる時間だけ待つ。
  for (let i = 0; i < 120 && upload.done === 0; i++) await sleep(100);
  if (during === 'upload') assert(upload.done >= 1, '準備：上げ終わらない');
  await p.waitForTimeout(4000);
  const bAfter = await kept(p, B);
  const problems = [];
  const same = (x, y) => JSON.stringify([...x].sort()) === JSON.stringify([...y].sort());
  const who = `A=${short(hexA)} B=${short(hexB)}`;
  if (!same(bBefore.ids, bAfter.ids))
    problems.push(`B(${short(hexB)}) の messages が変わった：前は ${describe(bBefore)}、後は ${describe(bAfter)}。増えた本文 ${JSON.stringify(bAfter.texts.filter((_, i) => !bBefore.ids.includes(bAfter.ids[i])))}（${who}）`);
  if (!same(bBefore.outbox, bAfter.outbox)) problems.push(`B の outbox が変わった：${bBefore.outbox.length} 件から ${bAfter.outbox.length} 件`);

  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  await p.waitForTimeout(1500);
  const bReopened = await kept(p, B);
  const lost = bBefore.ids.filter((id) => !bReopened.ids.includes(id));
  const extra = bReopened.ids.filter((id) => !bBefore.ids.includes(id));
  if (lost.length || extra.length) problems.push(`B を開き直すと元の履歴から ${lost.length} 件消え、${extra.length} 件増えた（${describe(bReopened)}）`);
  const shown = await text(p);
  if (shown.includes('ともだちC') || shown.includes('Aの元の手紙')) problems.push('B の画面に A のトークが出る');

  await switchTo(p, 'テストA');
  for (let i = 0; i < 300 && !(await photosAt(friendA)).length; i++) await sleep(100);
  await p.waitForTimeout(3000);
  const aAfter = await kept(p, 'tegami.');
  const photos = await photosAt(friendA);
  const missing = aBefore.ids.filter((id) => !aAfter.ids.includes(id));
  if (missing.length) problems.push(`A の元の履歴が ${missing.length} 件消えた`);
  if (aAfter.files.length !== 1) problems.push(`A(${short(hexA)}) を開き直すと写真の吹き出しが ${aAfter.files.length} 件（1件のはず）。${describe(aAfter)}`);
  if (photos.length !== 1)
    problems.push(`相手に届いた写真の封筒が ${photos.length} 通（1通のはず。番号は ${new Set(photos.map((r) => r.id)).size} 種類、差出人 ${photos.map((r) => short(r.pubkey)).join(',') || 'なし'}）`);
  if (aAfter.files.length === 1 && photos.length >= 1) {
    if (aAfter.files[0].id !== photos[0].id) problems.push('A の写真の番号と、届いた写真の番号が違う');
    if (aAfter.files[0].pending || aAfter.outbox.length) problems.push(`A の写真が送信中のまま（pending=${aAfter.files[0].pending}、outbox ${aAfter.outbox.length} 件）`);
    await openChatFromList(p, 'ともだちC');
    if (!(await p.locator('img[alt="写真"]').first().waitFor({ timeout: 10000 }).then(() => true, () => false))) problems.push('A のトークに写真が表示されない');
  }
  assert(!problems.length, problems.join('\n'));
}

/**
 * 同じアカウントを2つのタブで開き、1つ目が写真を上げている間に2つ目を開く。
 * closeFirst では、上げ終わる前に1つ目を閉じる（2つ目が引き継いで送る）。
 */
async function twoTabs(browser, closeFirst) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  await nameSelf(p, 'テストA');
  const friend = await befriend(p, 'ともだちC');
  await say(p, '元の手紙');
  await settle(p, 'tegami.');
  const upload = await delay(u.context, `${RELAY}/upload`, 'PUT', 8000);
  await pickPhoto(p);
  for (let i = 0; i < 100 && !upload.count; i++) await sleep(100);
  assert(upload.count === 1, `準備：写真の上げ始めが来ていない（${upload.count} 回）`);
  await p.waitForTimeout(500);

  const q = await u.context.newPage();
  q.on('pageerror', (e) => console.log('    page error:', e.message));
  q.setDefaultTimeout(20000);
  await q.goto(ORIGIN + '/');
  await unlockIfAsked(q);
  await openChatFromList(q, 'ともだちC');
  assert(upload.done === 0, '準備：2つ目を開く前に上げ終わった');
  if (closeFirst) await p.close();

  for (let i = 0; i < 300 && !(await photosAt(friend)).length; i++) await sleep(100);
  // 2つ目が上げ直していれば、遅らせた分の後にもう1通届く。
  await q.waitForTimeout(12000);
  const photos = await photosAt(friend);
  const problems = [];
  if (photos.length !== 1) problems.push(`相手に届いた写真の封筒が ${photos.length} 通（1通のはず。番号は ${new Set(photos.map((r) => r.id)).size} 種類、上げた回数 ${upload.count}）`);
  if (!closeFirst && upload.count !== 1) problems.push(`写真を ${upload.count} 回上げた（1回のはず）`);
  const bubbles = await q.locator('img[alt="写真"]').count();
  if (bubbles !== 1) problems.push(`2つ目のタブの写真の吹き出しが ${bubbles} 件（1件のはず）`);
  const last = closeFirst ? q : p;
  await last.goto(ORIGIN + '/');
  await unlockIfAsked(last);
  await last.waitForTimeout(1500);
  const after = await kept(last, 'tegami.');
  if (after.files.length !== 1 || after.files[0].pending || after.outbox.length || after.files[0].id !== photos[0]?.id)
    problems.push(`開き直した後の写真が正しくない：${describe(after)}、pending=${after.files[0]?.pending}、outbox ${after.outbox.length} 件`);
  assert(!problems.length, problems.join('\n'));
}

// ----- 2. 追加のキャンセル -----

const RAW = ['tegami.vault', 'tegami.device', 'tegami.account'];
const rawKeys = (page) => page.evaluate((names) => names.map((n) => localStorage.getItem(n)), RAW);
const rawText = (v) => v.map((x, i) => `${RAW[i].slice(7)}=${x === null ? 'なし' : `${x.length} 文字 ${x.slice(-12)}`}`).join(' ');

async function cancelPasskeyLogin(browser) {
  const u = await newUser(browser, { prf: true });
  const p = u.page;
  const creds = async () => (await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.authenticatorId })).credentials;
  const wraps = async () => (await (await fetch(`${RELAY}/_wraps`)).json()).map((w) => w.pubkey);
  const before = (await wraps()).length;
  const waitWraps = async (n) => {
    for (let i = 0; i < 150 && (await wraps()).length < n; i++) await sleep(100);
    assert((await wraps()).length >= n, `準備：包んだ復旧コードがリレーに無い（${(await wraps()).length - before} 件）`);
  };
  await button(p, 'アカウントを作成').click();
  await waitOpen(p);
  await waitWraps(before + 1);
  const credA = (await creds())[0];
  const hexA = await nameSelf(p, 'テストA');
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await startAdding(p);
  await button(p, 'アカウントを作成').click();
  await waitOpen(p);
  await waitWraps(before + 2);
  const hexB = await nameSelf(p, 'テストB');
  const credB = (await creds()).find((c) => c.credentialId !== credA.credentialId);
  assert(hexA !== hexB && credB && (await creds()).length === 2, '準備：パスキーのアカウントが2つにならない');
  await p.goto(ORIGIN + '/settings/account');
  await p.waitForFunction(() => /ロックを解除|ログアウト/.test(document.body.innerText));
  const lock = p.getByRole('button', { name: 'ロックを解除', exact: true });
  if (await lock.isVisible().catch(() => false)) await lock.click();
  await button(p, 'ログアウト').click();
  await p.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
  await p.waitForFunction(() => JSON.parse(localStorage.getItem('tegami.accounts')).list.length === 1, null, { timeout: 15000 });
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  const raw = await rawKeys(p);
  assert(raw[0], '準備：A の vault が無い');

  // どのパスキーでも選べるログインの時に、使う人が B のパスキーを選んだことにする。
  // （A を認証器から外して戻す形は使えない。PRF の秘密の値が戻らず、A のロックを解除できなくなる。）
  await p.evaluate((id) => {
    const raw = Uint8Array.from(atob(id), (c) => c.charCodeAt(0));
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (o) =>
      get(o?.publicKey && !o.publicKey.allowCredentials?.length ? { ...o, publicKey: { ...o.publicKey, allowCredentials: [{ type: 'public-key', id: raw }] } } : o);
  }, credB.credentialId);
  const wrapGet = await delay(u.context, `${RELAY}/wrap/**`, 'GET', 5000);
  const backupGet = await delay(u.context, `${RELAY}/backup/**`, 'GET', 5000);
  await startAdding(p);
  await button(p, 'パスキーでログイン').click();
  await p.waitForTimeout(800);
  assert(wrapGet.count === 1, `準備：GET /wrap/ が来ていない（画面：${await screen(p)}）`);
  await button(p, 'キャンセル').click();
  await p.waitForTimeout(16000);
  const after = await rawKeys(p);
  const atWait = `GET /wrap/ ${wrapGet.done} 回、GET /backup/ ${backupGet.done} 回`;
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  const opened = await nameSelf(p, null);
  const problems = [];
  if (JSON.stringify(raw) !== JSON.stringify(after)) problems.push(`キャンセルの後に A の場所の鍵が書き換わった（${atWait}）\n前：${rawText(raw)}\n後：${rawText(after)}`);
  if (opened !== hexA) problems.push(`開き直すと公開鍵 ${short(opened)} で開く（A は ${short(hexA)}、キャンセルした B は ${short(hexB)}）`);
  assert(!problems.length, problems.join('\n'));
}

async function cancelPlainCreate(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  const hexA = await nameSelf(p, 'テストA');
  await p.goto(ORIGIN + '/');
  await waitOpen(p);
  const raw = await rawKeys(p);
  assert(raw[1], '準備：A の device が無い');
  await startAdding(p);
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').waitFor();
  await p.evaluate(() => (window.__slowVault = 5000));
  await button(p, 'パスキーを使わずに始める').click();
  await p.waitForTimeout(500);
  await button(p, 'キャンセル').click();
  await p.evaluate(() => (window.__slowVault = 0));
  await p.waitForTimeout(8000);
  const after = await rawKeys(p);
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  const opened = await nameSelf(p, null);
  const problems = [];
  if (JSON.stringify(raw) !== JSON.stringify(after)) problems.push(`キャンセルの後に A の場所の鍵が書き換わった\n前：${rawText(raw)}\n後：${rawText(after)}`);
  if (opened !== hexA) problems.push(`開き直すと公開鍵 ${short(opened)} で開く（A は ${short(hexA)}）`);
  assert(!problems.length, problems.join('\n'));
}

// ----- 4. 端末の保存がいっぱい -----

/** 前の形（秘密鍵がそのまま）のアカウントを端末の鍵へ移す時に保存できなくても、鍵は残り、後で移せる。 */
async function fullWhileMigrating(browser) {
  const u = await newUser(browser);
  const p = u.page;
  const secretHex = Buffer.from(generateSecretKey()).toString('hex');
  await p.evaluate((secretHex) => {
    localStorage.setItem('tegami.account', JSON.stringify({ secretHex }));
    sessionStorage.setItem('fullKey', 'tegami.device');
  }, secretHex);
  await p.reload();
  await waitOpen(p);
  const full = await p.evaluate(() => [localStorage.getItem('tegami.account') != null, localStorage.getItem('tegami.device') != null]);
  assert(full[0], `保存できなかったのに、前の鍵が消えた（account=${full[0]} device=${full[1]}）`);
  await p.evaluate(() => sessionStorage.removeItem('fullKey'));
  await p.reload();
  await waitOpen(p);
  const moved = await p.evaluate(() => [localStorage.getItem('tegami.account') != null, localStorage.getItem('tegami.device') != null]);
  assert(!moved[0] && moved[1], `空いた後も端末の鍵へ移らない（account=${moved[0]} device=${moved[1]}）`);
}

/** 新しいアカウントの鍵が保存できなければ、開かずに失敗を出す。 */
async function fullWhileCreating(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await p.evaluate(() => sessionStorage.setItem('fullKey', 'tegami.device'));
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').click();
  await p.waitForTimeout(3000);
  const t = await text(p);
  const stored = await p.evaluate(() => localStorage.getItem('tegami.device') != null);
  assert(!stored, '準備：鍵が保存できている');
  assert(t.includes('パスキーを使わずに始める'), `鍵が保存できていないのに、アカウントが開いた（画面：${await screen(p)}）`);
}

// ----- 3. 引っ越し -----

/** 引っ越し元：友だちが1人、手紙が1通と写真が1枚。 */
async function mover(browser) {
  const u = await newUser(browser);
  const p = u.page;
  await createPlain(p);
  u.hex = await nameSelf(p, 'テストA');
  u.friend = await befriend(p, 'ともだちC');
  await say(p, 'ひっこし前の手紙');
  await pickPhoto(p);
  await p.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });
  await settle(p, 'tegami.');
  u.oldId = (await index(p)).current;
  u.old = await kept(p, 'tegami.');
  assert(u.old.ids.length === 2 && u.old.files.length === 1, `準備：引っ越し元の履歴が2件にならない（${describe(u.old)}）`);
  return u;
}

/** 古いアカウントから引っ越しを始め、新しいアカウントが開くまで進める。 */
async function move(u, beforeStart = async () => {}, beforeOpen = async () => {}) {
  const p = u.page;
  await p.goto(ORIGIN + '/settings/account');
  await waitText(p, '新しいアカウントに引っ越す');
  await beforeStart();
  await button(p, '新しいアカウントに引っ越す').click();
  await p.getByTestId('dialog').getByRole('button', { name: '引っ越す', exact: true }).click();
  await waitText(p, '新しいアカウントに引っ越します', 60000);
  await beforeOpen();
  await button(p, 'この端末で使う').click();
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
  const i = await index(p);
  u.newId = i.current;
  assert(u.newId !== u.oldId, '準備：新しいアカウントが開いていない');
}

const relayDeleted = async (hex) => (await (await fetch(`${RELAY}/_deleted`)).json()).includes(hex);
const deviceHas = (p, id) => p.evaluate((id) => JSON.parse(localStorage.getItem('tegami.accounts')).list.some((a) => a.id === id), id);
const FAILED_TEXT = '引っ越しが終わっていません';

/** 引っ越しが終わる（古いアカウントが端末から消える）か、失敗の知らせが出るまで待つ。 */
async function moveOutcome(u, ms) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (!(await deviceHas(u.page, u.oldId))) break;
    if ((await text(u.page)).includes(FAILED_TEXT)) break;
    await sleep(300);
  }
  // 直す前は、古いアカウントを消した後に履歴を取りに行くので、少し待つ。
  await sleep(6000);
}

/** 移した先の保存と、古いアカウントの残り方。 */
async function moveState(u) {
  const p = u.page;
  const now = await kept(p, `tegami@${u.newId}.`);
  const missing = u.old.ids.filter((id) => !now.ids.includes(id));
  const extra = now.ids.filter((id) => !u.old.ids.includes(id));
  const deleted = await relayDeleted(u.hex);
  const onDevice = await deviceHas(p, u.oldId);
  const i = await index(p);
  const newHex = i.list.find((a) => a.id === u.newId)?.pubkey;
  return { now, missing, extra, deleted, onDevice, newHex, list: i.list.length };
}
const stateText = (u, s) =>
  `古い ${short(u.hex)}：${u.old.ids.length} 件（保存 ${u.old.size} 文字）、リレーでは${s.deleted ? '削除済み' : '残っている'}、端末では${s.onDevice ? '残っている' : '消えた'}。` +
  `新しい ${short(s.newHex)}：${s.now.ids.length} 件（保存 ${s.now.size} 文字）。写っていない番号 ${s.missing.length} 件、余分な番号 ${s.extra.length} 件`;

/** 「履歴が全部写っている」か「古いアカウントがリレーにも端末にも残っている」。 */
function assertNothingLost(u, s) {
  const allThere = !s.missing.length && !s.extra.length;
  const oldKept = !s.deleted && s.onDevice;
  assert(allThere || oldKept, `履歴が写らないまま古いアカウントが消えた。${stateText(u, s)}`);
  assert(!s.extra.length, `新しいアカウントに余分な番号がある。${stateText(u, s)}`);
}

/** 端末で読み直しても同じ番号が残っていること（保存に書けていること）。失敗の知らせが出ている間は読み直さない。 */
async function assertPersisted(u, s) {
  if (s.missing.length || (await text(u.page)).includes(FAILED_TEXT)) return;
  await u.page.goto(ORIGIN + '/');
  await unlockIfAsked(u.page);
  await u.page.waitForTimeout(1000);
  const again = await moveState(u);
  assert(!again.missing.length, `読み直すと履歴が減った。${stateText(u, again)}`);
}

async function moveNormal(browser) {
  const u = await mover(browser);
  await move(u);
  await moveOutcome(u, 40000);
  const s = await moveState(u);
  assert(!s.missing.length && !s.extra.length, `履歴が全部写っていない。${stateText(u, s)}`);
  assert(s.deleted && !s.onDevice && s.list === 1, `古いアカウントが消えていない。${stateText(u, s)}`);
  assert(s.now.files.length === 1, `写真の吹き出しが写っていない。${stateText(u, s)}`);
  await assertPersisted(u, s);
}

/** 開いているトークで自分のスタンプを1つ作り、一覧の中の1件を返す。 */
async function makeStamp(page) {
  const png = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 400;
      const g = c.getContext('2d');
      g.fillStyle = '#b5452f';
      g.fillRect(40, 40, 320, 320);
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  await button(page, 'スタンプ').click();
  const chooser = page.waitForEvent('filechooser');
  await button(page, 'スタンプを作る').click();
  await (await chooser).setFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: png });
  await page.getByTestId('stamp-item').first().waitFor({ timeout: 15000 });
}

const stampsOf = (page, prefix) => page.evaluate((prefix) => JSON.parse(__tegamiStore.getItem(`${prefix}stamps`) ?? '[]'), prefix);

/** この端末にあるスタンプの写しを消し、消した件数を返す。 */
const forgetStampCopy = (page, sha) =>
  page.evaluate(
    (sha) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('tegami-files', 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const d = open.result;
          const tx = d.transaction('files', 'readwrite');
          let n = 0;
          const cursor = tx.objectStore('files').openKeyCursor();
          cursor.onsuccess = () => {
            const c = cursor.result;
            if (!c) return;
            if (String(c.key).endsWith(`stamp:${sha}`)) (tx.objectStore('files').delete(c.key), n++);
            c.continue();
          };
          tx.oncomplete = () => (d.close(), resolve(n));
          tx.onerror = () => reject(tx.error);
        };
      }),
    sha,
  );

/** 置き場の上の実物を取り、そのスタンプの鍵で画像として開けること。 */
async function assertStampOpens(stamp) {
  const res = await fetch(stamp.url);
  assert(res.ok, `スタンプが置き場に無い（${res.status}）`);
  const key = await crypto.subtle.importKey('raw', Buffer.from(stamp.key, 'hex'), 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(stamp.nonce, 'hex') }, key, await res.arrayBuffer()));
  assert(plain[0] === 0x89 && plain[1] === 0x50, 'スタンプが画像として開けない');
}

// 引っ越しで通信が要るのは自分のスタンプだけ（写真は端末の中で写す）。
async function moveAborted(browser, what) {
  const u = await mover(browser);
  const p = u.page;
  await makeStamp(p);
  await settle(p, 'tegami.');
  const [stamp] = await stampsOf(p, 'tegami.');
  assert(stamp?.url.includes('/stamp/'), '準備：自分のスタンプが無い');
  const seen = { count: 0 };
  const match = what === 'upload' ? `${RELAY}/stamp` : new RegExp(`^${RELAY}/(stamp/)?[0-9a-f]{64}$`);
  const method = what === 'upload' ? 'PUT' : 'GET';
  const abort = (route) => {
    if (route.request().method() !== method) return route.fallback();
    seen.count++;
    return route.abort();
  };
  await move(u, async () => {
    if (what === 'download') assert((await forgetStampCopy(p, stamp.sha256)) >= 1, '準備：消すスタンプの写しが無い');
    await u.context.route(match, abort);
  });
  await moveOutcome(u, 40000);
  const s = await moveState(u);
  console.log(`        ${method} を中断した回数 ${seen.count}`);
  assert(seen.count >= 1, `準備：${method} を一度も中断していない`);
  assertNothingLost(u, s);
  assert(!s.missing.length, `中断した時点で履歴が写っていない。${stateText(u, s)}`);
  assert(!s.deleted && s.onDevice, `中断したのに古いアカウントが消えた。${stateText(u, s)}`);
  assert((await text(p)).includes(FAILED_TEXT), `「${FAILED_TEXT}」が出ない。${stateText(u, s)}`);

  await u.context.unroute(match, abort);
  await button(p, 'もう一度').click();
  for (let i = 0; i < 100 && (await deviceHas(p, u.oldId)); i++) await sleep(300);
  await sleep(2000);
  const done = await moveState(u);
  assert(!done.missing.length && !done.extra.length && done.deleted && !done.onDevice, `「もう一度」で写り切らない。${stateText(u, done)}`);
  const [moved] = await stampsOf(p, `tegami@${u.newId}.`);
  assert(moved && moved.sha256 !== stamp.sha256, '新しい鍵のスタンプになっていない');
  await assertStampOpens(moved);
  await assertPersisted(u, done);
}

async function moveLarge(browser) {
  const u = await mover(browser);
  const p = u.page;
  await p.evaluate(async () => {
    const list = JSON.parse(__tegamiStore.getItem('tegami.messages'));
    const base = list.find((m) => !m.file);
    const body = 'あ'.repeat(10) + 'x'.repeat(100_000 - 10);
    const more = Array.from({ length: 340 }, (_, i) => ({ ...base, id: i.toString(16).padStart(8, '0') + 'ab'.repeat(28), text: body, at: base.at - 1000 + i }));
    __tegamiStore.setItem('tegami.messages', JSON.stringify([...more, ...list].sort((a, b) => a.at - b.at)));
    await __tegamiStore.flush();
  });
  await p.goto(ORIGIN + '/settings/account');
  await waitText(p, '新しいアカウントに引っ越す');
  u.old = await kept(p, 'tegami.');
  assert(u.old.ids.length === 342 && u.old.size > 32 * 1024 * 1024, `準備：32MB を超える履歴にならない（${describe(u.old)}）`);
  await move(u);
  await moveOutcome(u, 90000);
  const s = await moveState(u);
  assertNothingLost(u, s);
  await assertPersisted(u, s);
}

async function moveSaveFails(browser) {
  const u = await mover(browser);
  const p = u.page;
  await move(u, () => p.evaluate(() => (window.__breakPut = true)));
  await moveOutcome(u, 30000);
  const s = await moveState(u);
  const shown = (await text(p)).includes(FAILED_TEXT);
  const broke = await p.evaluate(() => window.__broke || 0);
  const detail = `${stateText(u, s)}。保存を失敗させた回数 ${broke}、「${FAILED_TEXT}」は${shown ? '出ている' : '出ていない'}`;
  assert(!s.deleted && s.onDevice, `新しい保存に失敗したのに古いアカウントが消えた。${detail}`);
  assert(broke > 0, `準備：保存を失敗させる所を通っていない。${detail}`);
  assert(shown, `引っ越しが終わっていない知らせが出ない。${detail}`);
  await p.evaluate(() => (window.__breakPut = false));
  await button(p, 'もう一度').click();
  for (let i = 0; i < 100 && (await deviceHas(p, u.oldId)); i++) await sleep(300);
  await sleep(2000);
  const done = await moveState(u);
  assert(!done.missing.length && !done.extra.length && done.deleted && !done.onDevice, `「もう一度」で写り切らない。${stateText(u, done)}`);
  await assertPersisted(u, done);
}

async function moveLateMessage(browser) {
  const u = await mover(browser);
  // 履歴を取った後、新しいアカウントが開く前に、古い公開鍵あてに1通届く。
  await move(u, undefined, () => sendFrom(u.friend, u.hex, 'ひっこし中の手紙'));
  await moveOutcome(u, 40000);
  const s = await moveState(u);
  assert(s.deleted && !s.onDevice, `引っ越しが終わらない。${stateText(u, s)}`);
  assert(s.now.texts.includes('ひっこし中の手紙'), `引っ越し中に届いた手紙が新しいアカウントに無い。${stateText(u, s)}`);
  assert(!s.missing.length && s.extra.length === 1, `元の履歴と手紙1通にならない。${stateText(u, s)}`);
  await u.page.goto(ORIGIN + '/');
  await unlockIfAsked(u.page);
  await openChatFromList(u.page, 'ともだちC');
  await waitText(u.page, 'ひっこし中の手紙');
}

async function moveFullMailbox(browser) {
  const u = await mover(browser);
  const other = await befriend(u.page, 'ともだちD');
  const refused = { count: 0 };
  // ともだちC あての知らせだけ、リレーの「受信箱が満杯」の断りに差し替える。
  await u.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const m = JSON.parse(raw);
      if (m[0] === 'EVENT' && m[1].tags.some((t) => t[0] === 'p' && t[1] === u.friend.hex)) {
        refused.count++;
        ws.send(JSON.stringify(['OK', m[1].id, false, 'rate-limited: the recipient has too many waiting messages']));
      } else server.send(raw);
    });
  });
  await move(u);
  await moveOutcome(u, 40000);
  const s = await moveState(u);
  const told = (await inbox(other.secret)).filter((r) => r.kind === 10107).length;
  assert(refused.count === 2, `満杯の友だちへの知らせが2回でない（${refused.count} 回）。${stateText(u, s)}`);
  assert(told === 1, `ほかの友だちに知らせが届かない（${told} 通）。${stateText(u, s)}`);
  assert(s.deleted && !s.onDevice && !s.missing.length, `引っ越しが終わらない。${stateText(u, s)}`);
}

/** 引っ越しの間に、友だちがグループを作って発言する（どちらも古い公開鍵あて）。 */
async function moveNewGroup(browser) {
  const u = await mover(browser);
  const gid = 'ab'.repeat(16);
  const state = { gid, name: 'ひっこし中のグループ', avatar: null, members: [u.friend.hex, u.hex], admins: [], mode: 'open', op: 'create' };
  const toOld = (kind, content, tags, at) =>
    publishFrom(u.friend, nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind, content, tags, created_at: at }, u.friend.secret), u.friend.secret, u.hex), u.hex));
  await move(u, undefined, async () => {
    const at = Math.floor(Date.now() / 1000);
    await toOld(10103, JSON.stringify(state), [['tegami-group', gid]], at);
    await toOld(14, 'グループの最初の発言', [['p', u.hex], ['tegami-group', gid]], at + 1);
  });
  await moveOutcome(u, 40000);
  const s = await moveState(u);
  assert(s.deleted && !s.onDevice, `引っ越しが終わらない。${stateText(u, s)}`);
  assert(!s.missing.length, `元の履歴が欠けた。${stateText(u, s)}`);
  assert(s.now.texts.includes('グループの最初の発言'), `引っ越し中に作られたグループの発言が新しいアカウントに無い。${stateText(u, s)}`);
  await u.page.goto(ORIGIN + '/');
  await unlockIfAsked(u.page);
  await openChatFromList(u.page, 'ひっこし中のグループ');
  await waitText(u.page, 'グループの最初の発言');
}

/** 写真を上げたタブが送る前に通信を断たれ、もう一方のタブで文を送ってから、そのタブを閉じる。 */
async function cutBeforeSend(browser) {
  const u = await newUser(browser);
  const p = u.page;
  // このタブだけ、切った後はリレーとのやり取りを両方向とも捨てる。
  let cut = false;
  await p.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => void (cut || server.send(m)));
    server.onMessage((m) => void (cut || ws.send(m)));
  });
  await createPlain(p);
  await nameSelf(p, 'テストA');
  const friend = await befriend(p, 'ともだちC');
  await say(p, '元の手紙');
  await settle(p, 'tegami.');
  const upload = await delay(u.context, `${RELAY}/upload`, 'PUT', 8000);
  await pickPhoto(p);
  for (let i = 0; i < 100 && !upload.count; i++) await sleep(100);
  assert(upload.count === 1, `準備：写真の上げ始めが来ていない（${upload.count} 回）`);
  cut = true;

  const q = await u.context.newPage();
  q.on('pageerror', (e) => console.log('    page error:', e.message));
  q.setDefaultTimeout(20000);
  await q.goto(ORIGIN + '/');
  await unlockIfAsked(q);
  await openChatFromList(q, 'ともだちC');
  assert(upload.done === 0, '準備：2つ目を開く前に上げ終わった');
  // 1つ目が上げ終えて、写真の封筒が保存されるまで待つ。2つ目に知らせが届く分も少し待つ。
  for (let i = 0; i < 200 && !upload.done; i++) await sleep(100);
  await q.waitForTimeout(2000);
  await say(q, '2つ目からの手紙');
  await q.waitForTimeout(1000);
  await p.close();

  for (let i = 0; i < 200 && !(await photosAt(friend)).length; i++) await sleep(100);
  await q.waitForTimeout(5000);
  const photos = await photosAt(friend);
  assert(photos.length === 1, `相手に届いた写真の封筒が ${photos.length} 通（1通のはず。上げた回数 ${upload.count}）`);
  assert(upload.count === 1, `写真を ${upload.count} 回上げた（1回のはず）`);
  await q.goto(ORIGIN + '/');
  await unlockIfAsked(q);
  await q.waitForTimeout(1500);
  const after = await kept(q, 'tegami.');
  assert(
    after.files.length === 1 && !after.files[0].pending && !after.outbox.length && after.files[0].id === photos[0].id,
    `開き直した後の写真が正しくない：${describe(after)}、pending=${after.files[0]?.pending}、outbox ${after.outbox.length} 件`,
  );
}

/** 片方のタブが圏外のまま文を書いて閉じ、もう片方で送る。 */
async function writtenInClosedTab(browser) {
  const u = await newUser(browser);
  const p = u.page;
  // このタブだけ、切った後はリレーとのやり取りを両方向とも捨てる。
  let cut = false;
  await p.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => void (cut || server.send(m)));
    server.onMessage((m) => void (cut || ws.send(m)));
  });
  await createPlain(p);
  await nameSelf(p, 'テストA');
  const friend = await befriend(p, 'ともだちC');
  await say(p, '元の手紙');
  await settle(p, 'tegami.');
  const q = await u.context.newPage();
  q.on('pageerror', (e) => console.log('    page error:', e.message));
  q.setDefaultTimeout(20000);
  await q.goto(ORIGIN + '/');
  await unlockIfAsked(q);
  await openChatFromList(q, 'ともだちC');

  cut = true;
  const offline = '圏外で書いた手紙';
  const second = '2つ目のタブの手紙';
  await say(p, offline);
  await kept(p, 'tegami.');
  await p.waitForTimeout(1000);
  await p.close();
  await say(q, second);

  const words = async () => (await inbox(friend.secret)).filter((r) => r.kind === 14).map((r) => [r.content, r.id]);
  const arrived = async (s) => new Set((await words()).filter(([c]) => c === s).map(([, id]) => id)).size;
  for (let i = 0; i < 200 && !((await arrived(offline)) && (await arrived(second))); i++) await sleep(100);
  assert((await arrived(second)) === 1, '準備：2つ目のタブの文が届かない');
  await q.waitForTimeout(3000);
  await q.goto(ORIGIN + '/');
  await unlockIfAsked(q);
  await q.waitForTimeout(1500);
  const after = await kept(q, 'tegami.');
  const problems = [];
  if ((await arrived(offline)) !== 1) problems.push(`圏外で書いた文が相手に ${await arrived(offline)} 通（1通のはず）`);
  for (const s of [offline, second]) if (after.texts.filter((t) => t === s).length !== 1) problems.push(`開き直すと「${s}」が ${after.texts.filter((t) => t === s).length} 件（1件のはず）`);
  if (after.pending || after.outbox.length) problems.push(`送信中のまま（pending=${after.pending}、outbox ${after.outbox.length} 件）`);
  assert(!problems.length, problems.join('\n'));
  await openChatFromList(q, 'ともだちC');
  await waitText(q, offline);
}

// ---------- 実行 ----------

// ----- 失敗した復元の後に、同じ画面で別のアカウントを作る・戻す -----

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

const codeShown = async (page) => {
  const shown = page.getByTestId('recovery-code');
  await shown.waitFor();
  return (await shown.innerText()).trim();
};
async function backupOf(code) {
  const { deriveKeys, openBackup } = await recoveryLib();
  const keys = await deriveKeys(code);
  for (const end = Date.now() + 20000; Date.now() < end; await sleep(500)) {
    const res = await fetch(`${RELAY}/backup/${keys.id}`);
    if (res.ok) return openBackup(keys, await res.text());
  }
  throw new Error('控えが無い');
}

/** この端末が新しいアカウントとして読む物。X の物があれば、その名前を返す。 */
async function foundHere(page, marks) {
  await page.evaluate(() => __tegamiStore.flush());
  const all = await page.evaluate(() => {
    const names = ['contacts', 'groups', 'blocked', 'sync', 'noaiChats', 'stamps', 'historyPending'];
    const out = {};
    for (const n of names) out[n] = __tegamiStore.getItem('tegami.' + n) ?? '';
    for (const n of ['myName', 'noai', 'ai.stopped']) out[n] = localStorage.getItem('tegami.' + n) ?? '';
    out.screen = document.body.innerText;
    return out;
  });
  const found = [];
  for (const [where, value] of Object.entries(all)) {
    for (const [what, mark] of Object.entries(marks)) if (value.includes(mark)) found.push(`${where}:${what}`);
  }
  for (const n of ['noai', 'ai.stopped']) if (all[n] === 'true') found.push(`${n}:設定`);
  return found;
}

/**
 * X を作り、控えに友だちなどを足した物を「パスキーでログイン」で戻して、鍵の保存だけを失敗させる。
 * 同じ画面が残った状態で返す。
 */
async function failedRestore(browser) {
  const x = await newUser(browser, { prf: true });
  const p = x.page;
  await button(p, 'アカウントを作成').click();
  const code = await codeShown(p);
  await waitOpen(p);
  await nameSelf(p, 'テストエックス');
  await sleep(6000);
  const own = await backupOf(code);
  const xPub = getPublicKey(Buffer.from(own.secretHex, 'hex'));
  const friend = { secret: generateSecretKey() };
  friend.hex = getPublicKey(friend.secret);
  const blockedOne = getPublicKey(generateSecretKey());
  const now = Date.now();
  const bundle = {
    ...own,
    myName: 'テストエックス',
    contacts: [{ pubkey: friend.hex, name: '呼び名ズィー', profileName: '友だちズィー' }],
    groups: [{ id: `g-${'0123456789abcdef'.repeat(2)}`, gid: '0123456789abcdef'.repeat(2), name: 'テストグループ', members: [friend.hex], mode: 'open', admins: [xPub], v: 1 }],
    blocked: [blockedOne],
    sync: { ...own.sync, 'p:noai': [now, 1], 'p:stopped': [now, 1], [`p:nc:${friend.hex}`]: [now, 1] },
  };
  const { deriveKeys, sealBackup } = await recoveryLib();
  const keys = await deriveKeys(code);
  const sealed = await sealBackup(keys, bundle);
  const fake = async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    await route.fulfill({ response: res, body: sealed });
  };
  await p.goto('about:blank');
  await x.cdp.send('Storage.clearDataForOrigin', { origin: ORIGIN, storageTypes: 'all' });
  await p.route('**/backup/*', fake);
  await p.goto(ORIGIN + '/');
  await button(p, 'パスキーでログイン').waitFor();
  await p.evaluate(() => sessionStorage.setItem('fullKey', 'tegami.vault'));
  await button(p, 'パスキーでログイン').click();
  await waitText(p, 'パスキーを使えませんでした', 30000);
  await p.evaluate(() => sessionStorage.removeItem('fullKey'));
  const marks = { 友だち: friend.hex, 呼び名: '呼び名ズィー', プロフィール名: '友だちズィー', グループ: 'テストグループ', ブロック: blockedOne, 自分の名前: 'テストエックス' };
  return { x, p, friend, xPub, fake, marks };
}

/** 暗号化の前の友だちの一覧だけが残り、鍵の記録が無い端末で、新しいアカウントを作る。 */
async function newOverPlainLeftover(browser) {
  const { page } = await newUser(browser);
  const mark = 'テストまえのともだち';
  await page.evaluate(
    ({ pubkey, name }) => {
      localStorage.setItem('tegami.contacts', JSON.stringify([{ pubkey, name }]));
      localStorage.setItem('tegami.ai.phoneChat', JSON.stringify([{ id: name, text: name }]));
      localStorage.setItem('tegami.strangerCards', JSON.stringify({ [pubkey]: { name } }));
      localStorage.setItem('tegami.ai.apiKeys', JSON.stringify({ openai: 'test-not-a-key' }));
    },
    { pubkey: getPublicKey(generateSecretKey()), name: mark },
  );
  await page.reload();
  await createPlain(page);
  await page.reload();
  await unlockIfAsked(page);
  await sleep(1500);
  const names = await page.evaluate(async () => {
    await __tegamiStore.flush();
    const own = ['contacts', 'ai.phoneChat', 'strangerCards', 'ai.apiKeys'].map((n) => __tegamiStore.getItem(`tegami.${n}`) || '').join();
    return { contacts: __tegamiStore.getItem('tegami.contacts') || '', own, aside: __tegamiStore.getItem('tegami.aside') || '', plain: localStorage.getItem('tegami.aside') };
  });
  assert(!names.contacts.includes(mark) && !(await text(page)).includes(mark), '前の友だちが新しいアカウントに出る');
  assert(!names.own.includes(mark), '前の人の記録が新しいアカウントから読める');
  assert(!(names.own + names.aside).includes('test-not-a-key'), '前の人の API キーが残る');
  assert(names.aside.includes(mark), '前の友だちが退避されていない');
  assert(names.plain === null, '退避した物が平文で置かれている');
}

async function newAfterFailedRestore(browser, how) {
  const { x, p, friend, marks } = await failedRestore(browser);
  await p.unroute('**/backup/*');
  if (how === 'reload') await p.reload();
  if (how === 'plain') {
    await x.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: x.authenticatorId });
    await x.cdp.send('WebAuthn.addVirtualAuthenticator', { options: { ...AUTH, hasPrf: false } });
  }
  await button(p, 'アカウントを作成').click();
  let code = null;
  if (how === 'plain') await button(p, 'パスキーを使わずに始める').click();
  else code = await codeShown(p);
  await waitOpen(p);
  await sleep(3000);
  const found = await foundHere(p, marks);
  // 名前を付けると、友だちがいれば名刺が配られる。読み直すと画面の中の物が消えるので、画面の操作だけで進む。
  await p.getByRole('button', { name: '友だち追加', exact: true }).first().click();
  await p.getByPlaceholder('自分の名前').fill('テストエヌ');
  await sleep(10000);
  const sent = await inbox(friend.secret);
  if (sent.length) found.push(`友だちへの送信:${[...new Set(sent.map((r) => r.kind))].join(',')}`);
  if (code) {
    const bundle = await backupOf(code);
    const own = await inbox(Buffer.from(bundle.secretHex, 'hex'));
    const carried = { 控え: JSON.stringify({ ...bundle, secretHex: '' }), 端末の間の同期: JSON.stringify(own.map((r) => r.content)) };
    for (const [where, value] of Object.entries(carried)) {
      for (const [what, mark] of Object.entries(marks)) if (value.includes(mark)) found.push(`${where}:${what}`);
    }
    for (const key of ['p:noai', 'p:stopped']) if (bundle.sync?.[key]?.[1] === 1) found.push(`控え:${key}`);
  }
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await sleep(3000);
  found.push(...(await foundHere(p, marks)).map((f) => `読み直し後 ${f}`));
  assert(!found.length, `新しいアカウントに前の物がある：${found.join(' / ')}`);
}

async function otherAfterFailedRestore(browser) {
  const c = await newUser(browser);
  await button(c.page, 'アカウントを作成').click();
  await button(c.page, 'パスキーを使わずに始める').click();
  await waitOpen(c.page);
  const other = await befriend(c.page, 'シーの友だち');
  await nameSelf(c.page, 'テストシー');
  await c.page.goto(ORIGIN + '/settings/devices');
  const lock = c.page.getByRole('button', { name: 'ロックを解除', exact: true });
  await lock.or(c.page.getByText('ほかの端末でも使う')).first().waitFor();
  if (await lock.isVisible()) await lock.click();
  await c.page.getByText('ほかの端末でも使う').click();
  await waitText(c.page, 'まで有効です');
  const link = (await text(c.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
  assert(link, 'リンクが出ない');

  const { p, friend, marks } = await failedRestore(browser);
  await p.unroute('**/backup/*');
  await button(p, 'ほかの端末から受け取る').click();
  await p.getByPlaceholder('ほかの端末で作ったリンクを貼る').fill(link);
  await button(p, '受け取る').click();
  await button(p, 'この端末で使う').click();
  await waitOpen(p);
  await sleep(8000);
  const found = await foundHere(p, marks);
  if ((await inbox(friend.secret)).length) found.push('友だちへの送信');
  const list = await p.evaluate(() => __tegamiStore.getItem('tegami.contacts'));
  assert(list.includes(other.hex), '受け取ったアカウントの友だちが無い');
  assert(!found.length, `受け取ったアカウントに前の物がある：${found.join(' / ')}`);
}

async function sameAgainAfterFailedRestore(browser) {
  const { p, marks } = await failedRestore(browser);
  await button(p, 'パスキーでログイン').click();
  await waitOpen(p);
  await sleep(5000);
  const check = async (when) => {
    const found = (await foundHere(p, marks)).join(' ');
    const missing = ['contacts:友だち', 'contacts:呼び名', 'contacts:プロフィール名', 'groups:グループ', 'blocked:ブロック', 'myName:自分の名前', 'noai:設定', 'ai.stopped:設定'].filter((f) => !found.includes(f));
    assert(!missing.length, `${when}戻らない物がある：${missing.join(' / ')}（あった物：${found}）`);
  };
  await check('');
  await p.unroute('**/backup/*');
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await sleep(3000);
  await check('読み直し後に');
}

// ----- 6. 鍵の記録だけが無くなった端末に、同じアカウントを戻す -----

const readKept = (page) =>
  page.evaluate(async () => {
    await __tegamiStore.flush();
    const read = (n, none) => JSON.parse(__tegamiStore.getItem('tegami.' + n) || none);
    return {
      texts: read('messages', '[]').map((m) => m.text),
      contacts: read('contacts', '[]').map((c) => c.pubkey),
      outbox: read('outbox', '[]').length,
      deleted: read('deleted', '[]'),
      cleared: read('cleared', '{}'),
      readAt: read('readAt', '{}'),
      setupAt: localStorage.getItem('tegami.setupAt'),
      screen: document.body.innerText,
    };
  });
const dropKeyRecords = (page) => page.evaluate(() => ['vault', 'device', 'account'].forEach((n) => localStorage.removeItem('tegami.' + n)));

async function typeCode(p, code) {
  await button(p, '復旧コードを入力').click();
  await p.getByPlaceholder('復旧コード', { exact: true }).fill(code);
  await button(p, '復旧する').click();
  await button(p, 'この端末で使う').waitFor({ timeout: 30000 });
}

/** 履歴、消した文の印、未送信の文、既読、控えより後に足した友だちがある端末を作る。 */
async function usedDevice(browser) {
  const x = await newUser(browser, { prf: true });
  let up = true;
  await x.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => (up ? ws.connectToServer() : ws.close()));
  const p = x.page;
  await button(p, 'アカウントを作成').click();
  const code = await codeShown(p);
  await waitOpen(p);
  const me = await nameSelf(p, 'テストエックス');
  const friend = await befriend(p, 'ともだちエー');
  await say(p, 'のこる手紙');
  await settle(p, 'tegami.');
  await sendFrom(friend, me, 'もらった手紙');
  await waitText(p, 'もらった手紙');
  await sleep(6000);
  // ここから後の変更は、控えに入らない。
  await x.context.route('**/backup/*', (route) => (route.request().method() === 'GET' ? route.continue() : route.abort()));
  const late = await befriend(p, 'あとのともだち');
  await p.evaluate((room) => {
    // リレーにはもう無い古い手紙。端末の記録にしか無い。
    const all = JSON.parse(__tegamiStore.getItem('tegami.messages'));
    __tegamiStore.setItem('tegami.messages', JSON.stringify([{ ...all[0], id: 'd'.repeat(64), text: '端末だけの手紙', at: all[0].at - 100 }, ...all]));
    __tegamiStore.setItem('tegami.deleted', JSON.stringify(['f'.repeat(64)]));
    __tegamiStore.setItem('tegami.cleared', JSON.stringify({ [room]: 1 }));
  }, 'e'.repeat(64));
  up = false;
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await openChatFromList(p, 'ともだちエー');
  await say(p, 'まだ送れていない手紙');
  await sleep(1500);
  const before = await readKept(p);
  assert(before.outbox === 1 && before.texts.length >= 3, `準備：端末の記録が足りない（outbox ${before.outbox}、${before.texts.length} 件）`);
  return { x, p, code, me, friend, late, before, online: () => (up = true) };
}

function keptProblems(before, after) {
  const problems = [];
  for (const t of before.texts) if (!after.texts.includes(t)) problems.push(`「${t}」が端末から消えた`);
  for (const c of before.contacts) if (!after.contacts.includes(c)) problems.push('友だちが消えた');
  if (!before.deleted.every((d) => after.deleted.includes(d))) problems.push('消した文の印が無くなった');
  if (Object.keys(before.cleared).some((r) => after.cleared[r] !== before.cleared[r])) problems.push('トークを消した印が無くなった');
  if (Object.keys(before.readAt).some((r) => !(after.readAt[r] >= before.readAt[r]))) problems.push('既読の位置が無くなった');
  if (after.setupAt !== before.setupAt) problems.push('未読を数え始める時刻が変わった');
  return problems;
}

async function sameAccountBack(browser, failFirst) {
  const { x, p, code, me, friend, before, online } = await usedDevice(browser);
  // 1回目の方は、ほかのタブが無い端末（スマホのアプリ）と同じにする。保存した物をタブの仕組みで読み直さない。
  if (!failFirst) await x.context.addInitScript(() => delete window.BroadcastChannel);
  await dropKeyRecords(p);
  await p.goto(ORIGIN + '/');
  if (failFirst) {
    await typeCode(p, code);
    await p.evaluate(() => sessionStorage.setItem('fullKey', 'tegami.vault'));
    await button(p, 'この端末で使う').click();
    await waitText(p, 'パスキーを使えませんでした', 30000);
    await p.evaluate(() => sessionStorage.removeItem('fullKey'));
    await p.reload();
  }
  await typeCode(p, code);
  online();
  await button(p, 'この端末で使う').click();
  await waitOpen(p);
  await sleep(3000);
  await sendFrom(friend, me, 'もどした後の手紙');
  await sleep(5000);
  await p.goto(ORIGIN + '/');
  await unlockIfAsked(p);
  await sleep(4000);
  const after = await readKept(p);
  const problems = keptProblems(before, after);
  if (!after.texts.includes('もどした後の手紙')) problems.push('戻した後の手紙が無い');
  const got = (await inbox(friend.secret)).filter((r) => r.content === 'まだ送れていない手紙').length;
  if (got !== 1 || after.outbox) problems.push(`未送信の文が相手に ${got} 通（1通のはず）、outbox ${after.outbox} 件`);
  assert(!problems.length, problems.join('\n'));
}

/** 別のアカウントの記録が残る端末で、アカウントを戻すか作る。前の物は画面に出ない。 */
async function otherRecordsStayHidden(browser, how) {
  const other = await newUser(browser, { prf: true });
  await button(other.page, 'アカウントを作成').click();
  const theirCode = await codeShown(other.page);
  await waitOpen(other.page);
  await nameSelf(other.page, 'テストワイ');
  await sleep(6000);

  const { p, code, friend, late } = await usedDevice(browser);
  await dropKeyRecords(p);
  await p.goto(ORIGIN + '/');
  if (how === 'failed-then-new') {
    await typeCode(p, code);
    await p.evaluate(() => sessionStorage.setItem('fullKey', 'tegami.vault'));
    await button(p, 'この端末で使う').click();
    await waitText(p, 'パスキーを使えませんでした', 30000);
    await p.evaluate(() => sessionStorage.removeItem('fullKey'));
    await p.reload();
    await button(p, 'アカウントを作成').click();
    await codeShown(p);
  } else {
    await typeCode(p, theirCode);
    await button(p, 'この端末で使う').click();
  }
  await waitOpen(p);
  await sleep(5000);
  const after = await readKept(p);
  const found = [];
  for (const mark of ['のこる手紙', 'もらった手紙', 'まだ送れていない手紙', 'ともだちエー', 'あとのともだち']) if (after.screen.includes(mark) || after.texts.includes(mark)) found.push(mark);
  if (after.contacts.includes(friend.hex) || after.contacts.includes(late.hex)) found.push('友だち');
  if (after.outbox) found.push('未送信');
  assert(!found.length, `前のアカウントの物が出た：${found.join(' / ')}`);
}

/** 引っ越しのリンクの履歴と端末の記録が重なっても2件にならず、消した文は戻らない。 */
async function historyOnSameDevice(browser) {
  const x = await newUser(browser, { prf: true });
  const p = x.page;
  await button(p, 'アカウントを作成').click();
  await codeShown(p);
  await waitOpen(p);
  const me = await nameSelf(p, 'テストエックス');
  const friend = await befriend(p, 'ともだちエー');
  await say(p, 'のこる手紙');
  await settle(p, 'tegami.');
  await sendFrom(friend, me, '後で消す手紙');
  await waitText(p, '後で消す手紙');
  await p.goto(ORIGIN + '/settings/devices');
  const lock = p.getByRole('button', { name: 'ロックを解除', exact: true });
  await lock.or(p.getByText('ほかの端末でも使う')).first().waitFor();
  if (await lock.isVisible()) await lock.click();
  await p.getByText('ほかの端末でも使う').click();
  await waitText(p, 'まで有効です', 30000);
  const link = (await text(p)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
  assert(link, 'リンクが出ない');
  // リンクを作った後に、端末で1件消す。
  await p.evaluate(async () => {
    const all = JSON.parse(__tegamiStore.getItem('tegami.messages'));
    const gone = all.find((m) => m.text === '後で消す手紙');
    __tegamiStore.setItem('tegami.messages', JSON.stringify(all.filter((m) => m !== gone)));
    __tegamiStore.setItem('tegami.deleted', JSON.stringify([gone.id]));
    await __tegamiStore.flush();
  });
  await dropKeyRecords(p);
  await p.goto(ORIGIN + '/');
  await button(p, 'ほかの端末から受け取る').click();
  await p.getByPlaceholder('ほかの端末で作ったリンクを貼る').fill(link);
  await button(p, '受け取る').click();
  await button(p, 'この端末で使う').click();
  await waitOpen(p);
  await sleep(10000);
  const after = await readKept(p);
  assert(after.texts.filter((t) => t === 'のこる手紙').length === 1, `「のこる手紙」が ${after.texts.filter((t) => t === 'のこる手紙').length} 件`);
  // 履歴の取り込みまで済んでいること。
  assert(!(await p.evaluate(() => __tegamiStore.getItem('tegami.historyPending'))), '準備：履歴の取り込みが済んでいない');
  assert(!after.texts.includes('後で消す手紙'), '消した手紙が戻った');
}

async function unlockOrShown(page, s) {
  await page.waitForFunction((s) => document.body.innerText.includes('ロックを解除') || document.body.innerText.includes(s), s, { timeout: 15000 });
  const lock = page.getByRole('button', { name: 'ロックを解除', exact: true });
  if (await lock.isVisible()) await lock.click();
  await waitText(page, s);
}

// 引っ越しを始めて、新しいアカウントを作る前にやめても、元の復旧コードは使える。
async function moveCancelled(browser) {
  const x = await newUser(browser, { prf: true });
  const p = x.page;
  await button(p, 'アカウントを作成').click();
  const code = await codeShown(p);
  await waitOpen(p);
  await backupOf(code);
  await p.goto(ORIGIN + '/settings/account');
  await unlockOrShown(p, '新しいアカウントに引っ越す');
  await button(p, '新しいアカウントに引っ越す').click();
  await p.getByTestId('dialog').getByRole('button', { name: '引っ越す', exact: true }).click();
  await waitText(p, '新しいアカウントに引っ越します', 60000);
  await p.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await sleep(3000);
  await backupOf(code);
  await x.context.close();
}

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
    await test('6a', '鍵の記録だけが無くなった端末に同じアカウントを戻すと、端末の記録が残る', () => sameAccountBack(browser, false));
    await test('6b', '鍵の保存に一度失敗してからやり直しても同じ', () => sameAccountBack(browser, true));
    await test('6c', '別のアカウントを戻した時は、残っている記録を出さない', () => otherRecordsStayHidden(browser, 'other'));
    await test('6d', '戻すのに失敗した後で新しく作ったアカウントに、前の物が出ない', () => otherRecordsStayHidden(browser, 'failed-then-new'));
    await test('6e', 'リンクの履歴と端末の記録が重ならず、消した文は戻らない', () => historyOnSameDevice(browser));
    await test('5a', '復元の失敗の後に同じ画面で作ったアカウントに、前の物が入らない', () => newAfterFailedRestore(browser, 'passkey'));
    await test('5b', 'パスキーを使わずに作っても同じ', () => newAfterFailedRestore(browser, 'plain'));
    await test('5c', '読み直してから作っても同じ', () => newAfterFailedRestore(browser, 'reload'));
    await test('5d', '復元の失敗の後に別のアカウントを受け取っても、前の物が入らない', () => otherAfterFailedRestore(browser));
    await test('5e', '復元の失敗の後に同じアカウントでやり直すと、全部戻る', () => sameAgainAfterFailedRestore(browser));
    await test('8a', '暗号化の前の友だちの一覧だけが残る端末で作ったアカウントに、前の友だちが出ない', () => newOverPlainLeftover(browser));
    await test('1', '写真を上げている途中で切り替えても、B の保存は変わらず、A の写真は1回だけ届く', () => switchWhileSending(browser, 'upload'));
    await test('1b', '写真を小さくしている途中で切り替えても同じ', () => switchWhileSending(browser, 'shrink'));
    await test('1c', '2つのタブで開いていても、上げている途中の写真は相手に1通だけ届く', () => twoTabs(browser, false));
    await test('1d', '上げている途中でそのタブを閉じると、もう一方のタブが1通だけ送る', () => twoTabs(browser, true));
    await test('1e', '上げたタブが送る前に通信を断たれ、もう一方で文を送ってから閉じても、写真は1通届く', () => cutBeforeSend(browser));
    await test('1f', '片方のタブが圏外で書いて閉じた文を、もう一方が送り、開き直しても残る', () => writtenInClosedTab(browser));
    await test('2', 'パスキーでのログインをキャンセルしても、元のアカウントの鍵は変わらない', () => cancelPasskeyLogin(browser));
    await test('2b', 'パスキーを使わない新規作成をキャンセルしても、元のアカウントの鍵は変わらない', () => cancelPlainCreate(browser));
    await test('4', '端末の鍵へ移す時に保存できなくても、前の鍵は消えない', () => fullWhileMigrating(browser));
    await test('4b', '新しいアカウントの鍵が保存できなければ、開かない', () => fullWhileCreating(browser));
    await test('9b', '引っ越しを始めてやめても、元の復旧コードの控えが残る', () => moveCancelled(browser));
    await test('3a', '引っ越し（通常）：手紙と写真が写り、古いアカウントが消える', () => moveNormal(browser));
    await test('3b', '引っ越し中のスタンプの PUT /stamp が中断されても、履歴は失われず、やり直せる', () => moveAborted(browser, 'upload'));
    await test('3c', '引っ越し中のスタンプの GET が中断されても、履歴は失われず、やり直せる', () => moveAborted(browser, 'download'));
    await test('3d', '32MB を超える履歴の引っ越しで、件数が減らない', () => moveLarge(browser));
    await test('3e', '新しいアカウントの保存に失敗したら古いアカウントが残り、「もう一度」で写る', () => moveSaveFails(browser));
    await test('3f', '引っ越しの間に古いアカウントに届いた手紙が、新しいアカウントにある', () => moveLateMessage(browser));
    await test('3g', '受信箱が満杯の友だちがいても、ほかの友だちに知らせが届き、引っ越しが終わる', () => moveFullMailbox(browser));
    await test('3h', '引っ越しの間に友だちが作ったグループと発言が、新しいアカウントにある', () => moveNewGroup(browser));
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
