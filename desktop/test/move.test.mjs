// Moving to a new account in the desktop app: the real Electron window, the dev relay on this PC, temporary folders and
// throwaway keys only. Needs the same test build as desktop.test.mjs (client/dist-test), with EXPO_PUBLIC_TEGAMI_TEST_HOOKS=1.
// Run: node test/move.test.mjs   (ONLY=<part of a name>, DIST=<another build>)
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLIENT = join(ROOT, '..', 'client');
const { generateSecretKey, getPublicKey, nip19 } = createRequire(join(CLIENT, 'package.json'))('nostr-tools');
const DIST = process.env.DIST || join(CLIENT, 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7465);
const RELAY = `http://localhost:${RELAY_PORT}`;
const ORIGIN = 'https://app.tegami.chat';
const electronPath = createRequire(import.meta.url)('electron');
const FAILED = '引っ越しが終わっていません';
const FIRST = 'main';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, msg, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(150)) if (await fn()) return;
  throw new Error(typeof msg === 'function' ? await msg() : msg);
}

const results = [];
async function test(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const userData = mkdtempSync(join(tmpdir(), 'tegami-move-'));
  const agents = mkdtempSync(join(tmpdir(), 'tegami-move-agents-'));
  const d = { userData, agents, app: null };
  try {
    await start(d);
    await fn(d);
    results.push([true, name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`FAIL ${name}\n     ${process.env.STACK ? e.stack : e.message}`);
  } finally {
    await d.app?.close().catch(() => {});
    for (const dir of [userData, agents]) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

/** Makes the page fail to store an added account's messages while __breakPut is set. */
const FAULTS = () => {
  if (window.__noPasskeys) return;
  // No passkey window of this PC may open: the pages see a device without passkeys.
  Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true });
  const none = () => Promise.reject(new DOMException('no passkeys in this test', 'NotSupportedError'));
  if (navigator.credentials) Object.defineProperty(navigator, 'credentials', { value: { create: none, get: none }, configurable: true });
  window.__noPasskeys = true;
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    if (window.__breakPut && typeof key === 'string' && /^tegami@[0-9a-z]+\.messages$/.test(key)) {
      window.__broke = (window.__broke || 0) + 1;
      throw new DOMException('full', 'QuotaExceededError');
    }
    return put.call(this, value, key);
  };
};

async function start(d) {
  d.app = await _electron.launch({
    executablePath: electronPath,
    args: [ROOT, `--user-data-dir=${d.userData}`],
    env: { ...process.env, TEGAMI_WEB_DIR: DIST, TEGAMI_TEST: '1', TEGAMI_AGENTS_ROOT: d.agents, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` },
  });
  await d.app.context().addInitScript(FAULTS);
  await d.app.firstWindow();
  await until(() => d.app.windows().some((w) => w.url().startsWith(ORIGIN)), 'the web app did not open');
  await until(async () => (await shell(d)).shown !== null, 'no account shows');
}
async function restart(d) {
  await d.app.close();
  await start(d);
}

/** What the shell holds: the accounts that have a view, and the one that shows. */
const shell = (d) => d.app.evaluate(() => ({ views: Object.keys(globalThis.__tegami.accountViews()), shown: globalThis.__tegami.shown() }));

/** The page of an account's view (null when it has none). */
async function pageOf(d, id) {
  const wcId = await d.app.evaluate((_e, id) => globalThis.__tegami.accountViews()[id]?.webContents.id ?? null, id);
  if (wcId === null) return null;
  for (const w of d.app.windows()) {
    if (!w.url().startsWith(ORIGIN)) continue;
    await w.evaluate(FAULTS).catch(() => {});
    const bw = await d.app.evaluateHandle(({ webContents }, id) => webContents.fromId(id), wcId);
    const mark = `m${Math.random()}`;
    await bw.evaluate((wc, m) => wc.executeJavaScript(`window.__mark=${JSON.stringify(m)};0`), mark);
    if ((await w.evaluate(() => window.__mark).catch(() => null)) === mark) return w;
  }
  return null;
}
async function shownPage(d) {
  let p = null;
  await until(async () => (p = await pageOf(d, (await shell(d)).shown)), 'the shown account has no page');
  await p.evaluate(FAULTS); // a page that loaded before addInitScript was there
  return p;
}

const button = (p, name) => p.getByRole('button', { name, exact: true }).last();
const text = (p) => p.evaluate(() => document.body?.innerText ?? '').catch(() => '');
const says = (p, s, ms = 20000) => until(async () => (await text(p)).includes(s), async () => `「${s}」が出ない（画面：${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)}）`, ms);
const list = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('tegami.accounts')));
const go = (p, path, id) => p.goto(`${ORIGIN}${path}?view=${id}`);
const isOpen = async (p) =>
  p.evaluate(() => {
    const t = document.body.innerText;
    return !!document.querySelector('[aria-label="友だち追加"], [role="tab"]') && !t.includes('アカウントを作成') && !t.includes('ロックを解除');
  }).catch(() => false);
async function waitOpen(p) {
  await until(async () => {
    const kept = button(p, '保管しました');
    if (await kept.isVisible().catch(() => false)) await kept.click().catch(() => {});
    if (await p.getByRole('heading', { name: 'プロフィールを設定' }).isVisible().catch(() => false)) {
      await p.getByPlaceholder('名前', { exact: true }).fill('テストB').catch(() => {});
      await button(p, '次へ').click().catch(() => {});
    }
    return isOpen(p);
  }, async () => `アカウントが開かない（画面：${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)}）`);
}
async function createPlain(p) {
  await button(p, 'アカウントを作成').click();
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
}
const messages = (p, id) =>
  p.evaluate(async (prefix) => {
    await __tegamiStore.flush();
    return JSON.parse(__tegamiStore.getItem(prefix + 'messages') ?? '[]');
  }, id === FIRST ? 'tegami.' : `tegami@${id}.`);
const hasKey = (p, id) => p.evaluate((x) => ['vault', 'device', 'account'].some((n) => localStorage.getItem((x === 'main' ? 'tegami.' : `tegami@${x}.`) + n) != null), id);
const relayList = async (what) => (await fetch(`${RELAY}/${what}`)).json();

/** An account with one friend, one message sent and a recovery code. */
async function mover(d) {
  const p = await shownPage(d);
  await button(p, 'アカウントを作成').waitFor();
  await createPlain(p);
  await go(p, '/add', FIRST);
  await says(p, 'マイQRコード');
  await p.getByPlaceholder('自分の名前').fill('テストA');
  const hex = nip19.decode((await text(p)).match(/npub1[0-9a-z]+/)[0]).data;
  const friend = getPublicKey(generateSecretKey());
  await p.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(`https://app.tegami.chat/i#${nip19.npubEncode(friend)}&n=${encodeURIComponent('テストC')}`);
  await button(p, '追加').click();
  await p.getByPlaceholder('メッセージ').waitFor();
  await p.getByPlaceholder('メッセージ').fill('ひっこし前の手紙');
  await button(p, '送る').click();
  await until(async () => (await messages(p, FIRST)).some((m) => m.text === 'ひっこし前の手紙' && !m.pending), 'the message was not sent');
  await go(p, '/settings/account', FIRST);
  await button(p, '復旧コードを作る').click();
  await until(async () => (await relayList('_backups')).length > 0, 'no recovery backup');
  await waitOpen(p).catch(() => {});
  const backups = (await relayList('_backups')).map((b) => b.id);
  return { hex, backups, ids: (await messages(p, FIRST)).map((m) => m.id) };
}

/** Starts the move and waits for the first screen of the new account. */
async function startMove(d) {
  const p = await shownPage(d);
  await go(p, '/settings/account', FIRST);
  await button(p, '新しいアカウントに引っ越す').click();
  await p.getByTestId('dialog').getByRole('button', { name: '引っ越す', exact: true }).click();
  await until(async () => (await shell(d)).shown !== FIRST, async () => `the new account does not show（画面：${(await text(p)).slice(0, 300)}）`, 60000);
  const q = await shownPage(d);
  await says(q, '新しいアカウントに引っ越します');
  return { p: q, id: (await shell(d)).shown };
}
async function openNew(p) {
  await button(p, 'この端末で使う').click();
  await button(p, 'パスキーを使わずに始める').click();
  await waitOpen(p);
}
async function moved(d, u, id) {
  const p = await shownPage(d);
  await until(async () => !(await list(p)).list.some((a) => a.id === FIRST), async () => `古いアカウントが端末から消えない（画面：${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)}）`, 60000);
  assert((await relayList('_deleted')).includes(u.hex), 'the old key is still at the relay');
  const now = (await messages(p, id)).map((m) => m.id);
  assert(u.ids.every((x) => now.includes(x)), 'the history is not in the new account');
  assert(!(await hasKey(p, FIRST)), 'the old key is still on this device');
  await until(async () => !(await shell(d)).views.includes(FIRST) && (await shell(d)).shown === id, async () => JSON.stringify(await shell(d)));
  return p;
}
/** Nothing of the old account was lost: key, history, relay, recovery backup. */
async function oldKept(p, u) {
  assert(await hasKey(p, FIRST), 'the old key is gone');
  assert(!(await relayList('_deleted')).includes(u.hex), 'the old key was deleted at the relay');
  const at = (await relayList('_backups')).map((b) => b.id);
  assert(u.backups.every((x) => at.includes(x)), 'the recovery backup is gone');
  assert(await p.evaluate(() => Object.keys(localStorage).some((k) => /^tegami\.recovery/.test(k))), 'the recovery record is gone');
}
async function oldOpens(d, u) {
  let p = null;
  await until(async () => (p = await pageOf(d, FIRST).catch(() => null)), 'the old account has no view');
  await waitOpen(p);
  const now = (await messages(p, FIRST)).map((m) => m.id);
  assert(u.ids.every((x) => now.includes(x)), 'the old history is gone');
  await oldKept(p, u);
  return p;
}

async function main() {
  assert(existsSync(join(DIST, 'index.html')), `No test build in ${DIST}`);
  const relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: CLIENT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
  try {
    await until(async () => (await fetch(`${RELAY}/`).catch(() => null))?.ok, 'relay did not start', 10000);

    await test('a move runs to its end, and the next start opens the new account', async (d) => {
      const u = await mover(d);
      const { p, id } = await startMove(d);
      await openNew(p);
      await moved(d, u, id);
      await restart(d);
      const q = await shownPage(d);
      await waitOpen(q);
      const s = await shell(d);
      assert(s.shown === id && s.views.length === 1, JSON.stringify(s));
      const now = (await messages(q, id)).map((m) => m.id);
      assert(u.ids.every((x) => now.includes(x)), 'the history is gone after a restart');
    });

    await test('the first screen of the new account is cancelled: the old account opens again as it was', async (d) => {
      const u = await mover(d);
      const { p, id } = await startMove(d);
      assert(!(await shell(d)).views.includes(FIRST), 'the old account opened by itself during the move');
      await d.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].setContentSize(600, 700));
      await button(p, 'キャンセル').click();
      await until(async () => (await shell(d)).shown === FIRST, 'the old account does not show');
      const q = await oldOpens(d, u);
      await until(async () => (await shell(d)).views.join() === FIRST, async () => JSON.stringify(await shell(d)));
      assert((await list(q)).list.map((a) => a.id).join() === FIRST, `the new account ${id} stays in the list`);
    });

    await test('a restart before the new key is made: the old account opens as it was, and the new one is gone', async (d) => {
      const u = await mover(d);
      await startMove(d);
      await restart(d);
      const q = await oldOpens(d, u);
      const s = await shell(d);
      assert(s.shown === FIRST && s.views.length === 1, JSON.stringify(s));
      assert((await list(q)).list.length === 1, 'the new account stays in the list');
    });

    await test('storing fails: the old account stays, and 「もう一度」 ends the move', async (d) => {
      const u = await mover(d);
      const { p, id } = await startMove(d);
      await p.evaluate(() => (window.__breakPut = true));
      await openNew(p);
      await says(p, FAILED, 40000);
      assert((await p.evaluate(() => window.__broke)) > 0, 'no write was made to fail');
      await oldKept(p, u);
      assert((await shell(d)).views.join() === id, 'the old account opened by itself during the move');
      await p.evaluate(() => (window.__breakPut = false));
      await button(p, 'もう一度').click();
      await moved(d, u, id);
    });

    await test('storing fails, then a restart: both accounts stay, and the old one opens with its history', async (d) => {
      const u = await mover(d);
      const { p, id } = await startMove(d);
      await p.evaluate(() => (window.__breakPut = true));
      await openNew(p);
      await says(p, FAILED, 40000);
      await restart(d);
      const q = await oldOpens(d, u);
      const s = await shell(d);
      assert(s.shown === FIRST && s.views.includes(id), JSON.stringify(s));
      assert(await hasKey(q, id), 'the key of the new account is gone');
      await wait(3000);
      await oldKept(q, u);
    });

    await test('storing fails, then the old account is opened: the move stops and both accounts stay', async (d) => {
      const u = await mover(d);
      const { p, id } = await startMove(d);
      await p.evaluate(() => (window.__breakPut = true));
      await openNew(p);
      await says(p, FAILED, 40000);
      await p.evaluate(() => (window.__breakPut = false));
      await p.evaluate((x) => window.tegamiDesktop.showAccount(x), FIRST);
      await until(async () => (await shell(d)).shown === FIRST, 'the old account does not show');
      const q = await oldOpens(d, u);
      await until(async () => !(await text(p)).includes(FAILED), 'the notice of the move stays');
      await wait(3000);
      await oldKept(q, u);
      assert(await hasKey(q, id), 'the key of the new account is gone');
    });

    await test('another account is on this device: it stays open, and the old account can stop the move from its view', async (d) => {
      const u = await mover(d);
      const a = await shownPage(d);
      await go(a, '/settings/account', FIRST);
      await a.evaluate(() => window.tegamiDesktop.showAccount('other1'));
      await until(async () => (await shell(d)).shown === 'other1', 'the other account does not show');
      await createPlain(await shownPage(d));
      const b = await pageOf(d, 'other1');
      await b.evaluate(() => window.tegamiDesktop.showAccount('main'));
      const first = await startMove(d);
      await wait(1500);
      let s = await shell(d);
      assert(!s.views.includes(FIRST) && s.views.includes('other1'), JSON.stringify(s));
      // The old account is opened from the other view before the new one has a key: the empty new account goes.
      await b.evaluate(() => window.tegamiDesktop.showAccount('main'));
      await until(async () => (await shell(d)).views.includes(FIRST), 'the old account has no view');
      await oldOpens(d, u);
      await until(async () => !(await shell(d)).views.includes(first.id), 'the empty new account stays');
      await until(async () => (await shell(d)).shown === FIRST, 'the old account does not show');
      // And now to the end.
      const second = await startMove(d);
      await openNew(second.p);
      await moved(d, u, second.id);
      await until(async () => (await shell(d)).views.includes('other1'), 'the other account lost its view');
      await restart(d);
      s = await shell(d);
      assert(s.shown === second.id, `the next start opens another account: ${JSON.stringify(s)}`);
      assert(await hasKey(await shownPage(d), 'other1'), 'the key of the other account is gone');
    });
  } finally {
    relay.kill();
  }
  const failed = results.filter(([ok]) => !ok).length;
  console.log(`${results.length - failed} / ${results.length} ok`);
  process.exit(failed || !results.length ? 1 : 0);
}

await main();
