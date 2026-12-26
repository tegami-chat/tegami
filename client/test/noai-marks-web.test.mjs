// 「AIに読ませない」の印、停止の時刻、転送中の読み直しを、実際のブラウザで確かめる試験。
//   1. 友だちの時計が進んでいても、後から届いた「AIに読ませない」が効く
//   1b. 時計の進んだカードと印のカードをまとめて後から読んでも、どちらの順でも印が残る
//   1c. 印が付いた後に読み直して古いカードが再送されても印が残り、後の普通のカードで外れる
//   1d. 前の版が残した先の時刻の記録があっても、「AIに読ませない」が効く
//   1e. 友だちを削除して加え直しても、時計の進んだカードの再送で印が消えない
//   1f. 印のある先の時刻のカードの後、普通のカードで印を外せて、再送されても外れたまま
//   2a. 時計の進んだ古い鍵のカードがあっても、引っ越した後の新しい鍵の「AIに読ませない」が効く
//   2b. 引っ越しをほかの端末で受け入れても、同期で届いた新しい鍵に「AIに読ませない」が残る
//   2c. 引っ越しの知らせが同期より後に届く端末でも、新しい鍵に「AIに読ませない」が残る
//   3. 停止中のアカウントを別の端末に引き継いでも、AIへの停止の知らせの時刻は新しくならない
//   4. 自分のAIへの転送を待つ間に読み直すと、ブラウザの確認が出る
//   5. 印を持たないタブで友だちの一覧を保存しても、端末の中の印は消えない（印を持つタブは閉じた後）
//
// 使い方：node test/noai-marks-web.test.mjs [--skip-build] [--only=2a,3]
//   番地は RELAY_PORT（既定 7611）と WEB_PORT（既定 7612）、書き出し先は DIST（既定 dist-test）で変える。
//   書き出しに番地が焼き込まれるので、番地を変えた時は書き出し直す。手元のリレー（dev/relay.mjs）を
//   新しく起動する。localhost 以外の名前は引けないようにした Chrome を使う。Google Chrome が要る。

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
const DIST = resolve(ROOT, process.env.DIST || 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7611);
const WEB_PORT = Number(process.env.WEB_PORT || 7612);
const RELAY = `http://localhost:${RELAY_PORT}`;
const ORIGIN = `http://localhost:${WEB_PORT}`;
const RELAY_URL = new RegExp(`localhost:${RELAY_PORT}`);
const ONLY = (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '').split(',').filter(Boolean);
const CHROME =
  process.env.CHROME_PATH ??
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));
const WORDS = 'らいしゅう会える？';
const AI_STOP_KIND = 25069;
// 転送の間、リレーの返事を止める長さ。
const HELD_MS = Number(process.env.HELD_MS || 3000);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
/** 試験の形を作れなかった時（不具合の再現ではない）。 */
function ready(cond, msg) {
  if (!cond) throw new Error(`準備の失敗：${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

// ---------- 準備 ----------

function build() {
  return new Promise((ok, fail) => {
    const p = spawn('npx', ['expo', 'export', '--platform', 'web', '--output-dir', `"${DIST}"`, '--clear'], {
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
    await sleep(100);
    // ほかの人のリレーが同じ番地にいる時は、自分のは落ちている。
    if (relay.exitCode !== null) break;
    try {
      if ((await fetch(`${RELAY}/`)).ok) return;
    } catch {}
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

/** 友だちが送る（kind 14 は文、10100 はプロフィールの知らせ）。onWrap は、出す前に封筒の id を受け取る。 */
async function sendFrom(friend, to, kind, content, created_at = now(), onWrap = () => {}) {
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: friend.hex }) });
  const wrap = nip59.wrapEvent({ kind, content, tags: [['p', to]], created_at }, friend.secret, to);
  onWrap(wrap.id);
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
const stopsTo = async (ai) => (await inboxOf(ai)).filter((r) => r.kind === AI_STOP_KIND).map((r) => JSON.parse(r.content));

// ---------- ページの操作 ----------

const contexts = new Set();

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

const person = () => {
  const secret = generateSecretKey();
  return { secret, hex: getPublicKey(secret) };
};

/**
 * 1台の端末（別の browser context）。gate.until までは、リレーからの返事を順に止める。
 * gate.hold に入れた id の封筒は、release() するまでこの端末に渡さない。
 */
async function device(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 } });
  contexts.add(context);
  await context.addInitScript(() => {
    try {
      localStorage.setItem('tegami.nameAsked', 'true');
    } catch {}
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('    page error:', e.message));
  page.setDefaultTimeout(20000);
  // PRF の無いパスキー：「パスキーを使わずに始める」が出る。
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: false },
  });

  const gate = { until: 0, hold: new Set(), kept: [] };
  gate.release = () => {
    gate.hold.clear();
    for (const send of gate.kept.splice(0)) send();
  };
  await page.routeWebSocket(RELAY_URL, (ws) => {
    const server = ws.connectToServer();
    const held = [];
    const out = () => {
      const wait = gate.until - Date.now();
      if (wait === Infinity) held.length = 0;
      else if (wait > 0) setTimeout(out, wait);
      else for (const m of held.splice(0)) ws.send(m);
    };
    server.onMessage((m) => {
      if (gate.hold.size) {
        const parsed = JSON.parse(String(m));
        if (parsed[0] === 'EVENT' && gate.hold.has(parsed[2]?.id)) return void gate.kept.push(() => ws.send(m));
      }
      if (gate.until === Infinity) return;
      if (!held.length && gate.until <= Date.now()) return ws.send(m);
      if (held.push(m) === 1) out();
    });
  });
  return { context, page, gate };
}

/** 友だちの追加の画面から加える（ページを読み直す）。 */
async function add(page, who, name, more = '') {
  await page.goto(ORIGIN + '/add');
  await waitText(page, 'マイQRコード');
  await page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(`https://app.tegami.chat/i#${nip19.npubEncode(who.hex)}&n=${encodeURIComponent(name)}${more}`);
  await button(page, '追加').click();
  await page.getByPlaceholder('メッセージ').waitFor();
}

/**
 * パスキーを使わないアカウントと、友だち（テストB）、自分のAI（クロード）を用意し、テストBから文が1通届いた
 * トークを開いた所まで。
 */
async function start(browser) {
  const u = await device(browser);
  const { page } = u;
  await page.goto(ORIGIN + '/');
  await button(page, 'アカウントを作成').click();
  await button(page, 'パスキーを使わずに始める').click();
  await waitOpen(page);

  const friend = person();
  const ai = person();
  await page.goto(ORIGIN + '/add');
  await waitText(page, 'マイQRコード');
  const me = nip19.decode((await text(page)).match(/npub1[0-9a-z]+/)[0]).data;
  await fetch(`${RELAY}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: ai.hex }) });

  await add(page, ai, 'クロード', `&m=${encodeURIComponent('Anthropic Claude')}`);
  await button(page, 'メニュー').click();
  await page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
  await button(page, '自分の友だちAIにする').click();
  await page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), ai.hex);
  await add(page, friend, 'テストB');
  await sendFrom(friend, me, 14, WORDS);
  await waitText(page, WORDS);
  await page.waitForTimeout(1000);
  return { ...u, me, friend, ai };
}

/** 「ほかの端末でも使う」のリンクで、2台目に引き継ぐ。 */
async function secondDevice(browser, u) {
  await u.page.goto(ORIGIN + '/settings/devices');
  await u.page.getByText('ほかの端末でも使う').click();
  await waitText(u.page, 'まで有効です');
  const link = (await text(u.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
  ready(link, '引き継ぎのリンクが無い');
  const v = await device(browser);
  await v.page.goto(link);
  await button(v.page, 'この端末で使う').click();
  await button(v.page, 'パスキーを使わずに始める').click();
  await waitOpen(v.page);
  return v;
}

const rowOf = (page, h) => page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h) ?? null, h);
const waitRow = (page, h, what, ms = 15000) =>
  page
    .waitForFunction(([h, what]) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && Object.entries(what).every(([k, v]) => c[k] === v)), [h, what], { timeout: ms })
    .catch(async () => {
      throw new Error(`準備の失敗：友だちの行が ${JSON.stringify(what)} にならない（いま ${JSON.stringify(await rowOf(page, h))}）`);
    });

const card = (noai, name = 'テストB') => JSON.stringify({ name, avatar: null, noai });
/** 時計の進んだカードだけに入れる名前。届いたことを画面の版に依らず待てる。 */
const AHEAD_NAME = 'テストB先';
const waitAhead = (page, h) => waitRow(page, h, { profileName: AHEAD_NAME });

/** 引っ越しの知らせ（src/lib/move.ts の signMove と同じ形）。 */
function moveNotice(oldSecret, newSecret, at) {
  const tags = [['old', getPublicKey(oldSecret)], ['new', getPublicKey(newSecret)]];
  const half = (sk) => finalizeEvent({ kind: 10107, created_at: at, tags, content: 'tegami-move' }, sk);
  return JSON.stringify({ v: 1, o: half(oldSecret), n: half(newSecret) });
}

const waitMove = (page, old) =>
  page.waitForFunction((old) => !!JSON.parse(__tegamiStore.getItem('tegami.moves') || '{}')[old], old, { timeout: 15000 }).catch(() => {
    throw new Error('準備の失敗：引っ越しの知らせが届かない');
  });

// ----- 試験 -----

async function assertMarked(page, h, want, what) {
  const row = await rowOf(page, h);
  assert((row?.noai === true) === want, `${what}（行：${JSON.stringify(row)}）`);
}

/** 1時間進んだ時計のカードを受け取った所まで。 */
async function receiveAhead(u, noai) {
  const at = now() + 3600;
  await sendFrom(u.friend, u.me, 10100, card(noai, AHEAD_NAME), at);
  await waitAhead(u.page, u.friend.hex);
}

/** 読み直して、リレーが手元の物を配り直すのを待つ。 */
async function reload(page) {
  await page.evaluate(() => __tegamiStore.flush());
  await page.reload();
  await page.getByText(WORDS).last().waitFor();
  await page.waitForTimeout(4000);
}

async function clockAhead(browser) {
  const u = await start(browser);
  await receiveAhead(u, false);
  await sendFrom(u.friend, u.me, 10100, card(true));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, true, '後から届いた「AIに読ませない」が効かない');
}

async function readTogether(browser) {
  for (const order of ['F,C', 'C,F']) {
    const u = await start(browser);
    const F = [card(false, AHEAD_NAME), now() + 3600];
    const C = [card(true), now()];
    // 両方を止めておき、この順で渡す。
    for (const [content, at] of order === 'F,C' ? [F, C] : [C, F]) await sendFrom(u.friend, u.me, 10100, content, at, (id) => u.gate.hold.add(id));
    for (const end = Date.now() + 10000; Date.now() < end && u.gate.kept.length < 2; ) await sleep(100);
    ready(u.gate.kept.length === 2, `止めた封筒が ${u.gate.kept.length} 通`);
    u.gate.release();
    await waitAhead(u.page, u.friend.hex);
    await u.page.waitForTimeout(2000);
    await assertMarked(u.page, u.friend.hex, true, `${order} の順で印が残らない`);
  }
}

async function markThroughReload(browser) {
  const u = await start(browser);
  await receiveAhead(u, false);
  await sendFrom(u.friend, u.me, 10100, card(true));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, true, '印が付かない');
  await reload(u.page);
  await assertMarked(u.page, u.friend.hex, true, '読み直して再送された後に印が消えた');
  await sendFrom(u.friend, u.me, 10100, card(false));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, false, '後の普通のカードで印が外れない');
}

async function oldRecord(browser) {
  const u = await start(browser);
  // 前の版の記録：先の時刻がそのまま cardAt に入っている。
  await u.page.evaluate(async ([h, at]) => {
    const list = JSON.parse(__tegamiStore.getItem('tegami.contacts'));
    __tegamiStore.setItem('tegami.contacts', JSON.stringify(list.map((c) => (c.pubkey === h ? { ...c, cardAt: at } : c))));
    await __tegamiStore.flush();
  }, [u.friend.hex, now() + 3600]);
  await reload(u.page);
  ready((await rowOf(u.page, u.friend.hex))?.cardAt !== undefined, '前の版の記録が残っていない');
  await sendFrom(u.friend, u.me, 10100, card(true));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, true, '前の版の記録で「AIに読ませない」が効かない');
}

async function removedAndAddedAgain(browser) {
  const u = await start(browser);
  await receiveAhead(u, false);
  await sendFrom(u.friend, u.me, 10100, card(true));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, true, '後から届いた「AIに読ませない」が効かない');
  await u.page.goto(ORIGIN + '/friends');
  await u.page.getByText(AHEAD_NAME, { exact: true }).first().click({ button: 'right' });
  await button(u.page, '削除').click();
  await waitText(u.page, `${AHEAD_NAME}を友だちから削除しますか？`);
  await button(u.page, '削除').click();
  await u.page.waitForFunction((h) => !JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h), u.friend.hex);
  await u.page.evaluate(() => __tegamiStore.flush());
  await add(u.page, u.friend, 'テストB');
  await u.page.waitForTimeout(4000);
  await assertMarked(u.page, u.friend.hex, true, '加え直して再送された後に印が消えた');
}

async function takenOffAfterAhead(browser) {
  const u = await start(browser);
  await receiveAhead(u, true);
  await waitRow(u.page, u.friend.hex, { noai: true });
  // F を受け取った時刻より後に作る。
  await u.page.waitForTimeout(2500);
  await sendFrom(u.friend, u.me, 10100, card(false));
  await u.page.waitForTimeout(3000);
  await assertMarked(u.page, u.friend.hex, false, '後の普通のカードで印が外れない');
  await reload(u.page);
  await assertMarked(u.page, u.friend.hex, false, '再送された後に印が戻った');
}

async function movedAfterClockAhead(browser) {
  const u = await start(browser);
  await receiveAhead(u, false);
  const next = person();
  await sendFrom(u.friend, u.me, 10107, moveNotice(u.friend.secret, next.secret, now()));
  await button(u.page, '切り替える').click();
  await waitRow(u.page, next.hex, {});
  await u.page.waitForTimeout(1500);
  await sendFrom(next, u.me, 10100, card(true));
  await u.page.waitForTimeout(3000);
  const row = await rowOf(u.page, next.hex);
  assert(row?.noai === true, `新しい鍵の「AIに読ませない」が効かない（行：${JSON.stringify(row)}）`);
}

/** 2台とも古い鍵の「AIに読ませない」を受け取った所まで。u は1台目、v は2台目。 */
async function twoDevices(browser) {
  const u = await start(browser);
  const v = await secondDevice(browser, u);
  await u.page.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await u.page.getByText(WORDS).last().waitFor();
  await u.page.waitForTimeout(2000);
  await sendFrom(u.friend, u.me, 10100, card(true));
  await waitRow(u.page, u.friend.hex, { noai: true });
  await waitRow(v.page, u.friend.hex, { noai: true });
  return { u, v };
}

async function movedOnOtherDevice(browser) {
  const { u, v } = await twoDevices(browser);
  const next = person();
  await sendFrom(u.friend, u.me, 10107, moveNotice(u.friend.secret, next.secret, now()));
  await waitMove(u.page, u.friend.hex);
  await waitMove(v.page, u.friend.hex);
  await button(u.page, '切り替える').click();
  await waitRow(u.page, next.hex, { noai: true });
  await waitRow(v.page, next.hex, {});
  await v.page.waitForTimeout(2000);
  const row = await rowOf(v.page, next.hex);
  assert(row?.noai === true, `2台目の新しい鍵の行に印が無い（行：${JSON.stringify(row)}）`);
}

async function noticeAfterSync(browser) {
  const { u, v } = await twoDevices(browser);
  const next = person();
  await sendFrom(u.friend, u.me, 10107, moveNotice(u.friend.secret, next.secret, now()), now(), (id) => v.gate.hold.add(id));
  await waitMove(u.page, u.friend.hex);
  await button(u.page, '切り替える').click();
  await waitRow(u.page, next.hex, { noai: true });
  await waitRow(v.page, next.hex, {});
  ready(v.gate.kept.length > 0, '2台目への引っ越しの知らせを止められていない');
  ready(!(await v.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.moves') || '{}')[h], u.friend.hex)), '2台目に知らせが先に届いた');
  v.gate.release();
  await v.page.waitForTimeout(3000);
  const row = await rowOf(v.page, next.hex);
  assert(row?.noai === true, `2台目の新しい鍵の行に印が無い（行：${JSON.stringify(row)}）`);
}

async function stopKeepsItsTime(browser) {
  const u = await start(browser);
  await u.page.goto(ORIGIN + '/ai');
  await button(u.page, 'すべての友だちAIを止める').click();
  await waitText(u.page, 'すべての友だちAIを再開する');
  let first = [];
  for (const end = Date.now() + 10000; Date.now() < end && !first.length; await sleep(200)) first = await stopsTo(u.ai);
  ready(first.length && first.every((s) => s.stop === true), `1台目の停止の知らせ：${JSON.stringify(first)}`);
  const at = Math.max(...first.map((s) => s.at));
  await u.page.waitForTimeout(4000);
  const v = await secondDevice(browser, u);
  ready(await v.page.evaluate(() => JSON.parse(localStorage.getItem('tegami.ai.stopped') || 'false') === true), '2台目が停止中になっていない');
  await v.page.waitForTimeout(6000);
  const all = await stopsTo(u.ai);
  const newer = all.filter((s) => s.at > at);
  assert(!newer.length, `引き継いだ後の停止の知らせが新しい時刻になった（停止した時 ${at}、後から ${newer.map((s) => `${s.at}（+${s.at - at}秒、stop=${s.stop}）`).join('、')}）`);
}

async function reloadWhileForwarding(browser) {
  const u = await start(browser);
  const dialogs = [];
  u.page.on('dialog', (d) => {
    dialogs.push(d.type());
    void d.dismiss().catch(() => {});
  });
  u.gate.until = Date.now() + HELD_MS;
  await u.page.reload();
  await u.page.getByText(WORDS).last().waitFor();
  await u.page.getByText(WORDS, { exact: true }).last().click({ button: 'right' });
  await button(u.page, '転送').click();
  await waitText(u.page, '転送先を選ぶ');
  // 読み直しの後、返事を止める長さを測り直す。
  u.gate.until = Date.now() + HELD_MS;
  await button(u.page, 'クロード').click();
  await waitText(u.page, '転送しています。', 3000).catch((e) => {
    throw new Error(`準備の失敗：${e.message}`);
  });
  await u.page.evaluate(() => (window.__sameDocument = true));
  dialogs.length = 0;
  await u.page.reload({ timeout: 4000 }).catch(() => {});
  const stayed = await u.page.evaluate(() => window.__sameDocument === true).catch(() => false);
  assert(dialogs.includes('beforeunload'), `転送を待つ間に読み直しても、確認が出ない（読み直された：${!stayed}）`);
  assert(stayed, '留まったのに読み直された');
  let got = [];
  for (const end = Date.now() + 20000; Date.now() < end && !got.length; await sleep(300))
    got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  await u.page.waitForTimeout(1500);
  got = (await inboxOf(u.ai)).filter((r) => r.kind === 14 && r.content === WORDS);
  assert(got.length === 1, `転送が ${got.length} 通`);
  await u.page.waitForFunction(() => !document.body.innerText.includes('転送しています。'));
  dialogs.length = 0;
  await u.page.reload();
  await u.page.getByText(WORDS).last().waitFor();
  assert(!dialogs.length, '転送が終わった後の読み直しで、確認が出た');
}

/** 端末に保存されている友だちの行を、リレーの返事が来ない新しいタブで読む。 */
async function onDisk(context, h) {
  const reader = await context.newPage();
  try {
    await reader.routeWebSocket(RELAY_URL, () => {});
    await reader.goto(ORIGIN + '/');
    await reader.waitForFunction(() => JSON.parse(globalThis.__tegamiStore?.getItem('tegami.contacts') || '[]').length > 0);
    return await rowOf(reader, h);
  } finally {
    await reader.close();
  }
}

async function otherTabSaves(browser) {
  const u = await start(browser);
  const c = person();
  await add(u.page, c, 'テストC');
  await u.page.waitForTimeout(2000);
  const other = await u.context.newPage();
  other.on('pageerror', (e) => console.log('    page error:', e.message));
  other.setDefaultTimeout(20000);
  await other.goto(`${ORIGIN}/chat/${u.friend.hex}`);
  await other.getByText(WORDS).last().waitFor();
  await other.waitForTimeout(2000);
  // 最初のタブには、この後のリレーの返事が届かない。
  u.gate.until = Infinity;
  await sendFrom(u.friend, u.me, 10100, card(true));
  await waitRow(other, u.friend.hex, { noai: true });
  await other.evaluate(() => __tegamiStore.flush());
  ready((await onDisk(u.context, u.friend.hex))?.noai === true, '2つ目のタブの印が端末に保存されていない');
  // 最初のタブに印があるかは確かめない（リレーからは届かず、2つ目のタブからの知らせで届くのが正しい）。
  // 2つ目のタブは閉じる（開いたままだと、最初のタブからの同期を受けて、印を書き戻すことがある）。
  await other.close();
  // 最初のタブは開き直さずに、別の友だち（テストC）の呼び名を変える。
  await button(u.page, 'メニュー').click();
  await button(u.page, '呼び名').click();
  await u.page.getByRole('textbox', { name: '呼び名' }).fill('しー');
  await button(u.page, '保存').click();
  await waitRow(u.page, c.hex, { name: 'しー' });
  await u.page.waitForTimeout(3000);
  await u.page.evaluate(() => __tegamiStore.flush());
  ready((await onDisk(u.context, c.hex))?.name === 'しー', '最初のタブの保存が端末に書かれていない');
  const row = await onDisk(u.context, u.friend.hex);
  assert(row?.noai === true, `最初のタブの保存で、端末の中の印が消えた（行：${JSON.stringify(row)}）`);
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
  await test('1', '友だちの時計が進んでいても、後から届いた印が効く', () => clockAhead(browser));
  await test('1b', '時計の進んだカードと印のカードをまとめて読んでも、印が残る', () => readTogether(browser));
  await test('1c', '再送されても印が残り、後のカードで外れる', () => markThroughReload(browser));
  await test('1d', '前の版の先の時刻の記録があっても、印が効く', () => oldRecord(browser));
  await test('1e', '削除して加え直しても、再送で印が消えない', () => removedAndAddedAgain(browser));
  await test('1f', '先の時刻のカードの印を後のカードで外せて、再送で戻らない', () => takenOffAfterAhead(browser));
  await test('2a', '時計の進んだ古いカードがあっても、新しい鍵の印が効く', () => movedAfterClockAhead(browser));
  await test('2b', 'ほかの端末で引っ越しを受け入れても、印が残る', () => movedOnOtherDevice(browser));
  await test('2c', '引っ越しの知らせが同期より後でも、印が残る', () => noticeAfterSync(browser));
  await test('3', '引き継いだ端末は、停止の時刻を新しくしない', () => stopKeepsItsTime(browser));
  await test('4', '転送を待つ間の読み直しは、確認が出る', () => reloadWhileForwarding(browser));
  await test('5', '印を持たないタブの保存で、印が消えない', () => otherTabSaves(browser));
} finally {
  await browser?.close();
  server?.close();
  relay?.kill();
}
console.log(`${results.filter(Boolean).length} passed, ${results.filter((r) => !r).length} failed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);
