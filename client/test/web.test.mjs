// End-to-end tests for starting and opening a Tegami account in a real browser.
//
// Chrome is driven by Playwright. Passkeys come from Chrome's virtual authenticator
// (DevTools WebAuthn domain), so no real passkey is created. Behaviour of providers
// that the virtual authenticator cannot imitate (a password manager that returns no
// PRF result, a cancelled prompt) is reproduced by wrapping navigator.credentials.
//
// Run:  node test/run-web.mjs   (one build, both widths, in parallel groups)
//       node test/web.test.mjs [--narrow] [--skip-build]   (one group, in order)
// Env:  ONLY=<part of a name>|<…>   only the matching tests
//       ONLY_EXACT=<JSON array>     only the tests with exactly these names
//       SHARD=i/n                   only group i (from 1) of n of the matching tests
//       RESULTS_FILE=<path>         name, result, seconds and error of each test, as JSON
// Also: --list (prints the names that would run, as JSON) and --build-only.
// Needs Google Chrome installed. Set CHROME_PATH to use another Chromium build.

import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { chromium } from 'playwright-core';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-test');
// A second build of the web app as the public browser version is built: no AI_FEATURES setting
// (the browser then shows messaging only). Inside dist-test so no new ignore rule is needed.
const DIST_NOAI = join(DIST, 'messaging-only');
const NOAI_PORT = Number(process.env.NOAI_PORT || 8767);
const NOAI_ORIGIN = `http://localhost:${NOAI_PORT}`;
// Ports can be moved when another copy of these tests runs at the same time.
const RELAY_PORT = Number(process.env.RELAY_PORT || 7448);
const WEB_PORT = Number(process.env.WEB_PORT || 8766);
const ORIGIN = `http://localhost:${WEB_PORT}`;
// "Tegamiへの意見" goes to this key in the test build (the official account's key otherwise).
const FEEDBACK_SK = new Uint8Array(32).fill(7);
const FEEDBACK_HEX = getPublicKey(FEEDBACK_SK);
const CHROME =
  process.env.CHROME_PATH ??
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].find((p) => existsSync(p));

// ---------- setup ----------

function sh(cmd, args, env) {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'inherit', shell: true });
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });
}

// The builds carry the relay's address (localhost:<port>). The port they were made with is kept
// here, so that one build can be served to groups that each have a relay on another port.
const BUILD_RECORD = join(DIST, 'build.json');
function builtRelayPort() {
  try {
    return JSON.parse(readFileSync(BUILD_RECORD, 'utf8')).relayPort;
  } catch {
    return null;
  }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf' };
function serve(dist = DIST, port = WEB_PORT) {
  const built = builtRelayPort();
  const builtAddress = built && built !== RELAY_PORT ? new RegExp(`localhost:${built}(?!\\d)`, 'g') : null;
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, ORIGIN).pathname);
    let file = join(dist, path);
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    if (builtAddress && ['.js', '.html'].includes(extname(file))) res.end(readFileSync(file, 'utf8').replace(builtAddress, `localhost:${RELAY_PORT}`));
    else createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(port, () => ok(server)));
}

// ---------- helpers ----------

/** Options for Chrome's virtual authenticator. */
const AUTH = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };

/**
 * Wraps navigator.credentials in the page to imitate providers.
 *   stripCreatePrf: 'results' removes the PRF output at create (provider returns it only on use)
 *                   'all'     removes the PRF extension result entirely (provider ignores PRF)
 *   failCreate / failGet:     throw NotAllowedError (user cancelled, or provider cannot find the passkey)
 *   noWebAuthn:               the browser has no WebAuthn at all
 */
function wrapper(opts) {
  return `(() => {
    window.__wrap = ${JSON.stringify(opts)};
    window.__calls = { create: 0, get: 0 };
    if (window.__wrap.noWebAuthn) { delete window.PublicKeyCredential; return; }
    const c = navigator.credentials;
    const create = c.create.bind(c), get = c.get.bind(c);
    const deny = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
    c.create = async (args) => {
      const o = window.__wrap;
      window.__calls.create++;
      if (o.failCreate) return deny();
      const cred = await create(args);
      if (!o.stripCreatePrf) return cred;
      const ext = cred.getClientExtensionResults();
      const out = { ...ext };
      if (o.stripCreatePrf === 'all') delete out.prf; else out.prf = { enabled: true };
      cred.getClientExtensionResults = () => out;
      return cred;
    };
    c.get = async (args) => {
      const o = window.__wrap;
      window.__calls.get++;
      if (o.failGet) return deny();
      return get(args);
    };
  })();`;
}

// Records every peer connection and every event the page sends, for the call tests.
const RECORDER = `(() => {
  window.__pcs = [];
  const PC = window.RTCPeerConnection;
  if (PC) {
    window.RTCPeerConnection = function (...a) { const pc = new PC(...a); window.__pcs.push(pc); return pc; };
    window.RTCPeerConnection.prototype = PC.prototype;
  }
  window.__sent = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    try { const m = JSON.parse(d); if (m[0] === 'EVENT') window.__sent.push(m[1]); } catch {}
    return send.call(this, d);
  };
})();`;

// SHOTS=<folder> saves screenshots of the screens new words appear on (for reviewing the
// wording before a release), with a shots.json that says what each one shows.
const SHOTS = process.env.SHOTS;
// --narrow runs every test in a phone-sized window (the one-column screens); without it the
// window is 1280 wide (the desktop layout: rail, chat list and the open chat side by side).
const NARROW = process.argv.includes('--narrow') || !!SHOTS;
const shotList = [];
async function shot(page, name, note) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  const file = `${String(shotList.length + 1).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: join(SHOTS, file) });
  shotList.push({ file, note });
}
/** A browser dialog (confirm) cannot be photographed: its words are kept instead. */
function shotDialog(name, message, note) {
  if (SHOTS) shotList.push({ dialog: message, name, note });
}

/**
 * Desktop layout: the chat list stays on screen beside the open chat, so a message or a name can
 * be both in a list row (its preview) and in the open screen. The list comes first in the page,
 * so the tests' text lookups take the last match: the one on the open screen.
 */
function preferOpenScreen(page) {
  const find = page.getByText.bind(page);
  page.getByText = (...args) => find(...args).last();
}

async function newUser(browser, { prf = true, wrap = {}, authenticator = true, origin = ORIGIN, desktop = false, askName = false } = {}) {
  const context = await browser.newContext({
    ...(SHOTS ? { viewport: { width: 390, height: 760 }, deviceScaleFactor: 2 } : NARROW ? { viewport: { width: 390, height: 760 } } : { viewport: { width: 1280, height: 800 } }),
    ...(CHAT_SHOTS ? { deviceScaleFactor: 2 } : {}),
  });
  await context.addInitScript(wrapper(wrap));
  await context.addInitScript(RECORDER);
  // The first account is asked for a name once (and the name goes out in profile cards); most tests are about something else, so it counts as asked.
  if (!askName) await context.addInitScript(() => { try { localStorage.setItem('tegami.nameAsked', 'true'); } catch {} });
  // The desktop app's preload marks its window like this (desktop/preload.js).
  if (desktop) await context.addInitScript(() => { window.tegamiDesktop = { desktop: true }; });
  const page = await context.newPage();
  // The app writes what it keeps a moment after the change (it is encrypted first). A test that opens another
  // address right after a change reloads the page, so wait for the writes: a person moves inside the app instead.
  for (const how of ['goto', 'reload']) {
    const go = page[how].bind(page);
    page[how] = async (...args) => {
      await page.evaluate(() => globalThis.__tegamiStore?.flush()).catch(() => {});
      return go(...args);
    };
  }
  if (!NARROW) preferOpenScreen(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  let authenticatorId = null;
  if (authenticator) ({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { ...AUTH, hasPrf: prf } }));
  page.on('pageerror', (e) => console.log('    page error:', e.message));  await page.goto(origin + '/');
  return { context, page, cdp, authenticatorId };
}

const text = (page) => page.evaluate(() => document.body.innerText);
const storage = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
/** The names kept in the encrypted store (IndexedDB "tegami-store"), listed without opening anything. */
const sealedNames = (page) =>
  page.evaluate(
    () =>
      new Promise((ok, fail) => {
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
      }),
  );
/**
 * Where a piece of text shows up as it is on this device: in localStorage, or in the raw bytes
 * of IndexedDB "tegami-store" and "tegami-files" (the encrypted records and files).
 */
const leaks = (page, needle) =>
  page.evaluate(async (needle) => {
    const bytes = new TextEncoder().encode(needle);
    const has = (hay) => {
      outer: for (let i = 0; i + bytes.length <= hay.length; i++) {
        for (let j = 0; j < bytes.length; j++) if (hay[i + j] !== bytes[j]) continue outer;
        return true;
      }
      return false;
    };
    const found = [];
    for (const [k, v] of Object.entries(localStorage)) if (v.includes(needle)) found.push(`localStorage ${k}`);
    for (const [db, store] of [['tegami-store', 'records'], ['tegami-files', 'files']]) {
      const d = await new Promise((ok, fail) => {
        const r = indexedDB.open(db, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(store);
        r.onsuccess = () => ok(r.result);
        r.onerror = () => fail(r.error);
      });
      const rows = await new Promise((ok, fail) => {
        const out = [];
        const c = d.transaction(store).objectStore(store).openCursor();
        c.onsuccess = () => {
          if (c.result) {
            out.push([c.result.key, c.result.value]);
            c.result.continue();
          } else ok(out);
        };
        c.onerror = () => fail(c.error);
      });
      d.close();
      for (const [key, value] of rows) {
        let hay;
        if (value instanceof Blob) hay = new Uint8Array(await value.arrayBuffer());
        else if (value && value.ct instanceof Uint8Array) hay = value.ct;
        else hay = new TextEncoder().encode(JSON.stringify(value));
        if (has(hay)) found.push(`${db} ${key}`);
      }
    }
    return found;
  }, needle);
const calls = (page) => page.evaluate(() => window.__calls);
const button = (page, name) => page.getByRole('button', { name, exact: true });
/** After a page load of a passkey account: unlocks when the lock screen shows, then waits for the text. */
/** The first heading of the account page: a desktop's settings screen keeps the list of accounts in the app's settings. */
const ACCOUNT_PAGE = NARROW ? 'この端末のアカウント' : 'この端末の鍵';
const gotoOpen = async (page, path, expect) => {
  await page.goto(ORIGIN + path);
  await page.waitForFunction((e) => document.body.innerText.includes('ロックを解除') || document.body.innerText.includes(e), expect, { timeout: 15000 });
  if ((await page.evaluate(() => document.body.innerText)).includes('ロックを解除')) await page.getByRole('button', { name: 'ロックを解除', exact: true }).click();
  await page.waitForFunction((e) => document.body.innerText.includes(e), expect, { timeout: 15000 });
};
/** Gives up adding an account: キャンセル on a phone; on a desktop the rail is the way back (its first account button, no キャンセル). */
const giveUpAdding = (page) =>
  NARROW
    ? button(page, 'キャンセル').click()
    : page.locator('[role="button"][aria-label]:not([aria-label="アカウントを追加"]):not([aria-label="設定"])').first().click();
/** A tab of the phone's bottom bar (トーク, AI, 設定). */
const tabBtn = (page, name) => page.getByRole('tab', { name: new RegExp('^' + name) });
/** The switch at the top left of the chat list (トーク, 友だち): in the トーク tab on a phone, in the list column on a desktop. */
const listBtn = (page, name) => page.getByTestId('list-switch').getByRole('tab', { name, exact: true });
/** Shows the chat list or the friends list. */
const goList = async (page, name) => {
  await closeSettingsWindowIfOpen(page);
  await listBtn(page, name).click();
};
/** Desktop: shuts the settings window when it is open (the list behind it cannot be reached through it). */
const closeSettingsWindowIfOpen = async (page) => {
  if (!NARROW && (await page.getByRole('region', { name: '設定' }).count())) {
    await page.getByRole('button', { name: '設定を閉じる', exact: true }).click();
    await page.getByRole('region', { name: '設定' }).waitFor({ state: 'detached' });
  }
};
/** Waits until the open account has this name (the account button says only that it switches). */
const waitAccount = (page, name) =>
  page.waitForFunction((n) => { const i = JSON.parse(localStorage.getItem('tegami.accounts') || '{}'); return (i.list || []).some((a) => a.id === i.current && a.name === n); }, name, { timeout: 15000 });
/** Opens the list of accounts: the account button in a phone's header; on a desktop the account page (the rail has the accounts themselves). */
/** A button of the open screen: on a desktop the list column (the 友だちAI tab) may have a button of the same name. */
const mainButton = (page, name) => (NARROW ? button(page, name) : page.getByRole('main').or(page.getByRole('region', { name: '設定' })).getByRole('button', { name, exact: true }));
/** Back one screen: the browser's back on a phone, the arrow at the top left of the settings window or of the details column on a desktop. */
const back = (page) => (NARROW ? page.goBack() : button(page, '戻る').click());
const openAccountList = (page) => (NARROW ? button(page, 'アカウントを切り替える').click() : page.goto(ORIGIN + '/accounts'));
/** Desktop: the account row at the top of the list column (it opens that account's settings). */
const accountHead = (page) => page.getByRole('button', { name: /^(?!アプリ).+の設定$/ });
/** Opens the AI screen: the bottom bar's AI tab on a phone, the 友だちAI item of the account's settings on a desktop. */
const openAi = async (page) => {
  if (NARROW) return tabBtn(page, 'AI').click();
  await openSettingsWindow(page);
  await page.getByRole('region', { name: '設定' }).getByRole('button', { name: '友だちAI', exact: true }).click();
};
/** Desktop: opens the open account's settings (the account row at the top of the list column) on its first item. */
const openSettingsWindow = async (page) => {
  const region = page.getByRole('region', { name: '設定' });
  if (await region.count()) {
    // The app's settings cover the account row: shut them first.
    if ((await region.getByRole('banner').getByRole('heading').innerText()).trim() !== '設定') return;
    await button(page, '設定を閉じる').click();
    await region.waitFor({ state: 'detached' });
  }
  await accountHead(page).click();
  await region.waitFor();
};
/** Desktop: opens the app's settings (the gear at the bottom of the rail) on its first item (the accounts). */
const openAppSettings = async (page) => {
  const gear = page.getByRole('button', { name: 'アプリの設定', exact: true });
  if ((await page.getByRole('region', { name: '設定' }).count()) && (await gear.getAttribute('aria-current')) === 'page') return;
  await gear.click();
  await page.getByRole('region', { name: '設定' }).waitFor();
};
/** Desktop: the トーク tab of the list column goes back to the chat list (without a reload, so a locked passkey account stays open). */
const openChats = async (page) => {
  await closeSettingsWindowIfOpen(page);
  await listBtn(page, 'トーク').click();
};
/** The page with the list of accounts: the settings tab's アカウント row on a phone, the app settings' アカウント item on a desktop. */
const openAccountPage = async (page) => {
  if (NARROW) return page.getByRole('button', { name: 'アカウント', exact: true }).last().click();
  await openAppSettings(page);
  await page.getByRole('region', { name: '設定' }).getByRole('button', { name: 'アカウント', exact: true }).first().click();
};
/** Opens the account's devices, key and call relay page: the settings tab on a phone, the ほかの端末と鍵 item on a desktop. */
const openKeys = (page) => (NARROW ? openSettings(page) : openSettings(page, 'ほかの端末と鍵'));
/** Opens the log out confirmation of the open account: the account page's button on a phone, the account's row in the app settings on a desktop (or the one named). */
const startLogout = async (page, name) => {
  if (NARROW) {
    await gotoOpen(page, '/settings/account', ACCOUNT_PAGE);
    return button(page, 'ログアウト').click();
  }
  await openAccountPage(page);
  await page.getByRole('region', { name: '設定' }).getByRole('button', { name: name ? `ログアウト（${name}）` : /^ログアウト（/ }).first().click();
};
/** Up to the top list of the settings: back on a phone; on a desktop the items are always there, so nothing to do. */
const toSettingsList = (page) => (NARROW ? button(page, '戻る').click() : Promise.resolve());
/** Opens one item of the settings (a desktop); a phone's one list has them all, so it opens the settings tab. The app's items are on the rail's gear, the account's on the account row. */
const APP_ITEMS = ['アカウント', 'このパソコンの友だちAI', '画面の色', '利用規約とポリシー'];
const openItem = async (page, name) => {
  if (NARROW) return openSettings(page);
  if (APP_ITEMS.includes(name)) await openAppSettings(page);
  else await openSettingsWindow(page);
  await page.getByRole('region', { name: '設定' }).getByRole('button', { name, exact: true }).first().click();
};
/** Opens the account's settings: the bottom bar's tab on a phone; on a desktop the account row (an item of it when named), and the accounts list for 「アカウント」. */
const openSettings = async (page, part) => {
  if (NARROW) {
    await tabBtn(page, '設定').click();
    if (part) await page.getByRole('button', { name: part, exact: true }).last().click();
    return;
  }
  if (part === 'アカウント') return openAccountPage(page);
  await openSettingsWindow(page);
  const item = { プライバシー: 'プライバシーとブロック' }[part] ?? part;
  if (item) await page.getByRole('region', { name: '設定' }).getByRole('button', { name: item, exact: true }).first().click();
};
/** Where the person's details are: a screen of their own on a phone, a column beside the chat on a desktop. */
const infoArea = (page) => (NARROW ? page : page.getByRole('complementary'));
/** Leaves the person's details: back on a phone, the close button of the column on a desktop. */
const closeInfo = (page) => button(page, NARROW ? '戻る' : '閉じる').click();

/** The first screen of a new account asks for a name (and a picture, which is not needed): most tests just give one. */
async function giveName(page, name = 'なまえ') {
  await page.getByPlaceholder('名前', { exact: true }).fill(name);
  await page.getByRole('button', { name: '次へ', exact: true }).click();
}
async function waitOpen(page) {
  const skip = page.getByRole('heading', { name: 'プロフィールを設定' });
  const isOpen = () =>
    page.evaluate(() => {
      const t = document.body.innerText;
      // The recovery code and the name screen lie over the chat list: looked at in the same go, since either can
      // appear between the checks above and this one.
      const covered = ['アカウントを作成', 'ロックを解除', 'プロフィールを設定', '保管しました'].some((w) => t.includes(w));
      return !!document.querySelector('[aria-label="友だち追加"], [role="tab"]') && !covered;
    });
  const kept = page.getByRole('button', { name: '保管しました', exact: true });
  for (const end = Date.now() + 15000; Date.now() < end; ) {
    // A new account's recovery code comes first; most tests do not care about it.
    if (await kept.isVisible().catch(() => false)) await kept.click().catch(() => {});
    // A new account is asked for a name first; most tests do not care about it.
    else if (await skip.isVisible().catch(() => false)) await giveName(page).catch(() => {});
    else if (await isOpen().catch(() => false)) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`account did not open (page: ${(await text(page)).replace(/\s+/g, ' ').slice(0, 160)})`);
}
/** A new account asks for a name first; tests that open an invite link right after starting skip it. */
async function skipName(page) {
  const skip = page.getByRole('heading', { name: 'プロフィールを設定' });
  const kept = page.getByRole('button', { name: '保管しました', exact: true });
  if (await kept.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await kept.click();
  await skip.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  if (await skip.isVisible().catch(() => false)) await giveName(page);
}
/** The moving link's key leaves the address bar (within a moment of loading). */
async function keyLeavesAddressBar(page) {
  for (let i = 0; i < 30; i++) {
    if (!page.url().includes('k=')) return true;
    await page.waitForTimeout(100);
  }
  return false;
}
async function waitText(page, s) {
  try {
    await page.waitForFunction((s) => document.body.innerText.includes(s), s, { timeout: 15000 });
  } catch {
    throw new Error(`text not shown: ${s} (page: ${(await text(page)).replace(/\s+/g, ' ').slice(0, 160)})`);
  }
}
/** No 64-character hex string (a raw secret key) anywhere in localStorage. */
async function noRawKey(page) {
  const all = JSON.stringify(await storage(page));
  return !/"secretHex"/.test(all);
}

// ---------- calls ----------

/** Someone who starts without a passkey (fast) and has a name on their invite link. */
async function person(browser, name) {
  const u = await newUser(browser, { prf: false });
  await button(u.page, 'アカウントを作成').click();
  await button(u.page, 'パスキーを使わずに始める').click();
  await waitOpen(u.page);
  await u.page.goto(ORIGIN + '/add');
  await waitText(u.page, 'マイQRコード');
  await u.page.getByPlaceholder('自分の名前').fill(name);
  u.link = (await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
  u.hex = nip19.decode(u.link.match(/npub1[0-9a-z]+/)[0]).data;
  return u;
}
/** u adds other (a person or an invite link) as a friend and ends up in the chat with them. */
async function befriend(u, other) {
  await u.page.goto(ORIGIN + '/add');
  await waitText(u.page, 'マイQRコード');
  await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(typeof other === 'string' ? other : other.link);
  await button(u.page, '追加').click();
  await u.page.getByPlaceholder('メッセージ').waitFor();
}
/** u marks a friend as their own AI: the switch 自分の友だちAI in the chat's info, and its confirm. */
async function markMyAi(u, hex, shotName) {
  await u.page.goto(`${ORIGIN}/chat/${hex}`);
  await button(u.page, 'メニュー').click();
  await u.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
  await waitText(u.page, 'を自分の友だちAIにしますか？');
  if (shotName) await shot(u.page, shotName, '自分の友だちAIにする前の確認');
  await button(u.page, '自分の友だちAIにする').click();
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), hex, { timeout: 10000 });
}
/** u adds an AI by its invite link and marks it as their own AI. */
async function befriendMyAi(u, link) {
  await befriend(u, link);
  await markMyAi(u, nip19.decode(link.match(/npub1[0-9a-z]+/)[0]).data);
}
const pcState = (page) => page.evaluate(() => window.__pcs.map((p) => p.connectionState));
async function waitConnected(page) {
  try {
    await page.waitForFunction(() => window.__pcs.some((p) => p.connectionState === 'connected'), null, { timeout: 20000 });
  } catch {
    throw new Error(`not connected: ${JSON.stringify(await pcState(page))}`);
  }
}
async function noText(page, s, ms) {
  await page.waitForTimeout(ms);
  assert(!(await text(page)).includes(s), `"${s}" is shown`);
}

/** Registers `secret` with the dev relay as if invited (so it may write). */
const devTrust = (secret) =>
  fetch(`http://localhost:${RELAY_PORT}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: getPublicKey(secret) }) });
/** From now on, keys that register without an invite are open keys (true), or invited (false). */
const devOpen = (on) => fetch(`http://localhost:${RELAY_PORT}/_open`, { method: 'POST', body: JSON.stringify({ on }) });
/** Sends one event to the dev relay as `secret` (logs in with NIP-42 first; registers it as invited). */
async function relaySend(secret, event) {
  await devTrust(secret);
  return new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
    const timer = setTimeout(() => (ws.close(), fail(new Error('relay did not answer'))), 5000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m[0] === 'AUTH') {
        const auth = finalizeEvent(
          { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' },
          secret,
        );
        ws.send(JSON.stringify(['AUTH', auth]));
      } else if (m[0] === 'OK' && m[1] !== event.id) {
        ws.send(JSON.stringify(['EVENT', event]));
      } else if (m[0] === 'OK') {
        clearTimeout(timer);
        ws.close();
        m[2] ? ok() : fail(new Error(m[3]));
      }
    });
  });
}
/** A call signal from `secret` to `to`, written `age` seconds ago, in an envelope the relay still hands out. */
function signalFrom(secret, to, data, age = 0) {
  const now = Math.floor(Date.now() / 1000);
  const rumor = nip59.createRumor({ kind: 25050, content: JSON.stringify(data), tags: [['p', to]], created_at: now - age }, secret);
  const seal = nip59.createSeal(rumor, secret, to);
  const k = generateSecretKey();
  return finalizeEvent(
    {
      kind: 1059,
      created_at: now,
      tags: [['p', to], ['expiration', String(now + 60)]],
      content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, to)),
    },
    k,
  );
}

// ---------- the dev relay (stopped and started again by the outbox tests) ----------

let relay = null;
async function startRelay() {
  relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${RELAY_PORT}/`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the dev relay did not start');
}
async function stopRelay() {
  const r = relay;
  relay = null;
  if (!r || r.exitCode !== null) return;
  await new Promise((ok) => {
    r.once('exit', ok);
    r.kill();
  });
}
/** Every envelope on the dev relay addressed to this pubkey (read with a throwaway login). */
function envelopesFor(hex, { loud = false } = {}) {
  const secret = generateSecretKey();
  return new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
    const found = [];
    const timer = setTimeout(() => (ws.close(), fail(new Error('relay did not answer'))), 5000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m[0] === 'AUTH') {
        const auth = finalizeEvent(
          { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' },
          secret,
        );
        ws.send(JSON.stringify(['AUTH', auth]));
      } else if (m[0] === 'OK') {
        ws.send(JSON.stringify(['REQ', 'q', { kinds: [1059], '#p': [hex] }]));
      } else if (m[0] === 'EVENT') {
        found.push(m[2]);
      } else if (m[0] === 'EOSE') {
        clearTimeout(timer);
        ws.close();
        // loud: only what rings (messages), not the quiet records an account sends to its own key (its devices, its lists).
        ok(loud ? found.filter((e) => !e.tags.some((t) => t[0] === 't' && t[1] === 'quiet')) : found);
      }
    });
  });
}
/** The count once it has stopped changing (a device's record to its own key goes out a few seconds after it opens). */
async function settledEnvelopes(hex) {
  let last = -1;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const n = (await envelopesFor(hex)).length;
    if (i >= 3 && n === last) return n;
    last = n;
  }
  return last;
}
const unreadBadges = (page) => page.locator('[data-testid="unread"]');
/** A chat message (kind 14) from `secret` to `to`, as another Nostr app would write it. */
function rumorTo(secret, to, content, tags = [], created_at = Math.floor(Date.now() / 1000)) {
  return nip59.createRumor({ kind: 14, content, tags: [['p', to], ...tags], created_at }, secret);
}
function wrapTo(secret, to, rumor) {
  return nip59.createWrap(nip59.createSeal(rumor, secret, to), to);
}
/** Every message the dev relay holds for `secret`, opened. Waits until `ready(messages)`. */
async function inboxOf(secret, ready = () => true) {
  const me = getPublicKey(secret);
  for (let i = 0; i < 50; i++) {
    const wraps = await new Promise((ok, fail) => {
      const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
      const got = [];
      const timer = setTimeout(() => (ws.close(), fail(new Error('relay did not answer'))), 5000);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m[0] === 'AUTH') {
          const auth = finalizeEvent(
            { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' },
            secret,
          );
          ws.send(JSON.stringify(['AUTH', auth]));
        } else if (m[0] === 'OK') {
          ws.send(JSON.stringify(['REQ', 'inbox', { kinds: [1059], '#p': [me] }]));
        } else if (m[0] === 'EVENT') {
          got.push(m[2]);
        } else if (m[0] === 'EOSE') {
          clearTimeout(timer);
          ws.close();
          ok(got);
        }
      });
    });
    const opened = wraps.flatMap((w) => {
      try {
        return [nip59.unwrapEvent(w, secret)];
      } catch {
        return [];
      }
    });
    if (ready(opened)) return opened;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the messages did not reach the relay');
}


// CHAT_SHOTS=<folder> saves photos of the chat screens (phone and wide, dark and light) for comparing with the model.
const CHAT_SHOTS = process.env.CHAT_SHOTS;
async function chatShot(page, name, { w = 390, h = 844, dark = true, settle = 600 } = {}) {
  if (!CHAT_SHOTS) return;
  mkdirSync(CHAT_SHOTS, { recursive: true });
  const size = page.viewportSize();
  // A different width is a different layout (the chat opens again): the caller opens the chat after changing it.
  if (size.width !== w || size.height !== h) await page.setViewportSize({ width: w, height: h });
  await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
  await page.waitForTimeout(settle);
  await page.screenshot({ path: join(CHAT_SHOTS, `${name}-${dark ? 'dark' : 'light'}-${w}.png`) });
}
/**
 * Rewrites the times of the messages kept on this device (the test build can read and write its
 * store): `plan` maps a text to its new time; `fillerTimes` adds one older message each, so the list can scroll.
 */
async function retime(page, plan, fillerTimes = [], patch = {}) {
  await page.evaluate(
    async ({ plan, fillerTimes, patch }) => {
      const list = JSON.parse(__tegamiStore.getItem('tegami.messages'));
      const base = list.find((m) => !m.notice && !m.call && m.from !== list[0].from) ?? list[0];
      // (Called again, it replaces the fillers instead of adding more with the same ids.)
      const filler = fillerTimes.map((at, i) => ({ ...base, id: `fill-${String(i).padStart(3, "0")}`.padEnd(64, "0"), text: `ふつう${i}`, at }));
      const out = [...list.filter((m) => !m.id.startsWith('fill-')).map((m) => ({ ...m, ...(m.text in plan ? { at: plan[m.text] } : {}), ...(patch[m.text] ?? {}) })), ...filler].sort((x, y) => x.at - y.at);
      __tegamiStore.setItem('tegami.messages', JSON.stringify(out));
      await __tegamiStore.flush();
    },
    { plan, fillerTimes, patch },
  );
  await page.reload();
}

// ---------- tests ----------

const LIST = process.argv.includes('--list');
const ONLY_EXACT = process.env.ONLY_EXACT ? new Set(JSON.parse(process.env.ONLY_EXACT)) : null;
const SHARD = parseShard(process.env.SHARD);
const RESULTS_FILE = process.env.RESULTS_FILE;
function parseShard(value) {
  if (!value) return null;
  const [, i, n] = /^(\d+)\/(\d+)$/.exec(value) ?? [];
  if (!(Number(i) >= 1 && Number(i) <= Number(n))) throw new Error(`SHARD must be i/n with 1 <= i <= n: ${value}`);
  return { i: Number(i), n: Number(n) };
}

const results = [];
const records = [];
const listed = [];
let matched = 0;
const saveRecords = () => RESULTS_FILE && writeFileSync(RESULTS_FILE, JSON.stringify(records, null, 1));
/** `skip`: the test is not run but still counts, so the groups of SHARD stay the same. */
async function test(name, fn, { skip = false } = {}) {
  // ONLY=<part of a name> runs just the matching tests (several parts: a|b).
  if (process.env.ONLY && !process.env.ONLY.split('|').some((part) => name.includes(part))) return;
  if (ONLY_EXACT && !ONLY_EXACT.has(name)) return;
  const index = matched++;
  if (SHARD && index % SHARD.n !== SHARD.i - 1) return;
  if (LIST) return void listed.push(name);
  if (skip) return;
  const picked = process.env.ONLY || ONLY_EXACT;
  const started = Date.now();
  const record = (ok, error) => {
    results.push([name, ok]);
    records.push({ name, ok, seconds: (Date.now() - started) / 1000, error });
    saveRecords();
  };
  try {
    await fn();
    record(true);
    console.log(`  ok    ${name}`);
  } catch (e) {
    record(false, String(e.message));
    console.log(`  FAIL  ${name}\n        ${e.message.split("\n").slice(0, picked ? 8 : 1).join("\n        ")}${picked ? "\n" + String(e.stack).split("\n").filter((l) => l.includes("web.test.mjs")).slice(0, 2).join("\n") : ""}`);
  }
}
/** A choice is shown only once it is written to the device: wait for that before leaving the screen. */
async function picked(radio) {
  for (const end = Date.now() + 15000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if ((await radio.getAttribute('aria-checked')) === 'true') return;
  throw new Error('the choice did not become checked');
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  if (!CHROME && !LIST) throw new Error('Google Chrome not found. Set CHROME_PATH.');
  if (!LIST) console.log(NARROW ? 'window: 390 x 760 (phone layout)' : 'window: 1280 x 800 (desktop layout)');
  if (!LIST && !process.env.SKIP_BUILD && !process.argv.includes('--skip-build')) {
    rmSync(BUILD_RECORD, { force: true });
    await sh('npx', ['expo', 'export', '--platform', 'web', '--output-dir', 'dist-test', '--clear'], {
      EXPO_PUBLIC_TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`,
      EXPO_PUBLIC_TEGAMI_FILES: `http://localhost:${RELAY_PORT}`,
      EXPO_PUBLIC_TURNSTILE_SITEKEY: '',
      EXPO_PUBLIC_TEGAMI_TEST_HOOKS: '1',
      // Every AI stage open, so the tests reach sending without asking, other AIs and AI in a
      // group (the app itself works at stage 2: lib/ai-permissions.ts AI_STAGE).
      EXPO_PUBLIC_TEGAMI_AI_STAGE: '3',
      // These tests are about the AI screens, so they are shown (the public browser version hides them).
      EXPO_PUBLIC_TEGAMI_AI_FEATURES: '1',
      EXPO_PUBLIC_TEGAMI_FEEDBACK: FEEDBACK_HEX,
    });
    // The public browser version: AI_FEATURES not set. Built into a folder of the first build.
    await sh('npx', ['expo', 'export', '--platform', 'web', '--output-dir', 'dist-test/messaging-only', '--clear'], {
      EXPO_PUBLIC_TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`,
      EXPO_PUBLIC_TEGAMI_FILES: `http://localhost:${RELAY_PORT}`,
      EXPO_PUBLIC_TURNSTILE_SITEKEY: '',
      EXPO_PUBLIC_TEGAMI_TEST_HOOKS: '1',
      EXPO_PUBLIC_TEGAMI_AI_STAGE: '3',
      EXPO_PUBLIC_TEGAMI_AI_FEATURES: '',
      EXPO_PUBLIC_TEGAMI_FEEDBACK: FEEDBACK_HEX,
    });
    writeFileSync(BUILD_RECORD, JSON.stringify({ relayPort: RELAY_PORT }));
  }
  if (process.argv.includes('--build-only')) return;
  saveRecords();
  let server = null;
  let browser = null;
  if (!LIST) {
    await startRelay();
    server = await serve();
    console.log(`relay on port ${RELAY_PORT}, app on ${WEB_PORT} (built for relay port ${builtRelayPort() ?? 'unknown'})`);
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: !process.env.HEADED,
      // Calls: a fake camera and microphone, allowed without asking.
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    });
  }

  try {
    // The public browser version shows messaging only (lib/features.ts). Needs the second build.
    await test('Messaging-only build: no way into AI on any screen, AI addresses lead back to the list, protections stay', async () => {
      const noai = await serve(DIST_NOAI, NOAI_PORT);
      try {
        const u = await newUser(browser, { prf: false, origin: NOAI_ORIGIN });
        const p = u.page;
        const aiWords = async () => (await text(p)).match(/AIの|AIで|AIに|自分の友だちAI|AIを|AI友だち|友だちAI|下書き|動いている|止まっている/g) ?? [];
        // The first screen does not offer AI.
        await waitText(p, 'アカウントを作成');
        assert(!(await text(p)).includes('AIを自由に使う'), 'the first screen offers AI');
        await button(p, 'アカウントを作成').click();
        await button(p, 'パスキーを使わずに始める').click();
        await waitOpen(p);
        // Two friends: a person and an AI (added by its link, as any contact).
        const field = () => p.getByPlaceholder('https://app.tegami.chat/i#npub…');
        const friend = async (key, name, model) => {
          const link = `${NOAI_ORIGIN}/i#${nip19.npubEncode(getPublicKey(key))}&n=${encodeURIComponent(name)}${model ? `&m=${encodeURIComponent(model)}` : ''}`;
          await p.goto(NOAI_ORIGIN + '/add');
          await waitText(p, 'マイQRコード');
          await field().fill(link);
          await button(p, '追加').click();
          await p.getByPlaceholder('メッセージ').waitFor();
          return nip19.decode(link.match(/npub1[0-9a-z]+/)[0]).data;
        };
        const personHex = await friend(generateSecretKey(), 'テストB');
        const aiHex = await friend(generateSecretKey(), 'クロード', 'Anthropic Claude');
        // A link with a pairing code (an AI on a computer) does not offer 自分の友だちAIとして追加.
        await p.goto(NOAI_ORIGIN + '/add');
        await waitText(p, 'マイQRコード');
        await field().fill(`${NOAI_ORIGIN}/i#${nip19.npubEncode(getPublicKey(generateSecretKey()))}&n=${encodeURIComponent('パソコンのAI')}&p=abcdefghabcdefgh`);
        await p.waitForTimeout(500);
        assert(!(await text(p)).includes('自分の友だちAIとして追加'), 'the pairing switch is shown');
        // Chat list, a chat with a person, a chat with an AI, and the chat's info: no way into AI.
        await p.goto(NOAI_ORIGIN + '/');
        await p.waitForFunction(() => !!document.querySelector('[aria-label="友だち追加"], [role="tab"]'), null, { timeout: 15000 });
        const onList = (await aiWords()).filter((w) => w !== 'AIの');
        assert(onList.length === 0, `AI on the chat list: ${onList}`);
        for (const [hex, isPerson] of [[personHex, true], [aiHex, false]]) {
          await p.goto(`${NOAI_ORIGIN}/chat/${hex}`);
          await p.getByPlaceholder('メッセージ').waitFor();
          assert(!/動いている|止まっている/.test(await text(p)), 'online/offline is shown');
          await button(p, 'その他').click();
          await p.getByTestId('plus-panel').waitFor();
          assert(!/下書きを頼む|AIで返事の下書きを作る|トークに呼ぶ/.test(await text(p)), 'AI items in the plus panel');
          await button(p, 'その他').click();
          await button(p, 'メニュー').click();
          await p.waitForTimeout(800);
          const t = await text(p);
          if (isPerson) assert(t.includes('通報'), `the chat info did not open: ${t.replace(/\s+/g, ' ').slice(0, 200)}`);
          assert(!/AIの設定|AIに任せること|AIの詳しい情報|自分の友だちAI|友だちAI/.test(t), `AI rows in the chat info: ${t.replace(/\s+/g, ' ').slice(0, 300)}`);
          // The one AI setting left is whether the other person's AI may read my messages: a row with a switch in the chat info.
          if (isPerson) {
            assert(t.includes('相手のAIに読ませない'), 'the chat info has no 「相手のAIに読ませない」');
            const keep = p.getByRole('switch', { name: '相手のAIに読ませない', exact: true });
            assert((await keep.isChecked()) === false, 'the switch is on before anyone chose');
            await keep.click();
            assert((await keep.isChecked()) === true, 'the chat switch did not turn on');
            await keep.click();
            assert((await keep.isChecked()) === false, 'the chat switch did not turn off');
          }
        }
        // Settings: no AI rows. The 「新しいトークで相手のAIに読ませない」 setting is in プライバシー instead.
        await p.goto(NOAI_ORIGIN + '/settings');
        await waitText(p, 'プライバシー');
        assert((await p.getByRole('button', { name: 'AI', exact: true }).count()) === 0 && (await p.getByRole('tab', { name: /^AI/ }).count()) === 0, 'the AI row or tab is shown');
        assert(!(await text(p)).includes('AIのAPIキー'), 'the API key row is shown');
        await p.goto(NOAI_ORIGIN + '/settings/privacy');
        await waitText(p, '新しいトークで相手のAIに読ませない');
        // The addresses of AI screens lead back to the chat list.
        for (const path of ['/ai', '/ai/phone', '/ai/log', '/ai/phone-chat', `/ai/mine/${aiHex}`, '/ai/level?layer=all', `/ai-about/${aiHex}`]) {
          await p.goto(NOAI_ORIGIN + path);
          try {
            await p.waitForFunction(() => location.pathname === '/' && !!document.querySelector('[aria-label="友だち追加"], [role="tab"]'), null, { timeout: 10000 });
          } catch {
            throw new Error(`${path} did not lead back to the list (now ${new URL(p.url()).pathname})`);
          }
        }
        await u.context.close();
        // The desktop app's window (marked by its preload) shows the same build with the AI screens.
        const d = await newUser(browser, { prf: false, origin: NOAI_ORIGIN, desktop: true });
        // As desktop/preload.js: the window can open the friend AIs screen (the account rail shows its button then).
        await d.context.addInitScript(() => { window.tegamiDesktop = { desktop: true, openAi: (w) => { window.__openAi = w; }, placeAi: (r) => { window.__placed = r; } }; });
        await d.page.reload();
        await (NARROW ? d.page : d.page.getByRole('main')).getByRole('button', { name: 'アカウントを作成', exact: true }).click();
        await button(d.page, 'パスキーを使わずに始める').click();
        await waitOpen(d.page);
        // A wide window keeps the way in in the app settings' このパソコンの友だちAI item, a narrow one in the AI tab.
        if (NARROW) await tabBtn(d.page, 'AI').waitFor({ timeout: 10000 });
        else {
          await openAppSettings(d.page);
          await d.page.getByRole('region', { name: '設定' }).getByRole('button', { name: 'このパソコンの友だちAI', exact: true }).waitFor({ timeout: 10000 });
        }
        await d.page.goto(NOAI_ORIGIN + '/ai');
        await waitText(d.page, '友だちAI');
        await d.context.close();
      } finally {
        noai.close();
      }
    }, { skip: !existsSync(DIST_NOAI) });

    await test('Connect AI screen: a connecting link opens it (not the add-friend screen), with the four facts, the owner account and two buttons; adding opens the chat and the profile shows the facts', async () => {
      const d = await newUser(browser, { prf: false, desktop: true });
      await button(d.page, 'アカウントを作成').click();
      await button(d.page, 'パスキーを使わずに始める').click();
      await waitOpen(d.page);
      const aiHex = getPublicKey(generateSecretKey());
      const hash = `${nip19.npubEncode(aiHex)}&n=${encodeURIComponent('テストコード')}&m=${encodeURIComponent('Anthropic Claude')}&aa=${encodeURIComponent('Claude Code')}&ac=Anthropic&ak=Claude&p=abcdefghabcdefgh`;
      await d.page.goto(`${ORIGIN}/i#${hash}`);
      await d.page.getByTestId('connect-name').waitFor({ timeout: 15000 });
      const t = await text(d.page);
      assert(t.includes('テストコード'), 'no name');
      for (const w of ['AIの種類', 'Claude Code', '会社', 'Anthropic', 'アプリ', '自己申告', 'つなぐアカウント', 'あとから任せられること', '追加する', 'やめる']) assert(t.includes(w), `missing ${w}: ${t.replace(/\s+/g, ' ').slice(0, 300)}`);
      assert(!t.includes('モデル'), 'a model row with no model');
      assert(!t.includes('マイQRコード') && !t.includes('招待リンク'), 'the add-friend screen is shown');
      await shot(d.page, 'connect-ai', 'Tegamiでつなぐ。AIの名前と4つの情報、つなぐアカウント、あとから任せられること');
      await d.page.getByTestId('connect-add').click();
      await d.page.getByPlaceholder('メッセージ').waitFor();
      assert(await d.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.about?.kind === 'Claude' && c.about?.app === 'Claude Code'), aiHex), 'the facts were not kept');
      await button(d.page, 'メニュー').click();
      await waitText(d.page, 'AIの種類');
      const info = await text(d.page);
      assert(info.includes('Claude Code') && info.includes('Anthropic'), `the profile lacks the facts: ${info.replace(/\s+/g, ' ').slice(0, 300)}`);
      await shot(d.page, 'connect-ai-profile', '友だちになったAIの画面。名前の下に4つの情報');
      // Cancelling goes back to the chats, and nothing was added.
      const other = nip19.npubEncode(getPublicKey(generateSecretKey()));
      await d.page.goto(`${ORIGIN}/i#${other}&n=X&m=Y&p=abcdefghabcdefgh`);
      await d.page.getByTestId('connect-cancel').click();
      await d.page.waitForFunction(() => !location.pathname.includes('connect-ai'), null, { timeout: 8000 });
      await d.context.close();
    });

    await test('Name screen: a new account is asked for a name once, and the name is kept', async () => {
      const u = await newUser(browser, { prf: false, askName: true });
      await button(u.page, 'アカウントを作成').click();
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitText(u.page, 'プロフィールを設定');
      await shot(u.page, 'name-screen', 'アカウントを作った直後。名前を入れて「次へ」。丸いアイコンを押すと写真を選べる');
      // Only 「名前」 in the field, no way to put it off, and 「次へ」 does not work while the name is empty.
      const t = await text(u.page);
      assert(!t.includes('あとで決める') && !t.includes('相手に表示される名前') && !t.includes('決める'), `old words on the name screen: ${t}`);
      assert((await u.page.getByPlaceholder('名前', { exact: true }).count()) === 1, 'the field has no 「名前」');
      assert(await button(u.page, '次へ').isDisabled(), '「次へ」 works with no name');
      // A picture can be chosen here, the same way as in settings.
      const png = Buffer.from(
        await u.page.evaluate(() => {
          const cv = document.createElement('canvas');
          cv.width = 400;
          cv.height = 300;
          const g = cv.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 400, 300);
          return cv.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = u.page.waitForEvent('filechooser');
      await u.page.getByTestId('name-gate-avatar').click();
      await (await chooser).setFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: png });
      await u.page.getByTestId('avatar-img').first().waitFor({ timeout: 15000 });
      await u.page.getByPlaceholder('名前', { exact: true }).fill('テスト太郎');
      assert(await button(u.page, '次へ').isEnabled(), '「次へ」 does not work with a name');
      await button(u.page, '次へ').click();
      await u.page.waitForFunction(() => !!document.querySelector('[aria-label="友だち追加"], [role="tab"]'), null, { timeout: 15000 });
      await u.page.goto(ORIGIN + '/settings/profile');
      await u.page.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'テスト太郎'), null, { timeout: 15000 });
      assert(!(await text(u.page)).includes('プロフィールを設定'), 'asked again');
      await u.page.getByTestId('avatar-img').last().waitFor({ timeout: 15000 });
    });

    await test('PRF at create: starts with one prompt, reopens with the passkey', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      const s = await storage(u.page);
      assert(s['tegami.vault'] && !s['tegami.device'], 'expected a passkey vault only');
      assert(await noRawKey(u.page), 'raw key found in storage');
      const c = await calls(u.page);
      assert(c.create === 1 && c.get === 0, `prompts: ${JSON.stringify(c)}`);
      await u.page.reload();
      await button(u.page, 'ロックを解除').click();
      await waitOpen(u.page);
      await u.context.close();
    });

    await test('Delete account: the passkey is reported unknown to the password manager once, after the relay deleted the account', async () => {
      const u = await newUser(browser);
      await u.context.addInitScript(() => {
        window.__unknown = [];
        PublicKeyCredential.signalUnknownCredential = (o) => (window.__unknown.push(o), Promise.resolve());
      });
      await u.page.reload();
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      const vault = JSON.parse((await storage(u.page))['tegami.vault']);
      assert(vault.credentialId, 'setup: the vault keeps no credential id');
      await gotoOpen(u.page, '/settings/account', ACCOUNT_PAGE);
      await button(u.page, 'アカウントを削除').click();
      await u.page.getByTestId('dialog').getByRole('button', { name: '削除', exact: true }).click();
      await button(u.page, 'アカウントを作成').waitFor({ timeout: 15000 });
      const calls = await u.page.evaluate(() => window.__unknown);
      assert(calls.length === 1, `signalUnknownCredential calls: ${JSON.stringify(calls)}`);
      assert(calls[0].credentialId === vault.credentialId, `credential id ${calls[0].credentialId} vs ${vault.credentialId}`);
      assert(calls[0].rpId === 'localhost', `rpId ${calls[0].rpId}`);
      await u.context.close();
    });

    await test('Passkey store: the AAGUID a new passkey reports is kept and its store is shown in the settings; all zeros shows just パスキー', async () => {
      const make = async (uuid) => {
        const u = await newUser(browser);
        await u.context.addInitScript((id) => {
          const orig = AuthenticatorAttestationResponse.prototype.getAuthenticatorData;
          AuthenticatorAttestationResponse.prototype.getAuthenticatorData = function () {
            const d = new Uint8Array(orig.call(this).slice(0));
            const hex = id.replace(/-/g, '');
            for (let i = 0; i < 16; i++) d[37 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
            return d.buffer;
          };
        }, uuid);
        await u.page.reload();
        await button(u.page, 'アカウントを作成').click();
        await waitOpen(u.page);
        return u;
      };
      const known = await make('08987058-cadc-4b81-b6e1-30de50dcbe96');
      assert((await storage(known.page))['tegami.vault'].includes('08987058-cadc-4b81-b6e1-30de50dcbe96'), 'the vault did not keep the AAGUID');
      if (NARROW) {
        await openSettings(known.page);
        await waitText(known.page, 'Windows Hello');
      }
      await gotoOpen(known.page, '/settings/account', ACCOUNT_PAGE);
      await waitText(known.page, 'パスキーの保存先');
      assert((await text(known.page)).includes('Windows Hello'), 'the account page does not name the store');
      await shot(known.page, 'passkey-store', '設定のアカウント。パスキーの保存先の名前が出る');
      // The lock screen names the store under the unlock button, and has no information sections below.
      await known.page.goto(ORIGIN + '/');
      await button(known.page, 'ロックを解除').waitFor();
      let lockText = await text(known.page);
      assert(lockText.includes('パスキーの保存先：Windows Hello'), `the lock screen does not name the store: ${lockText.slice(0, 200)}`);
      for (const t of ['いつもの機能はぜんぶあります', '特定の会社に縛られない']) assert(!lockText.includes(t), `the lock screen shows info: ${t}`);
      if (process.env.RAIL_SHOTS) {
        mkdirSync(process.env.RAIL_SHOTS, { recursive: true });
        await known.page.waitForTimeout(400);
        await known.page.screenshot({ path: join(process.env.RAIL_SHOTS, '13-ロックの画面_保存先.png') });
      }
      await known.context.close();
      const zero = await make('00000000-0000-0000-0000-000000000000');
      assert((await storage(zero.page))['tegami.vault'].includes('"aaguid":"unknown"'), 'zeros were not kept as unknown');
      if (NARROW) {
        await openSettings(zero.page);
        await waitText(zero.page, 'パスキー');
      }
      await gotoOpen(zero.page, '/settings/account', ACCOUNT_PAGE);
      assert(!(await text(zero.page)).includes('パスキーの保存先'), 'a store is shown for an unknown one');
      await zero.page.goto(ORIGIN + '/');
      await button(zero.page, 'ロックを解除').waitFor();
      // Unlocking (gotoOpen above) read where the passkey sits (an assertion has no AAGUID): the vault keeps it, and the lock screen says it.
      assert((await storage(zero.page))['tegami.vault'].includes('"attachment":"platform"'), 'the unlock did not keep the attachment');
      assert(!(await text(zero.page)).includes('Windows Hello') && (await text(zero.page)).includes('パスキーの保存先：この端末'), 'the lock screen does not say this device');
      // A vault that knows neither (made before this was kept) shows no line until it is unlocked once.
      await zero.page.evaluate(() => localStorage.setItem('tegami.vault', JSON.stringify((({ attachment, ...v }) => v)(JSON.parse(localStorage.getItem('tegami.vault'))))));
      await zero.page.reload();
      await button(zero.page, 'ロックを解除').waitFor();
      assert(!(await text(zero.page)).includes('パスキーの保存先'), 'the lock screen names a store it does not know');
      await button(zero.page, 'ロックを解除').click();
      await waitOpen(zero.page);
      assert((await storage(zero.page))['tegami.vault'].includes('"attachment":"platform"'), 'the unlock did not learn the attachment');
      await zero.page.reload();
      await button(zero.page, 'ロックを解除').waitFor();
      assert((await text(zero.page)).includes('パスキーの保存先：この端末'), `the lock screen does not say where the passkey sits: ${(await text(zero.page)).slice(0, 200)}`);
      // In the Windows desktop app a platform passkey is Windows Hello.
      await zero.context.addInitScript(() => {
        window.tegamiDesktop = { desktop: true, reportLocked: () => {} };
        Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
      });
      await zero.page.reload();
      await button(zero.page, 'ロックを解除').waitFor();
      assert((await text(zero.page)).includes('パスキーの保存先：Windows Hello'), 'the Windows desktop app does not say Windows Hello');
      await zero.context.close();
    });

    if (!NARROW) await test('Lock screen: パスキーを使えない時は復旧コードで戻す opens the account only with its own recovery code (another account code is refused), and makes a new passkey', async () => {
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      const u = await newUser(browser);
      const p = u.page;
      const waitBackups = async (n) => {
        for (let i = 0; i < 150; i++) {
          if ((await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json()).length >= n) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`fewer than ${n} backups on the relay`);
      };
      // The vault of the open account: the first account keeps tegami.vault, later ones tegami@<id>.vault.
      const openVault = () =>
        p.evaluate(() => {
          const i = JSON.parse(localStorage.getItem('tegami.accounts') || '{}');
          const raw = localStorage.getItem(i.current === 'main' ? 'tegami.vault' : `tegami@${i.current}.vault`);
          return raw ? JSON.parse(raw) : null;
        });
      const codeOfNew = async () => {
        await waitText(p, 'パスワード管理アプリか紙に保管してください');
        const code = (await p.getByTestId('recovery-code').innerText()).trim();
        await button(p, '保管しました').click();
        await waitOpen(p);
        return code;
      };
      await button(p, 'アカウントを作成').click();
      const codeA = await codeOfNew();
      await gotoOpen(p, '/add', 'マイQRコード');
      await p.getByPlaceholder('自分の名前').fill('テストA');
      await waitBackups(1);
      await waitAccount(p, 'テストA');
      // A second account (the one that will be locked).
      await button(p, 'アカウントを追加').first().click();
      await button(p, 'アカウントを作成').click();
      const codeB = await codeOfNew();
      await gotoOpen(p, '/add', 'マイQRコード');
      await p.getByPlaceholder('自分の名前').fill('テストB');
      await waitAccount(p, 'テストB');
      await waitBackups(2);
      const vaultBefore = await openVault();
      await p.goto(ORIGIN + '/');
      await button(p, 'ロックを解除').waitFor();
      await button(p, 'パスキーを使えない時は復旧コードで戻す').click();
      const field = p.getByPlaceholder('復旧コード');
      // The other account's code opens that account's backup, which is not this account: refused, still locked.
      await field.fill(codeA);
      await button(p, '復旧する').click();
      await waitText(p, 'この復旧コードは、このアカウントのものではありません。');
      assert((await text(p)).includes('ロックを解除'), 'the account opened with another account code');
      if (process.env.RAIL_SHOTS) await p.screenshot({ path: join(process.env.RAIL_SHOTS, '15-ロックの画面_復旧コード.png') });
      // A wrong code is told apart.
      await field.fill('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA');
      await button(p, '復旧する').click();
      await waitText(p, 'コードが正しくありません');
      // Its own code opens it, with a new passkey (the vault points at another credential).
      await field.fill(codeB);
      await button(p, '復旧する').click();
      await waitOpen(p);
      await waitAccount(p, 'テストB');
      const vaultAfter = await openVault();
      assert(vaultBefore && vaultAfter && vaultAfter.credentialId !== vaultBefore.credentialId, 'no new passkey was made for the account');
      // The next lock screen opens with the new passkey.
      await p.goto(ORIGIN + '/');
      await button(p, 'ロックを解除').click();
      await waitOpen(p);
      await u.context.close();
    });

    await test('Passkey name: a date-time name at create, the user handle kept in the vault, renamed through the Signal API when my name is set', async () => {
      const u = await newUser(browser);
      await u.context.addInitScript(() => {
        window.__signals = [];
        PublicKeyCredential.signalCurrentUserDetails = (o) => {
          window.__signals.push(o);
          return Promise.resolve();
        };
      });
      await u.page.reload();
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      const creds = (await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.authenticatorId })).credentials;
      assert(creds.length === 1, `passkeys: ${creds.length}`);
      assert(/^Tegami \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(creds[0].userName ?? ''), `userName: ${creds[0].userName}`);
      const b64u = (b) => b.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const vault = async () => JSON.parse((await storage(u.page))['tegami.vault']);
      const handle = b64u(creds[0].userHandle);
      assert((await vault()).userId === handle, `vault userId ${(await vault()).userId} vs ${handle}`);
      // No name yet: the passkey keeps its date-time name.
      assert((await u.page.evaluate(() => window.__signals.length)) === 0, 'renamed without a name');
      // A name is set: the passkey is renamed 1.5 s later.
      await u.page.goto(ORIGIN + '/add');
      await button(u.page, 'ロックを解除').click();
      // The add screen shows only once unlocked (on a phone it has no tab bar for waitOpen to see).
      await waitText(u.page, 'マイQRコード');
      await u.page.getByPlaceholder('自分の名前').fill('なまえさん');
      await u.page.waitForFunction(() => window.__signals.some((s) => s.name === 'なまえさん'), null, { timeout: 15000 });
      const sig = await u.page.evaluate(() => window.__signals.find((s) => s.name === 'なまえさん'));
      assert(sig.userId === handle && sig.rpId === 'localhost' && sig.displayName === 'なまえさん', `signal: ${JSON.stringify(sig)}`);
      // An older vault without a handle learns it when unlocked, and the passkey is renamed then too.
      await u.page.evaluate(() => {
        const v = JSON.parse(localStorage.getItem('tegami.vault'));
        delete v.userId;
        localStorage.setItem('tegami.vault', JSON.stringify(v));
      });
      await u.page.reload();
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, 'マイQRコード'); // still the add screen
      assert((await vault()).userId === handle, 'the handle was not learned on unlock');
      await u.page.waitForFunction(() => window.__signals.some((s) => s.name === 'なまえさん'), null, { timeout: 15000 });
      await u.context.close();
    });

    await test('PRF only on use: asks a second time, then starts', async () => {
      const u = await newUser(browser, { wrap: { stripCreatePrf: 'results' } });
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      const c = await calls(u.page);
      assert(c.create === 1 && c.get === 1, `prompts: ${JSON.stringify(c)}`);
      assert((await storage(u.page))['tegami.vault'], 'no passkey vault');
      await u.context.close();
    });

    await test('No PRF (enabled: false): offers retry and starting without a passkey', async () => {
      const u = await newUser(browser, { prf: false });
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'このパスキーの保存先では、秘密鍵を守れませんでした');
      assert(await button(u.page, '保存先を選び直す').isVisible(), 'no retry button');
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      const s = await storage(u.page);
      assert(s['tegami.device'] && !s['tegami.vault'] && !s['tegami.account'], `storage: ${Object.keys(s)}`);
      assert(await noRawKey(u.page), 'raw key found in storage');
      const npub = await u.page.evaluate(() => localStorage.getItem('tegami.device'));
      await u.page.reload();
      await waitOpen(u.page); // opens without any prompt
      assert((await u.page.evaluate(() => localStorage.getItem('tegami.device'))) === npub, 'device vault changed');
      await u.context.close();
    });

    await test('Password manager without PRF (no result, passkey not offered back): no silent failure', async () => {
      const u = await newUser(browser, { wrap: { stripCreatePrf: 'all', failGet: true } });
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'このパスキーの保存先では、秘密鍵を守れませんでした');
      assert(await button(u.page, '保存先を選び直す').isVisible(), 'no retry button');
      assert(!(await storage(u.page))['tegami.vault'], 'a vault was saved anyway');
      await u.context.close();
    });

    await test('Retry after a failed provider: choosing another store works', async () => {
      const u = await newUser(browser, { wrap: { stripCreatePrf: 'all', failGet: true } });
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, '保存先を選び直す');
      // The person now picks the browser's own passkey store: lift the imitation.
      await u.page.evaluate(() => (window.__wrap = {}));
      await button(u.page, '保存先を選び直す').click();
      await waitOpen(u.page);
      assert((await storage(u.page))['tegami.vault'], 'no passkey vault after retry');
      await u.context.close();
    });

    await test('Cancel at create: stays on the start screen without a message', async () => {
      const u = await newUser(browser, { wrap: { failCreate: true } });
      await button(u.page, 'アカウントを作成').click();
      await u.page.waitForTimeout(500);
      const t = await text(u.page);
      assert(t.includes('アカウントを作成') && !t.includes('鍵を守れ') && !t.includes('使えませんでした'), `screen: ${t}`);
      await u.context.close();
    });

    await test('No WebAuthn: starts without a passkey, no retry offered', async () => {
      const u = await newUser(browser, { wrap: { noWebAuthn: true }, authenticator: false });
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'このブラウザではパスキーを使えません');
      assert(!(await button(u.page, '保存先を選び直す').count()), 'retry shown without WebAuthn');
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      assert((await storage(u.page))['tegami.device'], 'no device vault');
      await u.context.close();
    });

    await test('Passkey not found when opening: explains where the passkey is', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      await u.page.reload();
      await u.page.evaluate(() => {
        navigator.credentials.get = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
      });
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, 'パスワード管理アプリの画面が出た時は');
      await u.context.close();
    });

    await test('Tampered vault: reports the failure instead of opening', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      await u.page.evaluate(() => {
        const v = JSON.parse(localStorage.getItem('tegami.vault'));
        v.ciphertext = v.ciphertext.slice(0, -4) + (v.ciphertext.endsWith('AAAA') ? 'BBBB' : 'AAAA');
        localStorage.setItem('tegami.vault', JSON.stringify(v));
      });
      await u.page.reload();
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, 'パスキーを使えませんでした');
      await u.context.close();
    });

    await test('Writing the key out: asks for the passkey again, gives NIP-49 text, drops it on leaving', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      await u.page.goto(ORIGIN + '/settings/account');
      await u.page.waitForFunction(() => document.body.innerText.includes('ロックを解除') || document.body.innerText.includes('秘密鍵を書き出す'), null, { timeout: 15000 });
      if ((await text(u.page)).includes('ロックを解除')) await button(u.page, 'ロックを解除').click();
      await waitText(u.page, '秘密鍵を書き出す');
      const before = (await calls(u.page)).get;
      await button(u.page, '秘密鍵を書き出す').click();
      await waitText(u.page, 'NIP-49');
      await shot(u.page, 'export-key-before', '「秘密鍵を書き出す」を押した直後。パスワードを決める前');
      await u.page.getByTestId('export-password').fill('short');
      await u.page.getByTestId('export-password-again').fill('short');
      await u.page.getByTestId('export-run').click();
      await waitText(u.page, 'パスワードは12文字以上にしてください');
      await shot(u.page, 'export-key-short', 'パスワードが12文字に足りない時のエラー');
      const pw = 'correct horse battery';
      await u.page.getByTestId('export-password').fill(pw);
      await u.page.getByTestId('export-password-again').fill(pw);
      await u.page.getByTestId('export-run').click();
      await waitText(u.page, '秘密鍵を書き出しますか？');
      await shot(u.page, 'export-key-confirm', '書き出す前の確認の窓');
      await button(u.page, '理解して書き出す').click();
      await u.page.getByTestId('exported-key').waitFor({ timeout: 30000 });
      const out = await u.page.getByTestId('exported-key').innerText();
      await shot(u.page, 'export-key-after', '書き出した後。試験用の鍵なので文字列が写っている');
      assert(out.startsWith('ncryptsec1'), 'not NIP-49 text: ' + out.slice(0, 20));
      assert((await calls(u.page)).get > before, 'the passkey was not asked again');
      const { decrypt } = await import('nostr-tools/nip49');
      assert(decrypt(out, pw).length === 32, 'decrypt gave the wrong size');
      assert(!(await leaks(u.page, out)).length, 'the exported text was stored');
      await button(u.page, '閉じる').click();
      assert(!(await text(u.page)).includes('ncryptsec1'), 'the text stayed on screen');
      await u.context.close();
    });

    await test('Locked account: other screens stay behind the gate', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      await u.page.goto(ORIGIN + '/add');
      await waitText(u.page, 'ロックを解除');
      const t = await text(u.page);
      assert(t.includes('ロックを解除') && !t.includes('マイQRコード'), `screen: ${t.slice(0, 80)}`);
      await u.context.close();
    });

    await test('Legacy unprotected account: moved into a device vault, same key', async () => {
      const u = await newUser(browser, { authenticator: false });
      const hex = '1'.repeat(64);
      await u.page.evaluate((hex) => localStorage.setItem('tegami.account', JSON.stringify({ secretHex: hex })), hex);
      await u.page.reload();
      await waitOpen(u.page);
      const s = await storage(u.page);
      assert(s['tegami.device'] && !s['tegami.account'], `storage: ${Object.keys(s)}`);
      await u.page.goto(ORIGIN + '/add');
      await waitText(u.page, 'マイQRコード');
      // npub of secret 0x11..11
      assert((await text(u.page)).includes('npub1'), 'no invite link');
      await u.context.close();
    });

    await test('Friend names: the name comes from their card and follows a change; a nickname wins and an empty one hands it back; a stranger shows by name', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'ぶんた');
      const contactOf = (u, hex) =>
        u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h) ?? null, hex);
      const waitContact = async (u, hex, test, what) => {
        for (let i = 0; i < 60; i++) {
          const c = await contactOf(u, hex);
          if (c && test(c)) return c;
          await u.page.waitForTimeout(250);
        }
        throw new Error(`contact never became: ${what}`);
      };
      // B adds A without typing a name (the add screen has no name field) and writes to A, who has not added B.
      await befriend(b, a);
      assert((await b.page.getByPlaceholder('表示する名前').count()) === 0, 'a name field is on the add screen');
      await b.page.getByPlaceholder('メッセージ').fill('はじめまして');
      await button(b.page, '送る').click();
      await a.page.goto(ORIGIN + '/');
      await waitText(a.page, '知らない人から');
      await a.page.getByText('知らない人から').click();
      await waitText(a.page, 'はじめまして');
      // The stranger shows by the name in their card, not by a short id.
      await waitText(a.page, 'ぶんた');
      // A adds B: the name the card gave stays, with no name typed.
      await befriend(a, b);
      const bAtA = await waitContact(a, b.hex, (c) => c.profileName === 'ぶんた', 'profileName ぶんた');
      assert(!bAtA.name, `A's own name for B should be empty: ${JSON.stringify(bAtA)}`);
      // B shows A by A's name; A changes it and B's screen follows (the card, not the invite link).
      await waitContact(b, a.hex, (c) => c.profileName === 'あおい', 'profileName あおい');
      await a.page.goto(ORIGIN + '/add');
      await waitText(a.page, 'マイQRコード');
      await a.page.getByPlaceholder('自分の名前').fill('あおいさん');
      await waitContact(b, a.hex, (c) => c.profileName === 'あおいさん', 'profileName あおいさん');
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, 'あおいさん');
      // B gives a nickname: it wins. An empty one hands the name back.
      await button(b.page, 'メニュー').click();
      await button(b.page, '呼び名').click();
      await b.page.getByRole('textbox', { name: '呼び名' }).fill('あーちゃん');
      await button(b.page, '保存').click();
      await waitContact(b, a.hex, (c) => c.name === 'あーちゃん', 'nickname');
      await waitText(b.page, 'あーちゃん');
      await button(b.page, '呼び名').click();
      await b.page.getByRole('textbox', { name: '呼び名' }).fill('');
      await button(b.page, '保存').click();
      await waitContact(b, a.hex, (c) => !c.name && c.profileName === 'あおいさん', 'nickname cleared');
      await waitText(b.page, 'あおいさん');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Two people: invite link, add, and a message arrives through the relay', async () => {
      const a = await newUser(browser);
      await button(a.page, 'アカウントを作成').click();
      await waitOpen(a.page);
      await a.page.goto(ORIGIN + '/add');
      await button(a.page, 'ロックを解除').click();
      await waitText(a.page, 'マイQRコード');
      await a.page.getByPlaceholder('自分の名前').fill('あ');
      const link = (await text(a.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
      const b = await newUser(browser, { prf: false });
      await b.page.goto(link.replace('https://app.tegami.chat', ORIGIN));
      await button(b.page, 'アカウントを作成').click();
      await button(b.page, 'パスキーを使わずに始める').click();
      await skipName(b.page);
      await waitText(b.page, 'マイQRコード');
      assert((await b.page.getByPlaceholder('表示する名前').count()) === 0, 'a name field is still on the add screen');
      await button(b.page, '追加').click();
      await b.page.getByPlaceholder('メッセージ').waitFor();
      // The name the invite carried is their own name, shown until their card arrives.
      assert((await b.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]')[0]?.profileName)) === 'あ', 'name not carried by the invite');
      await b.page.getByPlaceholder('メッセージ').fill('こんにちは');
      await button(b.page, '送る').click();
      await a.page.goto(ORIGIN + '/');
      await button(a.page, 'ロックを解除').click();
      await waitOpen(a.page);
      await waitText(a.page, '知らない人から');
      await a.page.getByText('知らない人から').click();
      await waitText(a.page, 'こんにちは');
      await a.context.close();
      await b.context.close();
    });
    await test('Photo: made smaller, encrypted before upload, shown to the other person', async () => {
      async function person(name) {
        const u = await newUser(browser, { prf: false });
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('自分の名前').fill(name);
        u.link = (await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        return u;
      }
      async function befriend(u, other) {
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(other.link);
        await button(u.page, '追加').click();
        await u.page.getByPlaceholder('メッセージ').waitFor();
      }
      const a = await person('あゆみ');
      const b = await person('ばんり');
      await befriend(b, a);
      await befriend(a, b); // a is now in the chat with b

      // A 3000 x 2000 PNG drawn in the page, so it has to be made smaller.
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 3000;
          c.height = 2000;
          const g = c.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 3000, 2000);
          g.fillStyle = '#ffffff';
          g.fillRect(500, 500, 1000, 600);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, '写真').click();
      await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
      await a.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });

      const sent = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages')).find((m) => m.file)?.file);
      assert(sent && sent.dim === '1600x1067', `photo not made smaller: ${sent?.dim}`);
      const stored = Buffer.from(await (await fetch(sent.url)).arrayBuffer());
      // Ciphertext looks random, so check the image signatures, not one byte (1 in 128 by chance).
      const head = stored.subarray(0, 4).toString('hex');
      assert(stored.length > 0 && !head.startsWith('ffd8ff') && head !== '89504e47', 'the server holds an unencrypted image');

      await b.page.goto(ORIGIN + '/');
      await waitText(b.page, '写真'); // chat list preview
      await b.page.getByText('あゆみ').click();
      const img = b.page.locator('img[alt="写真"]').first();
      await img.waitFor({ timeout: 15000 });
      await b.page.waitForFunction(() => {
        const i = document.querySelector('img[alt="写真"]');
        return i && i.complete && i.naturalWidth === 1600;
      }, null, { timeout: 15000 });
      for (const u of [a, b]) await u.context.close();
    });

    await test('Settings: key protection shown, crash reports only when allowed and scrubbed, export has no key', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      if (NARROW) {
        await openSettings(u.page);
        await waitText(u.page, 'パスキー');
      }
      await u.page.goto(ORIGIN + '/settings/account');
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, 'パスキーで守っています');
      await u.page.goto(ORIGIN + '/settings/privacy');
      await button(u.page, 'ロックを解除').click();
      const crashes = async () => (await fetch(`http://localhost:${RELAY_PORT}/_crashes`)).json();
      const throwSoon = (tag) =>
        u.page.evaluate((tag) => setTimeout(() => { throw new Error(`boom-${tag} "my secret text" ${'ab'.repeat(32)}`); }), tag);

      // Off by default: nothing is sent.
      assert(!(await u.page.getByRole('switch', { name: '不具合が起きた時に報告を送る' }).isChecked()), 'crash reports are on by default');
      await throwSoon('off');
      await u.page.waitForTimeout(800);
      assert(!(await crashes()).some((r) => r.message.includes('boom-off')), 'a report was sent while off');

      // On: sent, without the quoted text or the long hex.
      await u.page.getByRole('switch', { name: '不具合が起きた時に報告を送る' }).click();
      await throwSoon('on');
      let got;
      for (let i = 0; i < 30 && !got; i++) {
        await u.page.waitForTimeout(100);
        got = (await crashes()).find((r) => r.message.includes('boom-on'));
      }
      assert(got, 'no report after turning it on');
      assert(!JSON.stringify(got).includes('my secret text') && !JSON.stringify(got).includes('abab'.repeat(8)), `not scrubbed: ${got.message}`);
      assert(got.platform === 'web', 'platform missing');

      // The choice is remembered.
      // Reloading /settings shows the lock first, then the same screen again (on a desktop the address opens the window on its item).
      if (NARROW) await u.page.reload();
      else await u.page.goto(ORIGIN + '/settings/privacy');
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, '不具合の報告');
      assert(await u.page.getByRole('switch', { name: '不具合が起きた時に報告を送る' }).isChecked(), 'the choice was not remembered');
      await u.page.goto(ORIGIN + '/settings/talk');
      await button(u.page, 'ロックを解除').click();

      // Export: a JSON file with the chats, never the key.
      const dl = u.page.waitForEvent('download');
      await u.page.getByText('トーク履歴を書き出す').click();
      const file = await (await dl).path();
      const data = JSON.parse(readFileSync(file, 'utf8'));
      assert(data.app === 'Tegami' && Array.isArray(data.messages) && data.me.startsWith('npub1'), 'export shape');
      const vault = await u.page.evaluate(() => localStorage.getItem('tegami.vault'));
      assert(!readFileSync(file, 'utf8').includes(JSON.parse(vault).ciphertext), 'export contains the vault');

      // 戻る goes up to the settings list; the chats are the トーク tab (on a desktop: the chat list's
      // own page).
      if (NARROW) {
        await button(u.page, '戻る').click();
        await u.page.getByRole('button', { name: 'プライバシー', exact: true }).last().waitFor();
        await tabBtn(u.page, 'トーク').click(); // the settings list is a tab of the bottom bar, with no 戻る of its own
      } else {
        // The settings screen: the talk page is the item's own page (no arrow), and the close mark leaves it.
        await u.page.getByRole('button', { name: 'プライバシーとブロック', exact: true }).last().waitFor();
        await button(u.page, '設定を閉じる').click();
        await u.page.getByRole('region', { name: '設定' }).waitFor({ state: 'detached' });
      }
      await waitOpen(u.page);
      await u.context.close();
    });

    await test('Another device: a 10-minute link moves the key, name and contacts; both devices then send and receive', async () => {
      // After a page load the lock screen (passkey) or the screen itself comes up; open if locked.
      const openIfLocked = async (page, expect) => {
        await page.waitForFunction((e) => document.body.innerText.includes('ロックを解除') || document.body.innerText.includes(e), expect, { timeout: 15000 });
        if ((await text(page)).includes('ロックを解除')) await button(page, 'ロックを解除').click();
      };
      const inviteOf = async (page) => {
        await page.goto(ORIGIN + '/add');
        await openIfLocked(page, 'マイQRコード');
        await waitText(page, 'マイQRコード');
        return (await text(page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
      };
      // A uses a passkey and has a friend B.
      const a = await newUser(browser);
      await button(a.page, 'アカウントを作成').click();
      await waitOpen(a.page);
      const b = await newUser(browser, { prf: false });
      await button(b.page, 'アカウントを作成').click();
      await button(b.page, 'パスキーを使わずに始める').click();
      await waitOpen(b.page);
      await b.page.goto(ORIGIN + '/add');
      await waitText(b.page, 'マイQRコード');
      await b.page.getByPlaceholder('自分の名前').fill('びー');
      const bLink = (await text(b.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
      await a.page.goto(bLink.replace('https://app.tegami.chat', ORIGIN));
      await button(a.page, 'ロックを解除').click();
      await waitText(a.page, 'マイQRコード');
      await a.page.getByPlaceholder('自分の名前').fill('えー');
      await button(a.page, '追加').click();
      await waitText(a.page, 'びー');
      const aInvite = await inviteOf(a.page);
      const aHex = nip19.decode(aInvite.match(/npub1[0-9a-z]+/)[0]).data;

      // A makes the link in settings.
      await a.page.goto(ORIGIN + '/settings/devices');
      await openIfLocked(a.page, 'ほかの端末でも使う');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no link on the settings screen');
      assert(await a.page.getByLabel('ほかの端末で読み取るQRコード').isVisible(), 'no QR code');

      // A second device opens it, gets the same account, name and friend.
      const a2 = await newUser(browser);
      await a2.page.goto(moveLink);
      await waitText(a2.page, 'えーさんのアカウントを受け取りました');
      assert(await keyLeavesAddressBar(a2.page), `the key stayed in the address bar: ${a2.page.url()}`);
      await button(a2.page, 'この端末で使う').click();
      await waitOpen(a2.page);
      await waitText(a2.page, 'びー');
      assert((await inviteOf(a2.page)).includes(aInvite.match(/npub1[0-9a-z]+/)[0]), 'not the same account');
      assert(await noRawKey(a2.page), 'raw key stored on the new device');
      assert((await storage(a2.page))['tegami.vault'], 'the new device did not protect the key with its passkey');

      // B writes to A: both devices get it. A2 writes to B: A sees its own message too.
      await b.page.goto(`${ORIGIN}/chat/${aHex}`);
      await b.page.getByPlaceholder('メッセージ').fill('両方に届く？');
      await button(b.page, '送る').click();
      for (const p of [a.page, a2.page]) {
        await p.goto(ORIGIN + '/');
        await openIfLocked(p, 'びー');
        await p.getByText('びー').first().click();
        await waitText(p, '両方に届く？');
      }
      await a2.page.getByPlaceholder('メッセージ').fill('新しい端末から');
      await button(a2.page, '送る').click();
      await waitText(a.page, '新しい端末から');
      await waitText(b.page, '新しい端末から');

      // Pasting the link (an iPhone Home Screen app cannot be reached by scanning).
      const a3 = await newUser(browser, { prf: false });
      await button(a3.page, 'ほかの端末から受け取る').click();
      await a3.page.getByPlaceholder('ほかの端末で作ったリンクを貼る').fill(moveLink);
      await button(a3.page, '受け取る').click();
      await waitText(a3.page, 'えーさんのアカウントを受け取りました');
      await button(a3.page, 'この端末で使う').click();
      await button(a3.page, 'パスキーを使わずに始める').click();
      await waitOpen(a3.page);
      await waitText(a3.page, 'びー');
      await a3.context.close();

      // The same link on a device that already has an account replaces nothing: the
      // account can be added as a second one, and B's own account stays as it was.
      await b.page.goto(moveLink);
      await waitText(b.page, 'この端末には、すでにTegamiのアカウントがあります');
      assert(await keyLeavesAddressBar(b.page), 'the key stayed in the address bar of a device with an account');
      await button(b.page, 'アカウントを追加して受け取る').click();
      await waitText(b.page, 'えーさんのアカウントを受け取りました');
      await button(b.page, 'この端末で使う').click();
      await button(b.page, 'パスキーを使わずに始める').click();
      await waitOpen(b.page);
      await waitAccount(b.page, 'えー');
      await waitText(b.page, 'びー'); // A's friend, in A's account
      const bKeys = Object.keys(await storage(b.page));
      assert(bKeys.includes('tegami.device') && bKeys.some((k) => /^tegami@[0-9a-f]{8}\.device$/.test(k)), `storage: ${bKeys}`);
      assert(await noRawKey(b.page), 'raw key stored for the added account');
      // The same link once more: this device has that account already, so it offers to switch.
      await b.page.goto(moveLink);
      await button(b.page, 'アカウントを追加して受け取る').click();
      await waitText(b.page, 'アカウント「えー」は、すでにこの端末にあります。');
      await button(b.page, '切り替える').click();
      await waitOpen(b.page);
      await waitAccount(b.page, 'えー');
      await openAccountList(b.page);
      await waitText(b.page, '使用中');
      await b.page.getByRole('button', { name: 'びー', exact: true }).first().click();
      await waitOpen(b.page);
      await waitAccount(b.page, 'びー');
      const bAccounts = JSON.parse((await storage(b.page))['tegami.accounts']).list;
      assert(bAccounts.length === 2, `accounts on B's browser: ${JSON.stringify(bAccounts)}`);

      // A broken or expired link explains itself and lets the person start fresh.
      const c = await newUser(browser, { prf: false });
      await c.page.goto(ORIGIN + '/link#k=' + 'A'.repeat(43));
      await waitText(c.page, 'このリンクは使えません');
      await button(c.page, '新しく始める').click();
      await button(c.page, 'アカウントを作成').click();
      await button(c.page, 'パスキーを使わずに始める').click();
      await waitOpen(c.page);
      for (const u of [a, a2, b, c]) await u.context.close();
    });

    await test('Own devices: the link brings messages older than 30 days; friends, groups and blocks changed on one device reach the other', async () => {
      const a = await person(browser, 'えー');
      const b = await person(browser, 'びー');
      const c = await person(browser, 'しー');
      await befriend(a, b);
      // A message from 60 days ago: the relay keeps only 30 days, so only A has it.
      const oldAt = Math.floor(Date.now() / 1000) - 60 * 86400;
      await a.page.evaluate(
        ({ peer, at }) => {
          const list = JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]');
          list.unshift({ id: '9'.repeat(64), from: peer, peer, text: '六十日前の手紙', at, got: at * 1000 });
          __tegamiStore.setItem('tegami.messages', JSON.stringify(list));
          return __tegamiStore.flush();
        },
        { peer: b.hex, at: oldAt },
      );
      await a.page.goto(ORIGIN + '/settings/devices');
      await waitText(a.page, 'ほかの端末でも使う');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no moving link');
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      await a2.page.getByText('びー').first().click();
      await waitText(a2.page, '六十日前の手紙');
      // The relay never had it: it came in the history file, once.
      const files = await a2.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').filter((m) => m.text === '六十日前の手紙').length);
      assert(files === 1, `the old message is there ${files} times`);

      // A2 adds C as a friend: A, still open, gets C too.
      await befriend(a2, c);
      await a.page.goto(ORIGIN + '/');
      await goList(a.page, '友だち');
      await waitText(a.page, 'しー');
      const contactsOf = (p) => p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').map((x) => x.name || x.profileName).sort().join(','));
      assert((await contactsOf(a.page)) === 'しー,びー', `A's friends: ${await contactsOf(a.page)}`);

      // A2 makes a group with B and C: it shows on A.
      await a2.page.goto(ORIGIN + '/');
      await goList(a2.page, '友だち');
      await a2.page.getByText('グループを作る').click();
      await a2.page.getByPlaceholder('グループの名前').fill('いつもの三人');
      await a2.page.getByRole('checkbox', { name: 'びー' }).click();
      await a2.page.getByRole('checkbox', { name: 'しー' }).click();
      await button(a2.page, '作る').click();
      await a.page.waitForFunction(() => JSON.parse(__tegamiStore.getItem('tegami.groups') || '[]').some((g) => g.name === 'いつもの三人'), null, { timeout: 15000 });

      // A blocks C: A2 has C blocked too. A2 unblocks: A lets C back.
      await a.page.goto(`${ORIGIN}/chat/${c.hex}`);
      await button(a.page, 'メニュー').click();
      await waitText(a.page, 'ビデオ通話');
      await button(a.page, 'ブロック').click();
      await waitText(a.page, 'しーをブロックしますか？');
      await button(a.page, 'ブロック').click();
      await button(infoArea(a.page), 'ブロック解除').waitFor();
      const blockedOn = (p, hex) => p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.blocked') || '[]').includes(h), hex, { timeout: 15000 });
      const notBlockedOn = (p, hex) => p.waitForFunction((h) => !JSON.parse(__tegamiStore.getItem('tegami.blocked') || '[]').includes(h), hex, { timeout: 15000 });
      await blockedOn(a2.page, c.hex);
      await a2.page.goto(ORIGIN + '/settings/blocked');
      await button(a2.page, 'ブロック解除').click();
      await notBlockedOn(a.page, c.hex);
      for (const u of [a, a2, b, c]) await u.context.close();
    });

    await test('Connection dropped (phone put the browser away): messages still arrive after reconnecting', async () => {
      const make = async (name) => {
        const u = await newUser(browser, { prf: false });
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('自分の名前').fill(name);
        u.link = (await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        return u;
      };
      const a = await make('えー');
      const b = await make('びー');
      await b.page.goto(a.link.replace('https://app.tegami.chat', ORIGIN));
      await button(b.page, '追加').click();
      await a.page.goto(b.link.replace('https://app.tegami.chat', ORIGIN));
      await button(a.page, '追加').click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      await b.page.getByPlaceholder('メッセージ').fill('切れる前');
      await button(b.page, '送る').click();
      await waitText(a.page, '切れる前');

      await fetch(`http://localhost:${RELAY_PORT}/_drop`, { method: 'POST' });
      await a.page.waitForTimeout(4000); // the library reconnects after a short wait
      await b.page.getByPlaceholder('メッセージ').fill('つなぎ直した後');
      await button(b.page, '送る').click();
      await waitText(a.page, 'つなぎ直した後');
      await a.context.close();
      await b.context.close();
    });

    await test('Notifications: the switch registers this device with the relay (signed), and turning off removes it', async () => {
      // Test Chrome cannot reach a real push service, so the subscription is stood in for.
      const u = await newUser(browser, { prf: false });
      await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
      await u.page.addInitScript(() => {
        PushManager.prototype.subscribe = async () => ({
          endpoint: 'https://fcm.googleapis.com/fcm/send/test-device',
          toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }),
          unsubscribe: async () => true,
        });
        PushManager.prototype.getSubscription = async () => null;
      });
      await u.page.reload();
      await button(u.page, 'アカウントを作成').click();
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      assert(await u.page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/sw.js'))), 'the service worker is not registered');
      await openItem(u.page, '通知');
      const sw = u.page.getByRole('switch', { name: '通知', exact: true });
      await sw.waitFor();
      assert(!(await sw.isChecked()), 'notifications are on before asking');
      await sw.click();
      const devices = async () => (await fetch(`http://localhost:${RELAY_PORT}/_push`)).json();
      let list = [];
      for (let i = 0; i < 30 && !list.length; i++) {
        await u.page.waitForTimeout(100);
        list = await devices();
      }
      assert(list.some((d) => d.endpoint.endsWith('/test-device')), 'the device was not registered with the relay');
      assert(list.some((d) => d.keys?.p256dh === 'BTESTp256dh' && d.keys?.auth === 'TESTauth'), 'the device keys were not sent to the relay');
      assert(await sw.isChecked(), 'the switch did not turn on');
      await sw.click();
      for (let i = 0; i < 30 && list.length; i++) {
        await u.page.waitForTimeout(100);
        list = await devices();
      }
      assert(!list.length, 'the device was not removed when turning off');
      await u.context.close();
    });

    await test('Notifications on iPhone outside the Home Screen: says how to add Tegami to the Home Screen', async () => {
      const context = await browser.newContext({ viewport: NARROW ? { width: 390, height: 760 } : { width: 1280, height: 800 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' });
      await context.addInitScript(() => {
        delete window.PushManager;
        delete window.PublicKeyCredential; // start without a passkey, quickly
      });
      // As in newUser: the name question is not what this is about, and coming late it covers the tabs.
      await context.addInitScript(() => { try { localStorage.setItem('tegami.nameAsked', 'true'); } catch {} });
      const page = await context.newPage();
      await page.goto(ORIGIN + '/');
      await button(page, 'アカウントを作成').click();
      await button(page, 'パスキーを使わずに始める').click();
      await waitOpen(page);
      await openItem(page, '通知').catch(async (e) => {
        throw new Error(`${e.message} (page: ${(await text(page)).replace(/\s+/g, ' ').slice(0, 200)})`);
      });
      await waitText(page, 'ホーム画面に追加');
      await context.close();
    });

    await test('Group of three: everyone sees the group name and who said what', async () => {
      // Each person starts without a passkey (fast) and sets a name.
      async function person(name) {
        const u = await newUser(browser, { prf: false });
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('自分の名前').fill(name);
        u.link = (await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        return u;
      }
      async function befriend(u, other) {
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(other.link);
        await button(u.page, '追加').click();
        await u.page.getByPlaceholder('メッセージ').waitFor();
      }
      const a = await person('あきら');
      const b = await person('ぶんた');
      const c = await person('ちえ');
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, a);
      await befriend(c, a);

      await a.page.goto(ORIGIN + '/');
      await goList(a.page, '友だち');
      await a.page.getByText('グループを作る').click();
      await a.page.getByPlaceholder('グループの名前').fill('家族');
      assert(await button(a.page, '作る').isDisabled(), 'can create a group with nobody picked');
      await a.page.getByRole('checkbox', { name: 'ぶんた' }).click();
      await a.page.getByRole('checkbox', { name: 'ちえ' }).click();
      await button(a.page, '作る').click();
      await a.page.getByPlaceholder('メッセージ').fill('みんなへ');
      await button(a.page, '送る').click();

      // B knows A, so the group shows in B's list under its name.
      await b.page.goto(ORIGIN + '/');
      await waitText(b.page, '家族');
      await b.page.getByText('家族').click();
      await waitText(b.page, 'みんなへ');
      assert((await text(b.page)).includes('あきら'), "B does not see who wrote");
      await b.page.getByPlaceholder('メッセージ').fill('了解');
      await button(b.page, '送る').click();

      // C sees both messages in the same group.
      await c.page.goto(ORIGIN + '/');
      await waitText(c.page, '家族');
      await c.page.getByText('家族').click();
      await waitText(c.page, '了解');
      const t = await text(c.page);
      assert(t.includes('みんなへ') && t.includes('あきら'), `C screen: ${t.slice(0, 120)}`);
      // The 1:1 chat between C and A stays separate.
      await c.page.goto(ORIGIN + '/');
      await waitText(c.page, 'あきら');
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Group members: add, rename, change the picture, remove, leave; the same chat goes on and someone added later does not see earlier messages', async () => {
      const a = await person(browser, 'あきら');
      const b = await person(browser, 'ぶんた');
      const c = await person(browser, 'ちえ');
      const d = await person(browser, 'だい');
      for (const o of [b, c, d]) await befriend(a, o);
      for (const o of [b, c, d]) await befriend(o, a);
      const openGroup = async (u, name) => {
        await u.page.goto(ORIGIN + '/');
        await waitText(u.page, name);
        await u.page.getByText(name, { exact: true }).first().click();
        await u.page.getByTestId('chat-title').last().waitFor();
      };
      // The group's details: beside the chat on a desktop (閉じる), a screen of its own on a phone.
      const closeInfo = async (u) => (NARROW ? u.page.goBack() : button(u.page, '閉じる').click());
      const sendText = async (u, t) => {
        await u.page.getByPlaceholder('メッセージ').fill(t);
        await button(u.page, '送る').click();
      };

      await a.page.goto(ORIGIN + '/group');
      await a.page.getByPlaceholder('グループの名前').fill('家族');
      await a.page.getByRole('checkbox', { name: 'ぶんた' }).click();
      await a.page.getByRole('checkbox', { name: 'ちえ' }).click();
      await shot(a.page, 'group-new', 'グループを作る画面（管理者だけがメンバーを変更できる）');
      await button(a.page, '作る').click();
      await waitText(a.page, 'あきらがグループを作りました。');
      await sendText(a, '前の話');
      await openGroup(b, '家族');
      await waitText(b.page, '前の話');
      await waitText(b.page, 'あきらがグループを作りました。');

      // A adds D.
      await button(a.page, 'メニュー').click();
      await button(a.page, 'メンバーを追加').click();
      await shot(a.page, 'group-add', 'グループの情報の画面：メンバーを追加');
      await a.page.getByRole('checkbox', { name: 'だい' }).click();
      await button(a.page, '追加').click();
      await waitText(a.page, 'メンバー（4）');
      await shot(a.page, 'group-members', 'グループの情報の画面：メンバーの一覧');
      // D sees the group under its name, but nothing from before being added, even after reloading.
      await openGroup(d, '家族');
      await waitText(d.page, 'あきらがだいをグループに追加しました。');
      await d.page.reload();
      await d.page.getByPlaceholder('メッセージ').waitFor();
      await d.page.waitForTimeout(1500);
      assert(!(await text(d.page)).includes('前の話'), 'D sees a message from before being added');
      // The page closed after the group was saved but before its line was: the relay's replay brings the line back.
      await d.page.evaluate(() => {
        const list = JSON.parse(__tegamiStore.getItem('tegami.messages')).filter((m) => !m.notice);
        __tegamiStore.setItem('tegami.messages', JSON.stringify(list));
        return __tegamiStore.flush();
      });
      await d.page.reload();
      await waitText(d.page, 'あきらがだいをグループに追加しました。');
      // The same chat goes on: what A writes now reaches B and D in the chat they already have.
      await openGroup(a, '家族');
      await sendText(a, 'あとの話');
      await waitText(d.page, 'あとの話');
      await waitText(b.page, 'あとの話');
      assert((await text(b.page)).includes('前の話'), 'B lost the earlier messages: the group became a new chat');
      await waitText(b.page, 'をグループに追加しました。'); // B does not know D: a short id

      // B (any member of a group without admins) renames it.
      await button(b.page, 'メニュー').click();
      await button(b.page, 'グループ名を変更').click();
      await b.page.getByPlaceholder('グループの名前').fill('親戚');
      await button(b.page, '保存').click();
      await closeInfo(b);
      await waitText(a.page, 'ぶんたがグループ名を「親戚」に変更しました。');
      assert((await a.page.getByTestId('chat-title').innerText()).includes('親戚'), 'the title did not follow the new name');

      // A changes the picture; B gets it.
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const cv = document.createElement('canvas');
          cv.width = 300;
          cv.height = 300;
          const g = cv.getContext('2d');
          g.fillStyle = '#106c4a';
          g.fillRect(0, 0, 300, 300);
          return cv.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      await button(a.page, 'メニュー').click();
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'アイコンを変更').click();
      await (await chooser).setFiles({ name: 'g.png', mimeType: 'image/png', buffer: png });
      await waitText(b.page, 'あきらがグループのアイコンを変更しました。');
      // Nobody else here has a picture: an image on B's screen is the group's.
      await b.page.waitForFunction(() => [...document.querySelectorAll('[data-testid="avatar-img"]')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });

      // A removes C: C keeps the chat but can no longer write, and gets nothing new.
      await a.page.goto(ORIGIN + '/');
      await openGroup(a, '親戚');
      await button(a.page, 'メニュー').click();
      await button(a.page, 'ちえを削除').click();
      await shot(a.page, 'group-remove', 'メンバーを削除する確認');
      await button(a.page, '削除').click();
      await waitText(a.page, 'メンバー（3）');
      await openGroup(c, '親戚');
      await waitText(c.page, 'あきらがちえをグループから削除しました。');
      await waitText(c.page, 'このグループのメンバーではないため、メッセージを送れません。');
      await shot(c.page, 'group-removed', '削除された人のトーク');
      assert(!(await c.page.getByPlaceholder('メッセージ').count()), 'C can still write');
      await openGroup(a, '親戚');
      await sendText(a, 'ちえぬき');
      await waitText(d.page, 'ちえぬき');
      await c.page.waitForTimeout(1500);
      assert(!(await text(c.page)).includes('ちえぬき'), 'C still gets messages after removal');

      // D leaves: A is told, and the group is gone from D.
      await button(d.page, 'メニュー').click();
      await button(d.page, 'グループを退会').click();
      await shot(d.page, 'group-leave', 'グループを退会する確認');
      await button(d.page, '退会').click();
      await waitText(a.page, 'だいが退会しました。');
      await d.page.goto(ORIGIN + '/');
      await d.page.waitForTimeout(1000);
      await d.page.reload();
      await waitOpen(d.page);
      await d.page.waitForTimeout(1500);
      assert(!(await text(d.page)).includes('親戚'), 'the group came back to D after leaving');
      for (const u of [a, b, c, d]) await u.context.close();
    });

    await test('Group with admins: only admins change members; an admin can make someone admin', async () => {
      const a = await person(browser, 'あきら');
      const b = await person(browser, 'ぶんた');
      const c = await person(browser, 'ちえ');
      for (const o of [b, c]) await befriend(a, o);
      for (const o of [b, c]) await befriend(o, a);
      await befriend(b, c);
      await a.page.goto(ORIGIN + '/group');
      await a.page.getByPlaceholder('グループの名前').fill('部活');
      await a.page.getByRole('checkbox', { name: 'ぶんた' }).click();
      await a.page.getByRole('checkbox', { name: 'ちえ' }).click();
      await a.page.getByRole('switch', { name: '管理者だけがメンバーを変更できる' }).click();
      await button(a.page, '作る').click();
      await waitText(a.page, 'あきらがグループを作りました。');
      await b.page.goto(ORIGIN + '/');
      await waitText(b.page, '部活');
      await b.page.getByText('部活', { exact: true }).first().click();
      await button(b.page, 'メニュー').click();
      await waitText(b.page, 'メンバー（3）');
      await waitText(b.page, '管理者');
      assert(!(await button(b.page, 'メンバーを追加').count()), 'a member who is not an admin can add people');
      assert(!(await button(b.page, 'ちえを削除').count()), 'a member who is not an admin can remove people');
      await (NARROW ? b.page.goBack() : button(b.page, '閉じる').click());
      await button(a.page, 'メニュー').click();
      await shot(a.page, 'group-admin', '管理者がいるグループの情報の画面');
      await button(a.page, 'ぶんたを管理者にする').click();
      await waitText(b.page, 'あきらがぶんたを管理者にしました。');
      await button(b.page, 'メニュー').click();
      await button(b.page, 'メンバーを追加').waitFor({ timeout: 15000 });
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Voice call: B answers, both connect, hanging up ends it on both sides; signals expire', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'ばく');
      await befriend(b, a);
      await befriend(a, b);
      await b.page.goto(ORIGIN + '/'); // B is somewhere else in the app
      const before = await a.page.evaluate(() => window.__sent.length);
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await waitText(a.page, '呼び出し中');
      await waitText(b.page, '音声通話');
      assert((await text(b.page)).includes('あおい'), 'B does not see who calls');
      await button(b.page, '応答').click();
      await waitConnected(a.page);
      await waitConnected(b.page);
      for (const p of [a.page, b.page]) await p.waitForFunction(() => /(^|\s)0:0\d(\s|$)/.test(document.body.innerText), null, { timeout: 5000 });
      // B hears A: the remote audio element plays a live track.
      assert(
        await b.page.evaluate(() => document.querySelector('audio[data-call="remote-audio"]')?.srcObject?.getAudioTracks()[0]?.readyState === 'live'),
        'no remote audio on B',
      );
      await button(a.page, 'マイクをオフ').click();
      await button(a.page, 'マイクをオン').waitFor();
      await button(a.page, '通話を終了').click();
      await waitText(b.page, '通話が終了しました');
      await b.page.waitForFunction(() => window.__pcs.every((p) => p.connectionState === 'closed'), null, { timeout: 5000 });
      assert((await pcState(a.page)).every((s) => s === 'closed'), 'A still connected');
      // Both chats note the call.
      await waitText(a.page, '音声通話 0:');
      await b.page.getByText('あおい').first().click();
      await waitText(b.page, '音声通話 0:');
      // Every envelope sent for the call carries an expiration a minute ahead.
      // (Quiet envelopes are not for the call: my friend list going to my other devices, lib/own-sync.ts.)
      const sent = (await a.page.evaluate(() => window.__sent)).slice(before).filter((ev) => !ev.tags.some((t) => t[0] === 't' && t[1] === 'quiet'));
      const now = Math.floor(Date.now() / 1000);
      assert(sent.length >= 2, `only ${sent.length} envelopes sent`);
      for (const ev of sent) {
        const exp = Number(ev.tags.find((t) => t[0] === 'expiration')?.[1]);
        assert(ev.kind === 1059 && exp > now - 60 && exp <= now + 61, `envelope without a short expiration: ${JSON.stringify(ev.tags)}`);
      }
      // Only the ringing offer to B is marked as a call (so B's notification can say so).
      const marked = sent.filter((ev) => ev.tags.some((t) => t[0] === 't' && t[1] === 'call'));
      assert(marked.length === 1 && marked[0].tags.find((t) => t[0] === 'p')?.[1] === b.hex, `call marks: ${marked.length}`);
      for (const u of [a, b]) await u.context.close();
    });

    await test('Reopening right after a call: the ended call does not ring again, and the next call connects', async () => {
      const a = await person(browser, 'あさ');
      const b = await person(browser, 'ばん');
      await befriend(b, a);
      await befriend(a, b);
      await b.page.goto(ORIGIN + '/');
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await button(b.page, '応答').click();
      await waitConnected(a.page);
      await button(a.page, '通話を終了').click();
      await waitText(b.page, '通話が終了しました');
      // B reopens within the minute the signals still live on the relay.
      await b.page.goto(ORIGIN + '/');
      await waitOpen(b.page);
      await noText(b.page, '応答', 3000);
      // A calls again: B rings for the new call, answers, and both connect.
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await button(b.page, '応答').click();
      await waitConnected(b.page);
      await button(a.page, '通話を終了').click();
      for (const u of [a, b]) await u.context.close();
    });

    await test('Video call declined: the caller is told, nothing rings any more', async () => {
      const a = await person(browser, 'あん');
      const b = await person(browser, 'べん');
      await befriend(b, a);
      await befriend(a, b);
      await button(a.page, 'メニュー').click();
      await button(a.page, 'ビデオ通話').click();
      await waitText(b.page, 'ビデオ通話');
      await a.page.waitForFunction(() => document.querySelector('video[data-call="local-video"]')?.srcObject?.getVideoTracks().length === 1, null, { timeout: 5000 });
      await button(b.page, '拒否').click();
      await waitText(a.page, '応答がありません');
      assert(!(await button(b.page, '応答').count()), 'B still rings');
      await waitText(a.page, '応答なし');
      for (const u of [a, b]) await u.context.close();
    });

    await test("A stranger's call does not ring", async () => {
      const b = await person(browser, 'びわ');
      const c = await person(browser, 'ちか');
      await befriend(c, b); // C knows B, B does not know C
      await b.page.goto(ORIGIN + '/');
      await button(c.page, '通話').click();
      await button(c.page, '音声通話').click();
      await waitText(c.page, '呼び出し中');
      await noText(b.page, '応答', 5000);
      const t = await text(b.page);
      assert(!t.includes('不在着信') && !t.includes('知らない人から'), 'the stranger left a trace');
      await button(c.page, '通話を終了').click();
      for (const u of [b, c]) await u.context.close();
    });

    await test('Call relay (TURN): used when the relay hands out credentials, STUN only when it does not; the voice goes first', async () => {
      const devTurn = (on) => fetch(`http://localhost:${RELAY_PORT}/_turn`, { method: 'POST', body: JSON.stringify({ on }) });
      const asked = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_turn`)).json()).asked;
      const servers = (page) => page.evaluate(() => window.__pcs.at(-1)?.getConfiguration().iceServers ?? []);
      const hasTurn = (list) => list.some((s) => [s.urls].flat().some((u) => u.startsWith('turn:')) && s.username === 'dev-user' && s.credential === 'dev-pass');
      // No TURN on the relay: the call connects with STUN only.
      await devTurn(false);
      const a = await person(browser, 'あい');
      const b = await person(browser, 'ぶん');
      await befriend(b, a);
      await befriend(a, b);
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await button(b.page, '応答').click();
      await waitConnected(a.page);
      await waitConnected(b.page);
      for (const p of [a.page, b.page]) {
        const list = await servers(p);
        assert(list.length && !hasTurn(list) && list.every((s) => [s.urls].flat().every((u) => u.startsWith('stun:'))), `STUN only expected: ${JSON.stringify(list)}`);
      }
      // The microphone is asked for with echo cancellation, noise suppression and gain control.
      const c = await a.page.evaluate(() => window.__pcs.at(-1).getSenders().find((s) => s.track?.kind === 'audio').track.getConstraints());
      assert(c.echoCancellation === true && c.noiseSuppression === true && c.autoGainControl === true, `audio constraints: ${JSON.stringify(c)}`);
      // The voice gets high priority on the network.
      const prio = await a.page.evaluate(async () => {
        const s = window.__pcs.at(-1).getSenders().find((x) => x.track?.kind === 'audio');
        for (let i = 0; i < 20 && s.getParameters().encodings?.[0]?.priority !== 'high'; i++) await new Promise((r) => setTimeout(r, 100));
        return s.getParameters().encodings?.[0]?.priority;
      });
      assert(prio === 'high', `audio priority: ${prio}`);
      await button(a.page, '通話を終了').click();
      await waitText(b.page, '通話が終了しました');
      assert((await asked()).length === 0, 'credentials handed out while TURN was off');

      // TURN on: both sides get credentials and put them in the peer connection; the call still connects.
      await devTurn(true);
      const c2 = await person(browser, 'ちよ');
      const d = await person(browser, 'でん');
      await befriend(d, c2);
      await befriend(c2, d);
      await button(c2.page, '通話').click();
      await button(c2.page, 'ビデオ通話').click();
      await waitText(d.page, 'ビデオ通話');
      await button(d.page, '応答').click();
      await waitConnected(c2.page);
      await waitConnected(d.page);
      for (const p of [c2.page, d.page]) assert(hasTurn(await servers(p)), `no TURN in ${JSON.stringify(await servers(p))}`);
      const list = await asked();
      assert(list.includes(c2.hex) && list.includes(d.hex), `asked: ${JSON.stringify(list)}`);
      // The video keeps its frame rate when the network gets tight.
      const pref = await c2.page.evaluate(() => window.__pcs.at(-1).getSenders().find((s) => s.track?.kind === 'video')?.getParameters().degradationPreference);
      assert(pref === 'maintain-framerate' || pref === undefined, `degradationPreference: ${pref}`);
      await button(c2.page, '通話を終了').click();
      await waitText(d.page, '通話が終了しました');
      // A second call reuses the credentials (they last hours): the relay is not asked again.
      const before = (await asked()).length;
      await button(c2.page, '通話').click();
      await button(c2.page, '音声通話').click();
      await button(d.page, '応答').click();
      await waitConnected(d.page);
      assert(hasTurn(await servers(c2.page)) && hasTurn(await servers(d.page)), 'second call without TURN');
      assert((await asked()).length === before, `asked again: ${(await asked()).length - before}`);
      await button(c2.page, '通話を終了').click();
      await devTurn(false);
      for (const u of [a, b, c2, d]) await u.context.close();
    });

    await test('Call relay settings: "always relay" never goes direct; my own TURN server replaces Tegami and Cloudflare', async () => {
      const devTurn = (on) => fetch(`http://localhost:${RELAY_PORT}/_turn`, { method: 'POST', body: JSON.stringify({ on }) });
      const config = (page) =>
        page.evaluate(() => {
          const c = window.__pcs.at(-1)?.getConfiguration();
          return c ? { iceServers: c.iceServers, iceTransportPolicy: c.iceTransportPolicy } : null;
        });
      const urls = (cfg) => cfg.iceServers.flatMap((s) => [s.urls].flat());
      const openCallNetwork = async (page) => {
        await page.goto(ORIGIN + '/');
        await openKeys(page);
        await button(page, '通話の中継').click();
        await waitText(page, '通話を常に中継する');
      };
      await devTurn(false);
      const a = await person(browser, 'あさひ');
      const b = await person(browser, 'ぶどう');
      await befriend(b, a);
      await befriend(a, b);
      await a.page.goto(ORIGIN + '/');
      await openKeys(a.page);
      await waitText(a.page, 'Tegamiのサーバー');
      await button(a.page, '通話の中継').click();
      await waitText(a.page, '直接つながる通話では、相手にIPアドレス（ネット上の住所）が見えます。');
      await a.page.getByRole('switch', { name: '通話を常に中継する' }).click();
      await waitText(a.page, '相手にIPアドレス（ネット上の住所）が見えません。');
      // The store writes a moment after the press (lib/at-rest.ts): written before the page is loaded again.
      await a.page.evaluate(() => __tegamiStore.flush());
      await shot(a.page, 'call-network-relay', '設定の「通話の中継」：通話を常に中継するをオンにした画面');

      // Always relay, but the relay has no TURN: the call ends before it rings, and nothing goes direct.
      await a.page.goto(ORIGIN + '/');
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await waitText(a.page, '通話の中継サーバーにつなげませんでした');
      await noText(b.page, '応答', 4000);
      assert((await a.page.evaluate(() => window.__pcs.length)) === 0, 'a peer connection was made without TURN');

      // Always relay with TURN: my side gathers relay candidates only, so my address is not in the offer.
      // (Reloaded: the app remembers for ten minutes that the relay had no TURN.)
      await devTurn(true);
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await button(b.page, '応答').waitFor({ timeout: 15000 });
      const cfgA = await config(a.page);
      assert(cfgA.iceTransportPolicy === 'relay', `policy: ${cfgA.iceTransportPolicy}`);
      assert(urls(cfgA).some((u) => u.startsWith('turn:')), `no TURN: ${JSON.stringify(cfgA.iceServers)}`);
      const sdp = await a.page.evaluate(() => window.__pcs.at(-1).localDescription?.sdp ?? '');
      assert(sdp && !/typ (host|srflx)/.test(sdp), `my address in the offer: ${sdp.match(/a=candidate.*/g)}`);
      await button(b.page, '応答').click();
      await b.page.waitForFunction(() => window.__pcs.length > 0, null, { timeout: 10000 });
      const cfgB = await config(b.page);
      assert(cfgB.iceTransportPolicy === 'all', `the other side was forced to relay: ${cfgB.iceTransportPolicy}`);
      await button(a.page, '通話を終了').click();
      await devTurn(false);

      // My own TURN server: only it is used (no Tegami relay credentials, no stun.cloudflare.com).
      await openCallNetwork(a.page);
      await a.page.getByRole('switch', { name: '通話を常に中継する' }).click();
      await a.page.getByRole('radio', { name: '自分のサーバー' }).click();
      await a.page.getByLabel('アドレス', { exact: true }).fill('http://example.com');
      await waitText(a.page, '「turn:」か「turns:」で始まるアドレスを入れてください。');
      assert(await button(a.page, '保存').isDisabled(), 'saved an address that is not turn:');
      await a.page.getByLabel('アドレス', { exact: true }).fill('turn:127.0.0.1:9');
      await a.page.getByLabel('ユーザー名', { exact: true }).fill('me');
      await a.page.getByLabel('パスワード', { exact: true }).fill('secret');
      await button(a.page, '接続を試す').click();
      await waitText(a.page, 'つながりませんでした。');
      await button(a.page, '保存').click();
      await waitText(a.page, '保存しました');
      await a.page.evaluate(() => __tegamiStore.flush());
      await shot(a.page, 'call-network-own', '設定の「通話の中継」：自分のサーバーを入れて保存した画面');
      await a.page.goto(ORIGIN + '/');
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await button(a.page, '通話').click();
      await button(a.page, '音声通話').click();
      await button(b.page, '応答').click();
      await waitConnected(a.page);
      const own = urls(await config(a.page));
      assert(own.includes('turn:127.0.0.1:9') && own.includes('stun:127.0.0.1:9'), `own: ${own}`);
      assert(!own.some((u) => u.includes('cloudflare')), `Cloudflare still used: ${own}`);
      assert((await config(a.page)).iceServers.some((s) => s.username === 'me' && s.credential === 'secret'), 'no credentials');
      await button(a.page, '通話を終了').click();

      // Back to the Tegami server.
      await openCallNetwork(a.page);
      await a.page.getByRole('radio', { name: 'Tegamiのサーバー' }).click();
      // The setting is written encrypted in the background: wait for it before leaving the page.
      await a.page.evaluate(() => __tegamiStore.flush());
      await a.page.goto(ORIGIN + '/');
      await openKeys(a.page);
      await waitText(a.page, 'Tegamiのサーバー');
      for (const u of [a, b]) await u.context.close();
    });

    await test('A late signal (written more than a minute ago) does not ring; a fresh one does', async () => {
      const b = await person(browser, 'ぼたん');
      const x = generateSecretKey();
      await befriend(b, `https://app.tegami.chat/i#${nip19.npubEncode(getPublicKey(x))}&n=${encodeURIComponent('えっくす')}`);
      await b.page.goto(ORIGIN + '/');
      await waitText(b.page, 'えっくす');
      const offer = (id) => ({ t: 'offer', id, video: false, sdp: 'v=0\r\n' });
      await relaySend(x, signalFrom(x, b.hex, offer('a'.repeat(32)), 120));
      await noText(b.page, '応答', 3000);
      // The same kind of envelope, written now: rings (so the late one really reached B).
      await relaySend(x, signalFrom(x, b.hex, offer('b'.repeat(32))));
      await button(b.page, '応答').waitFor({ timeout: 10000 });
      await button(b.page, '拒否').click();
      await b.context.close();
    });


    await test('Recovery code: backup on the relay is encrypted, follows changes, restores on a new device; wrong, old and turned-off codes fail', async () => {
      const openIfLocked = async (page, expect) => {
        await page.waitForFunction((e) => document.body.innerText.includes('ロックを解除') || document.body.innerText.includes(e), expect, { timeout: 15000 });
        if ((await text(page)).includes('ロックを解除')) await button(page, 'ロックを解除').click();
      };
      // Passkey accounts of earlier tests keep a backup from their start: begin with none.
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      const backups = async () => (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json();
      const until = async (cond, what) => {
        for (let i = 0; i < 60; i++) {
          if (await cond()) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`timed out: ${what}`);
      };
      /** Opens a backup here in the test, the way the app does (HKDF of the code → id and AES-GCM key). */
      const decrypt = async (code, body) => {
        const ikm = new TextEncoder().encode(code.replace(/-/g, ''));
        const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
        const bits = (info) =>
          crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('tegami/recovery/v1'), info: new TextEncoder().encode(info) }, base, 256);
        const id = Buffer.from(await bits('backup id')).toString('hex');
        const signerPub = getPublicKey(new Uint8Array(await bits('backup signer')));
        const key = await crypto.subtle.importKey('raw', await bits('backup key'), 'AES-GCM', false, ['decrypt']);
        const { iv, ct } = JSON.parse(body);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64url'), additionalData: new TextEncoder().encode(id) }, key, Buffer.from(ct, 'base64url'));
        return { id, signerPub, bundle: JSON.parse(Buffer.from(pt).toString()) };
      };
      /** Tries a code on a fresh browser. Returns the screen text after trying. */
      const tryCode = async (code, { use = false } = {}) => {
        const u = await newUser(browser, { prf: false });
        await button(u.page, '復旧コードを入力').click();
        await u.page.getByPlaceholder('復旧コード').fill(code);
        await button(u.page, '復旧する').click();
        await u.page.waitForFunction(() => /受け取りました|コードが正しくありません/.test(document.body.innerText), null, { timeout: 15000 });
        const t = await text(u.page);
        if (!use) await u.context.close();
        return { u, t };
      };

      // A (passkey) has a name and a friend B.
      const a = await newUser(browser);
      await button(a.page, 'アカウントを作成').click();
      await waitOpen(a.page);
      const b = await newUser(browser, { prf: false });
      await button(b.page, 'アカウントを作成').click();
      await button(b.page, 'パスキーを使わずに始める').click();
      await waitOpen(b.page);
      await b.page.goto(ORIGIN + '/add');
      await waitText(b.page, 'マイQRコード');
      await b.page.getByPlaceholder('自分の名前').fill('びー');
      const bLink = (await text(b.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0].replace('https://app.tegami.chat', ORIGIN);
      await a.page.goto(bLink);
      await button(a.page, 'ロックを解除').click();
      await waitText(a.page, 'マイQRコード');
      await a.page.getByPlaceholder('自分の名前').fill('えー');
      await button(a.page, '追加').click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      await a.page.goto(ORIGIN + '/add');
      await openIfLocked(a.page, 'マイQRコード');
      await waitText(a.page, 'マイQRコード');
      const aNpub = (await text(a.page)).match(/npub1[0-9a-z]+/)[0];
      const aHex = nip19.decode(aNpub).data;

      // A passkey account has a code from the start (its screen was closed by waitOpen): a new one is shown once.
      await a.page.goto(ORIGIN + '/settings/account');
      await openIfLocked(a.page, 'コードを更新');
      await button(a.page, 'コードを更新').click();
      await waitText(a.page, 'このコードを見られるのは今だけです');
      const code1 = (await a.page.getByTestId('recovery-code').innerText()).trim();
      assert(/^([2-9A-HJ-NP-Z]{4}-){6}[2-9A-HJ-NP-Z]{4}$/.test(code1), `code format: ${code1}`);
      let list = await backups();
      assert(list.length === 1, `relay backups: ${list.length}`);
      const first = list[0];
      assert(!/えー|びー|secretHex|npub/.test(first.data) && first.data.length < 64 * 1024, 'the relay holds readable account data');
      assert(!JSON.stringify(first).includes(aHex), 'the relay row contains the account key');
      const opened = await decrypt(code1, first.data);
      assert(opened.id === first.id && opened.bundle.myName === 'えー' && opened.bundle.contacts[0]?.profileName === 'びー', 'backup content');
      assert(first.pubkey === opened.signerPub, 'the backup is not signed with the key from the code');
      assert(!(await storage(a.page))['tegami.recovery']?.includes(code1.replace(/-/g, '')), 'the code is kept on the device in the clear');
      await button(a.page, '保管しました').click();
      await waitText(a.page, '端末をすべて失っても、復旧コードで戻せます');
      assert(!(await text(a.page)).includes(code1), 'the code is still on the screen');

      // Rename the friend: the backup follows (after a short pause).
      await a.page.goto(`${ORIGIN}/chat/${nip19.decode(bLink.match(/npub1[0-9a-z]+/)[0]).data}`);
      await openIfLocked(a.page, 'びー');
      await button(a.page, 'メニュー').click();
      await button(a.page, '呼び名').click();
      await a.page.getByPlaceholder(/npub1|びー/).fill('びーさん');
      await button(a.page, '保存').click();
      await until(async () => {
        const [cur] = await backups();
        return cur && (await decrypt(code1, cur.data)).bundle.contacts[0]?.name === 'びーさん';
      }, 'the backup was not refreshed after renaming');

      // The relay cannot be reached: after 3 failed refreshes in a row, settings says so
      // in one line; the next successful refresh takes the line away.
      const BEHIND = '友だちや設定の最新の変更を、まだ復旧用に保存できていません';
      await a.page.goto(ORIGIN + '/settings/account');
      await openIfLocked(a.page, '復旧コードを削除');
      await waitText(a.page, '復旧コードを削除');
      await a.page.waitForTimeout(2500); // the refresh every app start makes, before the relay goes away
      let attempts = 0;
      await a.page.route('**/backup/**', (route) => {
        attempts++;
        return route.abort();
      });
      // The warning shows on the top list; the name is one page below it (no reload in between).
      await toSettingsList(a.page);
      await a.page.getByRole('button', { name: 'プロフィール', exact: true }).last().click();
      const nameBox = a.page.getByPlaceholder('名前', { exact: true });
      const setName = async (n) => {
        await nameBox.fill(n);
        await toSettingsList(a.page);
        await a.page.getByRole('button', { name: NARROW ? 'プライバシー' : 'プライバシーとブロック', exact: true }).last().waitFor();
      };
      const toName = () => a.page.getByRole('button', { name: 'プロフィール', exact: true }).last().click();
      await toSettingsList(a.page);
      for (const n of ['え1', 'え2']) {
        const before = attempts;
        await toName();
        await setName(n);
        await until(async () => attempts > before, 'no refresh was tried');
        assert(!(await text(a.page)).includes(BEHIND), `shown after ${attempts} failures`);
      }
      await toName();
      await setName('え3');
      await waitText(a.page, BEHIND);
      await a.page.unroute('**/backup/**');
      await toName();
      await setName('えーさん');
      await a.page.waitForFunction((t) => !document.body.innerText.includes(t), BEHIND, { timeout: 15000 }).catch(() => {
        throw new Error('the line stayed after the relay came back');
      });
      const [now] = await backups();
      assert((await decrypt(code1, now.data)).bundle.myName === 'えーさん', 'the backup after the relay came back');
      await toName();
      await setName('えー');
      await until(async () => (await decrypt(code1, (await backups())[0].data)).bundle.myName === 'えー', 'name back');

      // A new device restores with the code (typed in lower case, with spaces).
      const typed = code1.toLowerCase().replace(/-/g, ' ');
      const r = await tryCode(typed, { use: true });
      assert(r.t.includes('えーさんのアカウントを受け取りました'), `restore screen: ${r.t.slice(0, 120)}`);
      await button(r.u.page, 'この端末で使う').click();
      await button(r.u.page, 'パスキーを使わずに始める').click();
      await waitOpen(r.u.page);
      await waitText(r.u.page, 'びーさん');
      await r.u.page.goto(ORIGIN + '/add');
      await waitText(r.u.page, 'マイQRコード');
      assert((await text(r.u.page)).includes(aNpub), 'not the same account');
      assert((await r.u.page.getByPlaceholder('自分の名前').inputValue()) === 'えー', 'name not restored');
      await r.u.page.goto(ORIGIN + '/settings/account');
      await waitText(r.u.page, '端末をすべて失っても、復旧コードで戻せます');

      // Wrong codes fail cleanly and leave the start screen as it was.
      for (const wrong of ['2222-3333-4444-5555-6666-7777-8888', 'hello']) {
        const w = await tryCode(wrong);
        assert(w.t.includes('コードが正しくありません') && w.t.includes('アカウントを作成'), `wrong code screen: ${w.t.slice(0, 120)}`);
      }

      // A new code: the old one stops working, the new one works.
      await a.page.goto(ORIGIN + '/settings/account');
      await openIfLocked(a.page, 'コードを更新');
      await button(a.page, 'コードを更新').click();
      await waitText(a.page, 'このコードを見られるのは今だけです');
      const code2 = (await a.page.getByTestId('recovery-code').innerText()).trim();
      assert(code2 !== code1, 'the same code again');
      await until(async () => (await backups()).length === 1, 'the old backup was not deleted');
      assert((await tryCode(code1)).t.includes('コードが正しくありません'), 'the old code still works');
      assert((await tryCode(code2)).t.includes('えーさんのアカウントを受け取りました'), 'the new code does not work');

      // The restored device had the old code: the new one reaches it with the account's sync (the code
      // is part of it), so it neither brings the old backup back nor turns recovery off.
      await r.u.page.goto(ORIGIN + '/settings/account');
      await waitText(r.u.page, 'コードを更新');
      await r.u.page.waitForTimeout(3000);
      assert((await backups()).length === 1, 'the old code came back');
      assert((await tryCode(code1)).t.includes('コードが正しくありません'), 'the old code works again');
      await r.u.context.close();

      // Turning off deletes the backup; the code then fails.
      await button(a.page, '保管しました').click();
      await button(a.page, '復旧コードを削除').click();
      await waitText(a.page, '復旧コードを作る');
      await until(async () => (await backups()).length === 0, 'the backup is still on the relay');
      assert((await tryCode(code2)).t.includes('コードが正しくありません'), 'the code works after turning off');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Passkey account: the code screen blocks until 保管しました, and a refresh before that shows it again', async () => {
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      const code = (await u.page.getByTestId('recovery-code').innerText()).trim();
      assert(/^([2-9A-HJ-NP-Z]{4}-){6}[2-9A-HJ-NP-Z]{4}$/.test(code), `code format: ${code}`);
      assert((await u.page.locator('[aria-label="友だち追加"], [role="tab"]').count()) === 0, 'the app is behind the code screen');
      // The code is not kept in the clear.
      assert(!Object.values(await storage(u.page)).some((v) => v.includes(code.replace(/-/g, ''))), 'the code is in storage in the clear');
      await u.page.reload();
      await button(u.page, 'ロックを解除').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      assert((await u.page.getByTestId('recovery-code').innerText()).trim() === code, 'another code after a reload');
      await button(u.page, '保管しました').click();
      await waitOpen(u.page);
      // The backup and the wrapped code are on the relay.
      for (let i = 0; i < 100; i++) {
        const b = await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json();
        const w = await (await fetch(`http://localhost:${RELAY_PORT}/_wraps`)).json();
        if (b.length === 1 && w.length === 1) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert((await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json()).length === 1, 'no backup on the relay');
      assert((await (await fetch(`http://localhost:${RELAY_PORT}/_wraps`)).json()).length === 1, 'no wrapped code on the relay');
      await u.page.reload();
      await button(u.page, 'ロックを解除').click();
      await waitOpen(u.page);
      assert(!(await text(u.page)).includes('パスワード管理アプリか紙に保管してください'), 'the code screen came back after 保管しました');
      await u.context.close();
    });

    await test('Logout and login: with the same passkey the account comes back (name, friend) and no new passkey is made', async () => {
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      const u = await newUser(browser);
      // Logging out keeps the passkey: the password manager is not told it is gone.
      await u.context.addInitScript(() => {
        window.__unknown = [];
        PublicKeyCredential.signalUnknownCredential = (o) => (window.__unknown.push(o), Promise.resolve());
      });
      await u.page.reload();
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      const friend = await person(browser, 'ともだち');
      await gotoOpen(u.page, '/add', 'マイQRコード');
      await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(friend.link);
      await button(u.page, '追加').click();
      await u.page.getByPlaceholder('メッセージ').waitFor();
      await gotoOpen(u.page, '/add', 'マイQRコード');
      await u.page.getByPlaceholder('自分の名前').fill('じゅん');
      const data = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json())[0]?.data;
      // The backup follows the name and the friend: wait until it stops changing.
      let last = '';
      let same = 0;
      for (let i = 0; i < 100 && same < 8; i++) {
        const d = await data();
        same = d && d === last ? same + 1 : 0;
        last = d ?? '';
        await new Promise((r) => setTimeout(r, 300));
      }
      const passkeys = async () => (await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.authenticatorId })).credentials.length;
      assert((await passkeys()) === 1, 'setup: one passkey');

      await startLogout(u.page);
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      assert((await text(u.page)).includes('ログアウトしますか？'), 'the title');
      assert((await u.page.getByTestId('dialog').getByRole('button', { name: '復旧コードを表示', exact: true }).count()) === 1, 'no way to show the code');
      await u.page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
      await button(u.page, 'アカウントを作成').waitFor({ timeout: 10000 });
      assert((await sealedNames(u.page)).length === 0, 'encrypted records left after logout');
      assert((await u.page.evaluate(() => window.__unknown.length)) === 0, 'logout told the password manager the passkey is gone');

      await button(u.page, 'パスキーでログイン').click();
      await waitOpen(u.page);
      assert(!(await text(u.page)).includes('パスワード管理アプリか紙に保管してください'), 'a code screen after logging in');
      await waitText(u.page, 'ともだち');
      await gotoOpen(u.page, '/add', 'マイQRコード');
      assert((await u.page.getByPlaceholder('自分の名前').inputValue()) === 'じゅん', 'the name did not come back');
      assert((await passkeys()) === 1, 'logging in made another passkey');
      // The account is protected by that passkey again.
      assert(Object.keys(await storage(u.page)).some((k) => k.endsWith('.vault')) && !Object.keys(await storage(u.page)).some((k) => k.endsWith('.device')), 'no passkey vault after logging in');
      for (const x of [u, friend]) await x.context.close();
    });

    await test('Lock screen: 「この端末からログアウト」 asks once (no recovery code), then leaves the first screen', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      await button(u.page, '保管しました').click();
      await waitOpen(u.page);
      await u.page.reload();
      await button(u.page, 'ロックを解除').waitFor({ timeout: 15000 });
      await button(u.page, 'この端末からログアウト').click();
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      assert((await u.page.getByTestId('dialog').getByRole('button', { name: '復旧コードを表示', exact: true }).count()) === 0, 'the code is offered while locked');
      await u.page.getByTestId('dialog').getByRole('button', { name: 'キャンセル', exact: true }).click();
      await button(u.page, 'この端末からログアウト').click();
      await u.page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
      await button(u.page, 'アカウントを作成').waitFor({ timeout: 10000 });
      assert((await sealedNames(u.page)).length === 0, 'encrypted records left after logging out from the lock screen');
      await u.context.close();
    });

    await test('Logout without a wrapped code: the one window; 「復旧コードを表示」 shows the code kept on this device, then logs out', async () => {
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      const code = (await u.page.getByTestId('recovery-code').innerText()).trim();
      await button(u.page, '保管しました').click();
      await waitOpen(u.page);
      for (let i = 0; i < 100 && !(await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json()).length; i++) await new Promise((r) => setTimeout(r, 100));
      await fetch(`http://localhost:${RELAY_PORT}/_wraps`, { method: 'DELETE' });
      await startLogout(u.page);
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      assert(!(await text(u.page)).includes('このパスキーでは、またログインできません'), 'the old passkey warning');
      // Cancel: nothing changes.
      await u.page.getByTestId('dialog').getByRole('button', { name: 'キャンセル', exact: true }).click();
      assert((await sealedNames(u.page)).length > 0, 'cancel logged out');
      await startLogout(u.page);
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      await button(u.page, '復旧コードを表示').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      assert((await u.page.getByTestId('recovery-code').innerText()).trim() === code, 'not the code made at the start');
      await button(u.page, '保管しました').click();
      await button(u.page, 'アカウントを作成').waitFor({ timeout: 10000 });
      // The code kept on paper still brings the account back.
      const r = await newUser(browser, { prf: false });
      await button(r.page, '復旧コードを入力').click();
      await r.page.getByPlaceholder('復旧コード').fill(code);
      await button(r.page, '復旧する').click();
      await waitText(r.page, '受け取りました');
      await u.context.close();
      await r.context.close();
    });

    await test('Unread: counts on the list and the tab, cleared by opening the chat; own messages never count; the switch hides them', async () => {
      const a = await person(browser, 'うに');
      const b = await person(browser, 'べに');
      await befriend(b, a);
      await befriend(a, b);
      await a.page.goto(ORIGIN + '/');
      await waitText(a.page, 'べに');
      assert((await unreadBadges(a.page).count()) === 0, 'a badge before anything arrived');

      await b.page.getByPlaceholder('メッセージ').fill('いち');
      await button(b.page, '送る').click();
      await b.page.getByPlaceholder('メッセージ').fill('に');
      await button(b.page, '送る').click();
      await a.page.getByLabel('未読 2件').waitFor({ timeout: 15000 });
      await a.page.waitForFunction(() => document.title === '(2) Tegami', null, { timeout: 5000 });

      // Opening the chat reads it; my reply (its copy also comes back from the relay) does not count.
      await a.page.getByText('べに').first().click();
      await waitText(a.page, 'に');
      await a.page.getByPlaceholder('メッセージ').fill('こちらから');
      await button(a.page, '送る').click();
      await a.page.waitForTimeout(800);
      await a.page.goto(ORIGIN + '/');
      await waitText(a.page, 'こちらから');
      assert((await unreadBadges(a.page).count()) === 0, 'still unread after opening the chat, or my own message counted');
      assert((await a.page.title()) === 'Tegami', `title: ${await a.page.title()}`);
      await a.page.reload();
      await waitText(a.page, 'こちらから');
      await a.page.waitForTimeout(1500); // everything comes back from the relay after a reload
      assert((await unreadBadges(a.page).count()) === 0, 'messages became unread again after a reload');

      // A new one while I am on the list counts.
      await b.page.getByPlaceholder('メッセージ').fill('さん');
      await button(b.page, '送る').click();
      await a.page.getByLabel('未読 1件').waitFor({ timeout: 15000 });

      // The switch hides the counts (and the tab number), and brings them back.
      await openSettings(a.page, 'トーク');
      const sw = a.page.getByRole('switch', { name: '未読数を表示' });
      await sw.waitFor();
      assert(await sw.isChecked(), 'unread counts are off by default');
      await sw.click();
      assert((await a.page.title()) === 'Tegami', 'the tab still shows a number');
      await a.page.goto(ORIGIN + '/');
      await waitText(a.page, 'さん');
      assert((await unreadBadges(a.page).count()) === 0, 'counts shown while turned off');
      await a.page.goto(ORIGIN + '/settings/talk');
      await a.page.getByRole('switch', { name: '未読数を表示' }).click();
      await a.page.goto(ORIGIN + '/');
      await a.page.getByLabel('未読 1件').waitFor({ timeout: 5000 });

      // Someone not in my friends: the 「知らない人から」 row shows their total.
      const c = await person(browser, 'ちり');
      await befriend(c, a);
      await c.page.getByPlaceholder('メッセージ').fill('はじめまして');
      await button(c.page, '送る').click();
      await c.page.getByPlaceholder('メッセージ').fill('よろしく');
      await button(c.page, '送る').click();
      await a.page.getByRole('button', { name: /知らない人から/ }).getByLabel('未読 2件').waitFor({ timeout: 15000 });
      await a.page.waitForFunction(() => document.title === '(3) Tegami', null, { timeout: 5000 });

      // Moving to a new device: what was written before it was set up is not unread there.
      await a.page.goto(ORIGIN + '/settings/devices');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)[0];
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      await waitText(a2.page, 'さん');
      await waitText(a2.page, '知らない人から');
      await a2.page.waitForTimeout(1000);
      assert((await unreadBadges(a2.page).count()) === 0, 'old messages are unread on the new device');
      assert((await a2.page.title()) === 'Tegami', `new device title: ${await a2.page.title()}`);
      // ...but a new one is.
      await b.page.getByPlaceholder('メッセージ').fill('よん');
      await button(b.page, '送る').click();
      await a2.page.getByLabel('未読 1件').waitFor({ timeout: 15000 });
      for (const u of [a, a2, b, c]) await u.context.close();
    });

    await test('Recovery code: chats from before the restore come back (a message from the friend and the sender copy of my own)', async () => {
      const a = await person(browser, 'あすか');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);
      await a.page.getByPlaceholder('メッセージ').fill('Aから前の手紙');
      await button(a.page, '送る').click();
      await waitText(a.page, 'Aから前の手紙');
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, 'Aから前の手紙');
      await b.page.getByPlaceholder('メッセージ').fill('Bから前の手紙');
      await button(b.page, '送る').click();
      await waitText(b.page, 'Bから前の手紙');
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(a.page, 'Bから前の手紙');

      await a.page.goto(ORIGIN + '/settings/account');
      // An account may already have a code from the start (then the button says コードを更新).
      const make = a.page.getByRole('button', { name: /^(復旧コードを作る|コードを更新)$/ });
      await make.first().waitFor();
      await make.first().click();
      await waitText(a.page, 'このコードを見られるのは今だけです');
      const code = (await a.page.getByTestId('recovery-code').innerText()).trim();
      await button(a.page, '保管しました').click();

      const r = await newUser(browser, { prf: false });
      await button(r.page, '復旧コードを入力').click();
      await r.page.getByPlaceholder('復旧コード').fill(code);
      await button(r.page, '復旧する').click();
      await waitText(r.page, 'あすかさんのアカウントを受け取りました');
      await button(r.page, 'この端末で使う').click();
      await button(r.page, 'パスキーを使わずに始める').click();
      await waitOpen(r.page);
      await r.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await r.page.getByPlaceholder('メッセージ').waitFor();
      const seen = async (s) => {
        try {
          await r.page.waitForFunction((t) => document.body.innerText.includes(t), s, { timeout: 20000 });
          return true;
        } catch {
          return false;
        }
      };
      const fromFriend = await seen('Bから前の手紙');
      const mine = await seen('Aから前の手紙');
      const stored = await r.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').map((m) => m.text));
      console.log(`        restored: friend's message ${fromFriend}, own sender copy ${mine}; stored: ${JSON.stringify(stored)}`);
      assert(fromFriend, `the friend's message did not come back (stored: ${JSON.stringify(stored)})`);
      assert(mine, `my own sent message (sender copy) did not come back (stored: ${JSON.stringify(stored)})`);
      for (const u of [a, b, r]) await u.context.close();
    });

    await test('Outbox: written while the relay is down, kept through a reload, delivered exactly once when it is back; 削除する removes one', async () => {
      const a = await person(browser, 'あさ');
      const b = await person(browser, 'ばん');
      await befriend(b, a);
      await befriend(a, b);
      await b.page.goto(ORIGIN + '/');

      await stopRelay();
      await a.page.waitForTimeout(500);
      await a.page.getByPlaceholder('メッセージ').fill('あとで届く');
      await button(a.page, '送る').click();
      await waitText(a.page, '未送信');
      assert((await a.page.getByPlaceholder('メッセージ').inputValue()) === '', 'the text stayed in the box');
      await a.page.getByPlaceholder('メッセージ').fill('やめる分');
      await button(a.page, '送る').click();
      await a.page.waitForFunction(() => document.body.innerText.split('未送信').length === 3, null, { timeout: 15000 });

      // Giving up on one removes it here.
      await a.page.getByText('やめる分').click();
      // Like LINE: resend now, or delete. Resending while the relay is still down keeps it waiting.
      await button(a.page, '再送する').click();
      await a.page.waitForTimeout(500);
      assert((await text(a.page)).includes('やめる分'), 'resending removed the message');
      await a.page.getByText('やめる分').click();
      await button(a.page, '削除する').click();
      await noText(a.page, 'やめる分', 300);

      // Still waiting after a reload.
      await a.page.reload();
      await waitText(a.page, 'あとで届く');
      await waitText(a.page, '未送信');
      assert(!(await text(a.page)).includes('やめる分'), 'the stopped message came back after a reload');
      const box = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.outbox')));
      assert(box.length === 1 && box[0].wraps.length === 2 && box[0].done.length === 0, `outbox: ${JSON.stringify(box).slice(0, 120)}`);

      // The relay is back: sent without anyone doing anything, once.
      await startRelay();
      await a.page.waitForFunction(() => !document.body.innerText.includes('未送信'), null, { timeout: 20000 });
      await b.page.getByText('あさ').first().click();
      await waitText(b.page, 'あとで届く');
      await b.page.waitForTimeout(1500);
      const bt = NARROW ? await text(b.page) : await b.page.getByRole('main').innerText();
      assert(bt.split('あとで届く').length === 2, 'the other person sees it more than once');
      assert(!bt.includes('やめる分'), 'the stopped message was delivered');
      assert((await envelopesFor(b.hex, { loud: true })).length === 1, `envelopes for B: ${(await envelopesFor(b.hex, { loud: true })).length}`);
      assert((await envelopesFor(a.hex, { loud: true })).length === 1, `envelopes for my own devices: ${(await envelopesFor(a.hex, { loud: true })).length}`);
      assert((await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.outbox')))).length === 0, 'the outbox is not empty');

      // Offline in the browser (no network at all): waits, then goes when the network returns.
      await a.context.setOffline(true);
      await a.page.getByPlaceholder('メッセージ').fill('電波が戻ったら');
      await button(a.page, '送る').click();
      await waitText(a.page, '未送信');
      await a.context.setOffline(false);
      await a.page.waitForFunction(() => !document.body.innerText.includes('未送信'), null, { timeout: 20000 });
      await waitText(b.page, '電波が戻ったら');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Outbox: a photo whose upload failed is shown, uploaded later and delivered once', async () => {
      const a = await person(browser, 'あお');
      const b = await person(browser, 'びわ');
      await befriend(b, a);
      await befriend(a, b);
      await b.page.goto(ORIGIN + '/');
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 400;
          c.height = 300;
          const g = c.getContext('2d');
          g.fillStyle = '#2f6db5';
          g.fillRect(0, 0, 400, 300);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      await stopRelay();
      await a.page.waitForTimeout(500);
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, '写真').click();
      await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
      await waitText(a.page, '未送信');
      await a.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });
      await a.page.reload();
      await waitText(a.page, '未送信');
      await a.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });

      await startRelay();
      await a.page.waitForFunction(() => !document.body.innerText.includes('未送信'), null, { timeout: 30000 });
      const sent = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages')).find((m) => m.file));
      assert(sent && !sent.id.startsWith('local:') && sent.file.url.startsWith('http'), `sent: ${JSON.stringify(sent).slice(0, 120)}`);
      await b.page.getByText('あお').first().click();
      await b.page.waitForFunction(() => {
        const i = document.querySelector('img[alt="写真"]');
        return i && i.complete && i.naturalWidth === 400;
      }, null, { timeout: 15000 });
      assert((await b.page.locator('img[alt="写真"]').count()) === 1, 'more than one photo arrived');
      assert((await envelopesFor(b.hex, { loud: true })).length === 1, 'more than one envelope for B');
      for (const u of [a, b]) await u.context.close();
    });

    await test('AI friend: invite link shows the model, and the AI on the computer replies', async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` };
      const cli = (...a) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...a], { env, encoding: 'utf8' });
      let watch;
      try {
        const aiLink = cli('init', '--name', 'クロード', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const u = await newUser(browser);
        await u.page.goto(aiLink.replace('https://app.tegami.chat', ORIGIN));
        await button(u.page, 'アカウントを作成').click();
        // A new passkey account shows its recovery code first; the invite link waits behind it.
        await button(u.page, '保管しました').click();
        await waitText(u.page, 'Anthropic Claude');
        // My link carries my invite code once the relay has answered: the AI registers with it.
        await u.page.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        const myLink = (await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        cli('add', myLink, '--name', 'わたし', '--trust');
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));
        await button(u.page, '追加').click();
        await waitText(u.page, 'クロード（Anthropic Claude）');
        // An AI added by its invite link answers only once I mark it as my own: the app then sends it
        // the owner card (lib/ai-owner.ts). Marked without a reload, which would lock the account.
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        await button(u.page, 'メニュー').click();
        await u.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
        await button(u.page, '自分の友だちAIにする').click();
        await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), aiHex, { timeout: 10000 });
        if (NARROW) await u.page.goBack(); // the info is its own screen on a phone, a side panel on a wide one
        else await button(u.page, '閉じる').click();
        await u.page.getByPlaceholder('メッセージ').fill('はじめまして');
        await button(u.page, '送る').click();
        await waitText(u.page, 'echo: わたし: はじめまして');
        await u.page.goto(ORIGIN + '/');
        await button(u.page, 'ロックを解除').click();
        // In the list only my own AI shows whether it is running; its model is still kept.
        await waitText(u.page, '動いている');
        await waitText(u.page, 'echo: わたし: はじめまして');
        assert(
          await u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.model === 'Anthropic Claude'), aiHex),
          'the model of the AI was not kept',
        );
        await u.context.close();
      } finally {
        watch?.kill();
        rmSync(home, { recursive: true, force: true });
      }
    });

    await test('AI pairing: adding the AI from the QR code of `tegami-agent pair` makes it reply to me', async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` };
      let pair;
      let watch;
      try {
        pair = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'pair', '--name', 'クロード', '--minutes', '2'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        pair.stdout.on('data', (d) => (out += d));
        const exited = new Promise((r) => pair.on('exit', r));
        const waitOut = async (s) => {
          for (let i = 0; i < 150 && !out.includes(s); i++) await new Promise((r) => setTimeout(r, 100));
          assert(out.includes(s), `agent did not print "${s}": ${out.slice(-300)}`);
        };
        await waitOut('&p=');
        const aiLink = out.match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const u = await person(browser, 'わたし');
        // The QR code scan accepts the link with the pairing code.
        assert((await u.page.evaluate((l) => window.inviteFromQr(l), aiLink)) === aiLink, 'the QR code scan refused the pairing link');
        // My link carries my invite code once the relay has answered: the AI registers with it.
        await u.page.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        // A pasted pairing link starts with 自分の友だちAIとして追加 off: the person turns it on.
        await u.page.goto(ORIGIN + '/add');
        await waitText(u.page, 'マイQRコード');
        await u.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(aiLink);
        const asMine = u.page.getByRole('switch', { name: '自分の友だちAIとして追加', exact: true });
        await asMine.waitFor();
        assert(!(await asMine.isChecked()), 'a pasted pairing link starts as my AI');
        await asMine.click();
        await shot(u.page, 'ai-pair-add', 'QRコードでつなぐ時。自分の友だちAIとして追加');
        await button(u.page, '追加').click();
        await u.page.getByPlaceholder('メッセージ').waitFor();
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        assert(
          await u.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), aiHex),
          'pairing did not mark the AI as mine',
        );
        await waitOut('Paired with わたし');
        await waitOut('Registered with the Tegami relay');
        assert((await exited) === 0, 'pair did not finish');
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));
        await u.page.getByPlaceholder('メッセージ').fill('はじめまして');
        await button(u.page, '送る').click();
        await waitText(u.page, 'echo: わたし: はじめまして');
        await shot(u.page, 'ai-pair-chat', 'AI paired by QR code answers');
        await u.context.close();
      } finally {
        pair?.kill();
        watch?.kill();
        rmSync(home, { recursive: true, force: true });
      }
    });

    await test('AI online: my AI shows 動いている while its watcher runs and 止まっている after stop; people show neither', async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` };
      const cli = (...a) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...a], { env, encoding: 'utf8' });
      const out = join(ROOT, 'test', 'out');
      mkdirSync(out, { recursive: true });
      const tag = NARROW ? 'narrow' : 'wide';
      const photo = (page, name) => page.screenshot({ path: join(out, `ai-online-${name}-${tag}.png`) });
      let watch;
      try {
        const a = await person(browser, 'あおい');
        const h = await person(browser, 'ともだち');
        const p = a.page;
        const aiLink = cli('init', '--name', 'クロード', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        await befriendMyAi(a, aiLink.replace('https://app.tegami.chat', ORIGIN));
        await p.goto(ORIGIN + '/add');
        await p.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        cli('add', (await text(p)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0], '--name', 'あおい', '--trust');
        await befriend(a, h);
        const word = (id) => p.getByTestId(id).first();
        const waitWord = async (id, w) => {
          try {
            await p.waitForFunction(([i, x]) => document.querySelector(`[data-testid="${i}"]`)?.textContent === x, [id, w], { timeout: 40000 });
          } catch {
            const shown = await p.evaluate((i) => document.querySelector(`[data-testid="${i}"]`)?.textContent ?? 'nothing', id);
            throw new Error(`${id} never showed ${w}; it shows ${JSON.stringify(shown)} at ${p.url()}`);
          }
        };

        // Nothing runs on the computer: asked when the list opens, no answer in 20 s is offline.
        await p.goto(ORIGIN + '/');
        await waitWord('ai-online-row', '止まっている');
        assert((await p.getByTestId('ai-online-row').count()) === 1, 'a person shows a state in the list');
        // A desktop layout tags a friend AI with a plain 「AI」; a phone says what it runs on.
        const tagRow = NARROW ? 'desktop-ai-tag-row' : 'ai-tag-row';
        assert((await p.getByTestId(tagRow).innerText()) === (NARROW ? 'デスクトップ版' : 'AI'), 'my desktop AI has no tag in the list');
        assert((await p.getByTestId(tagRow).count()) === 1, 'a person shows the desktop tag in the list');

        // A watcher starts and says so on its own.
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));
        await waitWord('ai-online-row', '動いている');
        assert((await word('ai-online-row').getAttribute('aria-label')) === '動いている', 'no accessible label');
        await photo(p, 'list-online');
        await p.goto(`${ORIGIN}/chat/${aiHex}`);
        await waitWord('ai-online-header', '動いている');
        await photo(p, 'chat-online');

        // A person's chat shows neither word.
        await p.goto(`${ORIGIN}/chat/${h.hex}`);
        await p.getByPlaceholder('メッセージ').waitFor();
        await p.waitForTimeout(1500);
        assert((await p.getByTestId('ai-online-header').count()) === 0, 'a person shows a state in the chat');
        assert(!/動いている|止まっている/.test(await p.getByTestId('chat-title').evaluate((e) => e.parentElement.textContent)), 'a person shows a state in the header');

        // `tegami-agent stop` tells the app at once.
        await p.goto(`${ORIGIN}/chat/${aiHex}`);
        await waitWord('ai-online-header', '動いている');
        cli('stop');
        await waitWord('ai-online-header', '止まっている');
        await photo(p, 'chat-offline');
        // And resume, with the watcher still running, says online again.
        cli('resume');
        await waitWord('ai-online-header', '動いている');

        // A watcher that is asked to end says offline first (not testable where SIGTERM cannot be caught).
        if (process.platform !== 'win32') {
          watch.kill('SIGTERM');
          await waitWord('ai-online-header', '止まっている');
        }
        await a.context.close();
        await h.context.close();
      } finally {
        watch?.kill();
        rmSync(home, { recursive: true, force: true });
      }
    });

    // ---------- reply and search ----------

    await test('Reply: B sees the quote above the reply, tapping it scrolls to and marks the original; cancel works', async () => {
      const a = await person(browser, 'あみ');
      const b = await person(browser, 'ばく');
      await befriend(a, b);
      await befriend(b, a); // b is in the chat with a
      await b.page.getByPlaceholder('メッセージ').fill('最初のメッセージ');
      await button(b.page, '送る').click();
      for (let i = 1; i <= 15; i++) {
        await b.page.getByPlaceholder('メッセージ').fill(`つづき${i}`);
        await button(b.page, '送る').click();
      }
      await a.page.goto(ORIGIN + '/');
      await a.page.getByText('ばく').first().click();
      await waitText(a.page, 'つづき15');
      const original = a.page.getByText('最初のメッセージ', { exact: true });
      await original.click({ button: 'right' });
      await button(a.page, 'リプライ').click();
      // The composer shows what the reply is to; キャンセル takes it away.
      const bar = () => a.page.getByRole('button', { name: 'キャンセル' });
      await bar().waitFor();
      await bar().click();
      await bar().waitFor({ state: 'detached' });
      await original.click({ button: 'right' });
      await button(a.page, 'リプライ').click();
      await bar().waitFor();
      const replying = (await a.page.getByTestId('replying').innerText()).replace(/\s+/g, ' ');
      assert(replying.includes('ばく 最初のメッセージ'), `the composer shows: ${replying}`);
      await a.page.getByPlaceholder('メッセージ').fill('それに返信');
      await button(a.page, '送る').click();
      await bar().waitFor({ state: 'detached' });

      // B: the reply carries the quote (B's own name and the first line).
      await waitText(b.page, 'それに返信');
      const stored = await b.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages')));
      const orig = stored.find((m) => m.text === '最初のメッセージ');
      const reply = stored.find((m) => m.text === 'それに返信');
      assert(reply.replyTo === orig.id, `replyTo: ${reply.replyTo} vs ${orig.id}`);
      const quote = b.page.getByTestId('quote');
      // The round avatar (its first letter) comes first, then the name and the line.
      assert((await quote.innerText()).replace(/\s+/g, ' ').trim() === 'ば ばく 最初のメッセージ', `quote: ${await quote.innerText()}`);
      // The original bubble (not the quote): is it on the screen?
      const originalInView = () =>
        b.page.evaluate(() =>
          [...document.querySelectorAll('div')].some((el) => {
            if (el.innerText !== '最初のメッセージ' || el.children.length || el.closest('[data-testid="quote"]')) return false;
            const r = el.getBoundingClientRect();
            return r.height > 0 && r.bottom > 0 && r.top < innerHeight;
          }),
        );
      assert(!(await originalInView()), 'the original was already on screen (the scroll is not tested)');
      await quote.click();
      const marked = b.page.getByTestId('highlighted');
      await marked.waitFor({ timeout: 5000 });
      assert((await marked.innerText()).includes('最初のメッセージ'), `marked: ${await marked.innerText()}`);
      await b.page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="highlighted"]');
        const r = el?.getBoundingClientRect();
        return r && r.bottom > 0 && r.top < innerHeight;
      }, null, { timeout: 5000 });
      await marked.waitFor({ state: 'detached', timeout: 5000 }); // the mark goes away
      for (const u of [a, b]) await u.context.close();
    });

    await test('Reply on the wire: e tags as NIP-17 writes them; photos quote as 写真; an original not on the device', async () => {
      const b = await person(browser, 'べに');
      const x = generateSecretKey();
      const xHex = getPublicKey(x);
      await befriend(b, `https://app.tegami.chat/i#${nip19.npubEncode(xHex)}&n=${encodeURIComponent('えっくす')}`);
      const first = rumorTo(x, b.hex, 'えっくすの一言');
      await relaySend(x, wrapTo(x, b.hex, first));
      await waitText(b.page, 'えっくすの一言');

      // A text reply: kind 14 with ["e", id, relay].
      await b.page.getByText('えっくすの一言', { exact: true }).click({ button: 'right' });
      await button(b.page, 'リプライ').click();
      await b.page.getByPlaceholder('メッセージ').fill('べにの返信');
      await button(b.page, '送る').click();
      let inbox = await inboxOf(x, (all) => all.some((r) => r.content === 'べにの返信'));
      const r1 = inbox.find((r) => r.content === 'べにの返信');
      assert(r1 && r1.kind === 14, 'reply not received');
      const e1 = r1.tags.filter((t) => t[0] === 'e');
      assert(e1.length === 1 && e1[0][1] === first.id && e1[0][2] === `ws://localhost:${RELAY_PORT}` && e1[0].length === 3, `e tag: ${JSON.stringify(e1)}`);

      // A photo, then a photo sent as a reply to it: kind 15 with ["e", id, relay, "reply"].
      const png = Buffer.from(
        await b.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 300;
          c.height = 200;
          c.getContext('2d').fillRect(0, 0, 300, 200);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const sendPng = async () => {
        const chooser = b.page.waitForEvent('filechooser');
        await button(b.page, '写真').click();
        await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
      };
      await sendPng();
      await b.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });
      await b.page.locator('img[alt="写真"]').first().click({ button: 'right' });
      await button(b.page, 'リプライ').click();
      await b.page.getByRole('button', { name: 'キャンセル' }).waitFor();
      assert(/べに\s*写真/.test(await b.page.getByTestId('replying').innerText()), 'the composer does not say 写真');
      await sendPng();
      await b.page.getByRole('button', { name: 'キャンセル' }).waitFor({ state: 'detached', timeout: 15000 });
      inbox = await inboxOf(x, (all) => all.filter((r) => r.kind === 15).length === 2);
      const photos = inbox.filter((r) => r.kind === 15).sort((p, q) => p.created_at - q.created_at);
      assert(photos.length === 2, `photos received: ${photos.length}`);
      const photo = photos.find((r) => !r.tags.some((t) => t[0] === 'e'));
      const photoReply = photos.find((r) => r.tags.some((t) => t[0] === 'e'));
      const e2 = photoReply?.tags.filter((t) => t[0] === 'e');
      assert(photo && e2?.length === 1 && e2[0][1] === photo.id && e2[0][3] === 'reply', `photo e tag: ${JSON.stringify(e2)}`);

      // X replies to B's photo: B sees the quote with 写真.
      await relaySend(x, wrapTo(x, b.hex, rumorTo(x, b.hex, '写真ありがとう', [['e', photo.id, '', 'reply']])));
      await waitText(b.page, '写真ありがとう');
      const quotes = await b.page.getByTestId('quote').allInnerTexts();
      assert(quotes.filter((q) => /べに\s*写真/.test(q)).length === 2, `quotes: ${JSON.stringify(quotes)}`);

      // X replies to something B never had: a quiet line instead of the quote.
      await relaySend(x, wrapTo(x, b.hex, rumorTo(x, b.hex, '昔の話', [['e', 'f'.repeat(64), '']])));
      await waitText(b.page, '昔の話');
      await waitText(b.page, 'このメッセージはありません');
      await b.context.close();
    });

    await test('Reply in a group: the third person sees who wrote the original', async () => {
      const a = await person(browser, 'あきら');
      const b = await person(browser, 'ぶんた');
      const c = await person(browser, 'ちえ');
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, a);
      await befriend(c, a);
      await a.page.goto(ORIGIN + '/');
      await goList(a.page, '友だち');
      await a.page.getByText('グループを作る').click();
      await a.page.getByPlaceholder('グループの名前').fill('家族');
      await a.page.getByRole('checkbox', { name: 'ぶんた' }).click();
      await a.page.getByRole('checkbox', { name: 'ちえ' }).click();
      await button(a.page, '作る').click();
      await a.page.getByPlaceholder('メッセージ').fill('みんなへ\n二行目');
      await button(a.page, '送る').click();

      await b.page.goto(ORIGIN + '/');
      await b.page.getByText('家族').click();
      await waitText(b.page, 'みんなへ');
      await b.page.getByText(/みんなへ/).last().click({ button: 'right' });
      await button(b.page, 'リプライ').click();
      await b.page.getByPlaceholder('メッセージ').fill('了解です');
      await button(b.page, '送る').click();

      await c.page.goto(ORIGIN + '/');
      await c.page.getByText('家族').click();
      await waitText(c.page, '了解です');
      const quote = c.page.getByTestId('quote');
      assert((await quote.innerText()).replace(/\s+/g, ' ').trim() === 'あ あきら みんなへ', `quote: ${await quote.innerText()}`);
      await quote.click();
      await c.page.getByTestId('highlighted').waitFor({ timeout: 5000 });
      assert((await c.page.getByTestId('highlighted').innerText()).includes('二行目'), 'the original is not marked');
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Chat look: the time beside the bubble, a label for each day, runs with one tail, the date that floats only while scrolling, the button to the bottom, long words', async () => {
      const { clockText: clockOf, dayLabel: labelOf } = await import('../src/lib/chat-time.ts');
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      await befriend(a, b);
      const sendText = async (u, t) => {
        await u.page.getByPlaceholder('メッセージ').fill(t);
        await button(u.page, '送る').click();
      };
      await sendText(a, 'あ1');
      await sendText(a, 'あ2');
      await befriend(b, a);
      await waitText(b.page, 'あ2');
      const LONG = 'a'.repeat(150);
      for (const t of ['び1', 'び2', 'び3', LONG]) await sendText(b, t);
      await waitText(a.page, LONG);
      // A photo from each of us (a picture drawn in the page).
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 600;
          c.height = 400;
          const g = c.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 600, 400);
          g.fillStyle = '#ffffff';
          g.fillRect(100, 100, 200, 120);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      for (const u of [a, b]) {
        const chooser = u.page.waitForEvent('filechooser');
        await button(u.page, '写真').click();
        await (await chooser).setFiles({ name: 'p.png', mimeType: 'image/png', buffer: png });
        await u.page.waitForFunction(() => document.querySelectorAll('img[alt="写真"]').length >= 1, null, { timeout: 15000 });
      }
      await a.page.waitForFunction(() => document.querySelectorAll('img[alt="写真"]').length >= 2, null, { timeout: 15000 });
      await a.page.waitForTimeout(500);

      // Times: three days ago, yesterday, today (this computer's local time), and 28 older messages so the list can scroll.
      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      const dayAt = (ago, h, mi, sec = 0) => Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago, h, mi, sec).getTime() / 1000);
      const plan = { び1: dayAt(3, 23, 6, 10), び2: dayAt(3, 23, 7, 5), あ1: dayAt(1, 10, 0, 5), あ2: dayAt(1, 10, 0, 40), び3: Math.min(dayAt(0, 0, 41), nowSec - 90) };
      const fillerTimes = Array.from({ length: 28 }, (_, i) => dayAt(5 + (i >> 2), 9 + (i % 4), i));
      // Two messages are marked as written by an AI (the AI mark goes above the time).
      await retime(a.page, plan, fillerTimes, { び3: { ai: { model: 'Claude' } }, あ2: { ai: { model: 'Claude' } } });
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await a.page.getByPlaceholder('メッセージ').waitFor();
      await waitText(a.page, LONG);

      const box = (text) =>
        a.page.evaluate((t) => {
          const el = [...document.querySelectorAll('[data-testid="bubble"]')].filter((e) => e.innerText.trim() === t).pop();
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const content = el.parentElement.parentElement;
          const time = content.querySelector('[data-testid="time"]')?.getBoundingClientRect();
          return {
            bubble: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width },
            time: time ? { left: time.left, right: time.right, top: time.top, bottom: time.bottom, text: content.querySelector('[data-testid="time"]').innerText.trim() } : null,
            tails: el.querySelectorAll('[data-testid="tail"]').length,
            innerWidth,
          };
        }, text);

      // The time is outside the bubble, level with its bottom: right of someone else's, left of mine.
      const b1 = await box('び1');
      assert(b1.time.text === clockOf(plan['び1']), `the time of び1: ${b1.time.text} (want ${clockOf(plan['び1'])})`);
      assert(b1.time.left >= b1.bubble.right && b1.time.right <= b1.innerWidth, 'the time of a message from the other person is not right of the bubble');
      assert(Math.abs(b1.time.bottom - b1.bubble.bottom) <= 4, `the time is not level with the bubble's bottom: ${b1.time.bottom} vs ${b1.bubble.bottom}`);
      const m1 = await box('あ1');
      assert(m1.time.text === clockOf(plan['あ1']) && m1.time.right <= m1.bubble.left, 'my time is not left of my bubble');
      assert((await text(a.page)).includes('0:41') || nowSec - 90 < dayAt(0, 0, 41), 'a time before 10 is padded or missing (0:41)');

      // A run (same sender, same minute) has one tail, on its first message; another minute starts a new run.
      const m2 = await box('あ2');
      assert(m1.tails === 1 && m2.tails === 0, `tails of あ1 and あ2: ${m1.tails} ${m2.tails}`);
      const b2 = await box('び2');
      assert(b1.tails === 1 && b2.tails === 1, `tails of び1 and び2: ${b1.tails} ${b2.tails}`);
      // The space: 6 inside a run, 12 between runs.
      assert(m2.bubble.top - m1.bubble.bottom >= 5 && m2.bubble.top - m1.bubble.bottom <= 7, `inside a run: ${m2.bubble.top - m1.bubble.bottom}`);
      assert(b2.bubble.top - b1.bubble.bottom >= 11 && b2.bubble.top - b1.bubble.bottom <= 13, `between runs: ${b2.bubble.top - b1.bubble.bottom}`);
      // Bubbles take about 70% of the chat and at most 520; a long word stays inside, and its time with it.
      const long = await box(LONG);
      assert(long.bubble.width <= 520 && long.bubble.right <= long.innerWidth && long.time.right <= long.innerWidth, `a long word pushed things out: ${JSON.stringify(long)}`);

      // A photo has no frame and no tail: rounded corners, the time beside it at its bottom. The AI mark sits above the time, outside the bubble.
      await a.page.waitForFunction(() => document.querySelectorAll('img[alt="写真"]').length >= 2, null, { timeout: 15000 });
      const media = await a.page.evaluate(() =>
        [...document.querySelectorAll('img[alt="写真"]')].map((img) => {
          const r = img.getBoundingClientRect();
          let content = img;
          while (content && !content.querySelector('[data-testid="time"]')) content = content.parentElement;
          const t = content.querySelector('[data-testid="time"]').getBoundingClientRect();
          let round = 0;
          for (let e = img, n = 0; e && n < 4; e = e.parentElement, n++) round = Math.max(round, parseFloat(getComputedStyle(e).borderRadius) || 0);
          return { framed: !!img.closest('[data-testid="bubble"]'), round, outside: t.left >= r.right - 1 || t.right <= r.left + 1, bottom: Math.abs(t.bottom - r.bottom) };
        }),
      );
      assert(media.length >= 2 && media.every((m) => !m.framed && m.round >= 11 && m.outside && m.bottom <= 4), `photos: ${JSON.stringify(media)}`);
      const marks = await a.page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="ai-written"]')].map((m) => {
          const content = m.closest('[data-testid="time"]');
          const t = content.getBoundingClientRect();
          const r = m.getBoundingClientRect();
          return { inTime: !!content, aboveText: r.bottom <= t.bottom - 8, bubble: !!m.closest('[data-testid="bubble"]') };
        }),
      );
      assert(marks.length === 2 && marks.every((m) => m.inTime && m.aboveText && !m.bubble), `AI marks: ${JSON.stringify(marks)}`);

      // One round label for each day, in order; today and yesterday by name.
      const chips = async () => a.page.getByTestId('day-chip').allInnerTexts();
      // (The list draws only the rows near the bottom, so the labels in view are the newest days, in order.)
      const allTimes = [...Object.values(plan), ...fillerTimes, nowSec].sort((x, y) => y - x);
      const days = [...new Set(allTimes.map((t) => labelOf(t, nowSec)))];
      const got = (await chips()).map((x) => x.trim());
      assert(got.length >= 3 && got.join('|') === days.slice(0, got.length).join('|'), `the labels ${got} vs the newest days ${days.slice(0, got.length)}`);
      assert(got[0] === '今日' && got[1] === '昨日', `labels: ${got}`);

      // The date that floats: not shown when the chat opens or a new message comes; shown while scrolling, gone after it stops.
      const floatOpacity = () => a.page.evaluate(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity));
      const list = a.page.getByTestId('chat-list');
      await a.page.waitForTimeout(1200);
      assert((await floatOpacity()) === 0, 'the floating date shows when the chat opens');
      await sendText(b, 'さいごの一通');
      await waitText(a.page, 'さいごの一通');
      await a.page.waitForTimeout(700);
      assert((await floatOpacity()) === 0, 'the floating date shows for a new message');
      assert((await a.page.getByRole('button', { name: '最新のメッセージへ' }).count()) === 0, 'the button to the bottom shows at the bottom');
      await list.evaluate((el) => (el.scrollTop = 900));
      await a.page.waitForTimeout(500);
      // (If a label happens to be right at the top, move on a little: then the floating date must show.)
      if ((await floatOpacity()) < 0.9) await list.evaluate((el) => (el.scrollTop += 70));
      await a.page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity) > 0.9, null, { timeout: 3000 });
      const floating = (await a.page.getByTestId('floating-date').innerText()).trim();
      assert(/^(今日|昨日|(\d{4}\/)?\d{1,2}\/\d{1,2}\([日月火水木金土]\))$/.test(floating), `the floating date is not a day label: ${floating}`);
      const fr = await a.page.getByTestId('floating-date').evaluate((el) => {
        const r = el.getBoundingClientRect();
        const l = document.querySelector('[data-testid="chat-list"]').getBoundingClientRect();
        return { top: r.top - l.top, pointer: getComputedStyle(el).pointerEvents, mid: Math.abs((r.left + r.right) / 2 - (l.left + l.right) / 2) };
      });
      assert(fr.pointer === 'none' && fr.top >= 0 && fr.top <= 12 && fr.mid <= 2, `the floating date: ${JSON.stringify(fr)}`);
      await a.page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity) < 0.05, null, { timeout: 4000 });
      // The button to the bottom: far up, it shows; it takes the list to the newest message.
      const down = a.page.getByRole('button', { name: '最新のメッセージへ' });
      await down.waitFor({ timeout: 3000 });
      const dr = await down.boundingBox();
      assert(Math.round(dr.width) === 36 && Math.round(dr.height) === 36, `the button is ${dr.width} x ${dr.height}`);
      await down.click();
      await a.page.waitForFunction(() => document.querySelector('[data-testid="chat-list"]').scrollTop < 5, null, { timeout: 4000 });
      await down.waitFor({ state: 'detached', timeout: 3000 });

      // The same day's own label in full view at the top: the floating date stays away; a little further, it shows again.
      const opacityNow = () => a.page.evaluate(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity));
      await list.evaluate((el) => (el.scrollTop = 700));
      await a.page.waitForTimeout(500);
      const rel = await a.page.evaluate(() => {
        const l = document.querySelector('[data-testid="chat-list"]').getBoundingClientRect();
        const tops = [...document.querySelectorAll('[data-testid="day-chip"]')].map((c) => c.getBoundingClientRect().top - l.top).filter((t) => t > 24);
        return Math.min(...tops);
      });
      await list.evaluate((el, k) => (el.scrollTop -= k), rel - 9);
      await a.page.waitForTimeout(450);
      for (let i = 0; i < 3; i++) {
        assert((await opacityNow()) < 0.1, 'the floating date shows over its own label at the top');
        await a.page.waitForTimeout(100);
      }
      await list.evaluate((el) => (el.scrollTop += 90));
      await a.page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity) > 0.9, null, { timeout: 3000 });
      await list.evaluate((el) => (el.scrollTop = 0));
      if (CHAT_SHOTS) {
        // Photos for comparing with the model: phone size (dark, light, scrolling, stopped), then wide.
        const open = async () => {
          await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
          await a.page.getByPlaceholder('メッセージ').waitFor();
          await a.page.waitForTimeout(1300);
        };
        await a.page.setViewportSize({ width: 390, height: 844 });
        await open();
        await chatShot(a.page, 'one-to-one', { settle: 100 });
        await chatShot(a.page, 'one-to-one', { dark: false, settle: 100 });
        await chatShot(a.page, 'one-to-one', { settle: 100 });
        await a.page.getByTestId('chat-list').evaluate((el) => (el.scrollTop = 600));
        await a.page.waitForTimeout(200);
        await chatShot(a.page, 'one-to-one-scrolling', { settle: 0 });
        await a.page.waitForTimeout(1500);
        await chatShot(a.page, 'one-to-one-stopped', { settle: 0 });
        await a.page.setViewportSize({ width: 1280, height: 800 });
        await open();
        await chatShot(a.page, 'one-to-one', { w: 1280, h: 800, settle: 100 });
      }
      for (const u of [a, b]) await u.context.close();
    });

    await test('Chat look in a group: the name above the first bubble of a run only, the quote with the avatar and a rule, the day labels', async () => {
      const { clockText: clockOf } = await import('../src/lib/chat-time.ts');
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const c = await person(browser, 'テストC');
      for (const [x, y] of [[a, b], [a, c], [b, a], [c, a], [b, c], [c, b]]) await befriend(x, y);
      const sendText = async (u, t) => {
        await u.page.getByPlaceholder('メッセージ').fill(t);
        await button(u.page, '送る').click();
      };
      await a.page.goto(ORIGIN + '/group');
      await a.page.getByPlaceholder('グループの名前').fill('テストの三人');
      await a.page.getByRole('checkbox', { name: 'テストB' }).click();
      await a.page.getByRole('checkbox', { name: 'テストC' }).click();
      await button(a.page, '作る').click();
      await sendText(a, 'みんなへ');
      const openGroup = async (u) => {
        await u.page.goto(ORIGIN + '/');
        await waitText(u.page, 'テストの三人');
        await u.page.getByText('テストの三人', { exact: true }).first().click();
        await u.page.getByPlaceholder('メッセージ').waitFor();
      };
      await openGroup(b);
      await waitText(b.page, 'みんなへ');
      await sendText(b, 'こんにちは');
      await sendText(b, 'ひとつ');
      await openGroup(c);
      await waitText(c.page, 'ひとつ');
      await sendText(c, 'どうも');
      await waitText(a.page, 'どうも');
      // A replies to B's first message.
      await a.page.getByText('こんにちは', { exact: true }).last().click({ button: 'right' });
      await button(a.page, 'リプライ').click();
      await sendText(a, 'それです');
      await waitText(a.page, 'それです');
      await a.page.waitForTimeout(500);

      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      const dayAt = (ago, h, mi, sec = 0) => Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago, h, mi, sec).getTime() / 1000);
      // At the start of a minute, so the two messages 20 seconds apart share one minute.
      const base = Math.floor(Math.min(dayAt(0, 0, 5, 10), nowSec - 400) / 60) * 60 + 10;
      const plan = {
        'テストAがグループを作りました。': dayAt(1, 23, 57),
        みんなへ: dayAt(1, 23, 58, 30),
        こんにちは: base,
        ひとつ: base + 20,
        どうも: base + 150,
      };
      await retime(a.page, plan);
      await openGroup(a);
      await waitText(a.page, 'それです');
      await a.page.waitForTimeout(1000);

      const info = await a.page.evaluate(() => {
        const bubbles = [...document.querySelectorAll('[data-testid="bubble"]')];
        const names = [...document.querySelectorAll('div,span')].filter((e) => !e.children.length && ['テストB', 'テストC'].includes(e.innerText.trim()) && !e.closest('[data-testid="bubble"]') && !e.closest('[role="tablist"]'));
        const named = (name) => names.filter((e) => e.innerText.trim() === name && e.getBoundingClientRect().left > 30 && e.closest('[data-testid="chat-list"]'));
        const bubbleOf = (t) => bubbles.filter((b) => b.innerText.includes(t)).pop();
        const above = (name, t) => {
          const n = named(name).map((e) => e.getBoundingClientRect());
          const r = bubbleOf(t)?.getBoundingClientRect();
          return !!r && n.some((x) => x.bottom <= r.top + 1 && r.top - x.bottom < 12 && Math.abs(x.left - r.left) < 12);
        };
        return {
          bNames: named('テストB').length,
          cNames: named('テストC').length,
          nameAboveFirstB: above('テストB', 'こんにちは'),
          nameAboveC: above('テストC', 'どうも'),
          avatarsInList: [...document.querySelectorAll('[data-testid="chat-list"] img, [data-testid="chat-list"] [aria-label]')].length,
          quote: document.querySelector('[data-testid="quote"]')?.innerText.replace(/\s+/g, ' ').trim(),
          quoteRule: !!document.querySelector('[data-testid="quote"] > div:last-child') && document.querySelector('[data-testid="quote"] > div:last-child').getBoundingClientRect().height <= 1.5,
          inBubble: bubbles.some((b) => ['テストB', 'テストC'].some((n) => b.innerText.trim().split('\n')[0] === n && b.innerText.trim() !== n && !b.querySelector('[data-testid="quote"]'))),
        };
      });
      // B wrote two messages in one minute: one name above the first only; C one name.
      assert(info.nameAboveFirstB && info.nameAboveC, `the names are not above the bubbles: ${JSON.stringify(info)}`);
      assert(info.bNames === 1 && info.cNames === 1, `names shown: B ${info.bNames}, C ${info.cNames}`);
      assert(!info.inBubble, 'a name is inside a bubble');
      assert(info.quote === 'テ テストB こんにちは', `the quote: ${info.quote}`);
      assert(info.quoteRule, 'the quote has no thin rule under it');
      // The time of a message in the group, and the day labels (yesterday, today).
      const chips = (await a.page.getByTestId('day-chip').allInnerTexts()).map((x) => x.trim());
      assert(chips.includes('今日') && chips.includes('昨日'), `the day labels: ${chips}`);
      assert((await text(a.page)).includes(clockOf(plan['こんにちは'])), 'the time of こんにちは is missing');
      // Tapping the quote still jumps to the original and marks it.
      await a.page.getByTestId('quote').click();
      await a.page.getByTestId('highlighted').waitFor({ timeout: 5000 });
      await a.page.getByTestId('highlighted').waitFor({ state: 'detached', timeout: 5000 });
      if (CHAT_SHOTS) {
        await a.page.setViewportSize({ width: 390, height: 844 });
        await openGroup(a);
        await a.page.waitForTimeout(800);
        await chatShot(a.page, 'group', { settle: 100 });
        await chatShot(a.page, 'group', { dark: false, settle: 100 });
        await a.page.setViewportSize({ width: 1280, height: 800 });
        await openGroup(a);
        await a.page.waitForTimeout(800);
        await chatShot(a.page, 'group', { w: 1280, h: 800, settle: 100 });
      }
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Chat look in the chat with the AI on the phone: the same bubbles, the time beside them, a label for each day', async () => {
      const u = await person(browser, 'テストA');
      const p = u.page;
      await p.goto(ORIGIN + '/ai/phone');
      await waitText(p, 'AnthropicのAPIキーを作る');
      await p.getByLabel('APIキー', { exact: true }).fill('sk-ant-test-0000000000000000wxyz');
      await button(p, 'APIキーを保存').click();
      await waitText(p, '最後の4文字：wxyz');
      const now = new Date();
      const dayAt = (ago, h, mi, sec = 0) => Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago, h, mi, sec).getTime() / 1000);
      // 40 older lines on yesterday (one day, so one label), so the list can scroll.
      const older = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `ふつう${i}`, at: dayAt(1, 6, i) }));
      const lines = [
        ...older,
        { role: 'user', text: 'おはよう', at: dayAt(1, 8, 30, 5) },
        { role: 'assistant', text: 'おはようございます。', at: dayAt(1, 8, 30, 20) },
        { role: 'assistant', text: '今日の予定を聞かせてください。', at: dayAt(1, 8, 30, 40) },
        { role: 'user', text: '午後に打ち合わせです', at: dayAt(1, 8, 31, 10) },
        { role: 'assistant', text: 'わかりました。', at: Math.min(dayAt(0, 0, 20), Math.floor(now.getTime() / 1000) - 60) },
      ];
      await p.evaluate(async (lines) => {
        __tegamiStore.setItem('tegami.ai.phoneChat', JSON.stringify(lines));
        await __tegamiStore.flush();
      }, lines);
      await p.goto(ORIGIN + '/ai/phone-chat');
      await waitText(p, 'わかりました。');
      await p.waitForTimeout(600);
      const got = await p.evaluate(() => {
        const bubbles = [...document.querySelectorAll('[data-testid="bubble"]')];
        const one = (t) => {
          const el = bubbles.find((b) => b.innerText.trim() === t);
          const r = el.getBoundingClientRect();
          const content = el.parentElement.parentElement;
          const tm = content.querySelector('[data-testid="time"]');
          const q = tm.getBoundingClientRect();
          return { tails: el.querySelectorAll('[data-testid="tail"]').length, time: tm.innerText.trim(), timeOutside: q.left >= r.right - 1 || q.right <= r.left + 1, bottom: Math.abs(q.bottom - r.bottom) };
        };
        return {
          chips: [...document.querySelectorAll('[data-testid="day-chip"]')].map((e) => e.innerText.trim()),
          first: one('おはよう'),
          reply1: one('おはようございます。'),
          reply2: one('今日の予定を聞かせてください。'),
          last: one('わかりました。'),
        };
      });
      assert(got.chips.join('|') === '昨日|今日', `the day labels: ${got.chips}`);
      assert(got.first.time === '8:30' && got.first.timeOutside && got.first.bottom <= 4, `my first line: ${JSON.stringify(got.first)}`);
      // The AI's two lines in one minute are one run: a tail on the first only.
      assert(got.reply1.tails === 1 && got.reply2.tails === 0 && got.last.tails === 1, `tails: ${got.reply1.tails} ${got.reply2.tails} ${got.last.tails}`);
      // The date that floats and the button to the newest line: none at the bottom or when the chat opens.
      const floatOpacity = () => p.evaluate(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity));
      const scroller = p.getByTestId('phone-chat-list');
      await p.waitForTimeout(900);
      assert((await floatOpacity()) === 0, 'the floating date shows when the chat opens');
      assert((await p.getByRole('button', { name: '最新のメッセージへ' }).count()) === 0, 'the button shows at the bottom');
      await scroller.evaluate((el) => (el.scrollTop = 300));
      await p.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity) > 0.9, null, { timeout: 3000 });
      assert((await p.getByTestId('floating-date').innerText()).trim() === '昨日', 'the floating date is not 昨日');
      await p.getByRole('button', { name: '最新のメッセージへ' }).waitFor({ timeout: 3000 });
      await p.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="floating-date"]')).opacity) < 0.05, null, { timeout: 4000 });
      // At the very top the first row's own label is in view: no second one floats over it.
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await p.waitForTimeout(450);
      for (let i = 0; i < 3; i++) {
        assert((await floatOpacity()) < 0.1, 'the floating date shows over its own label');
        await p.waitForTimeout(100);
      }
      await p.getByRole('button', { name: '最新のメッセージへ' }).click();
      await p.getByRole('button', { name: '最新のメッセージへ' }).waitFor({ state: 'detached', timeout: 4000 });
      await p.waitForFunction(() => { const el = document.querySelector('[data-testid="phone-chat-list"]'); return el.scrollHeight - el.clientHeight - el.scrollTop < 5; }, null, { timeout: 4000 });
      if (CHAT_SHOTS) {
        await p.setViewportSize({ width: 390, height: 844 });
        await p.goto(ORIGIN + '/ai/phone-chat');
        await waitText(p, 'わかりました。');
        await chatShot(p, 'phone-chat', { settle: 600 });
        await chatShot(p, 'phone-chat', { dark: false, settle: 100 });
      }
      await u.context.close();
    });

    await test('Search: across chats, ignoring width, case and kana; chat names; opening a result marks it; nothing found', async () => {
      const a = await person(browser, 'あや');
      const x = generateSecretKey();
      const y = generateSecretKey();
      await befriend(a, `https://app.tegami.chat/i#${nip19.npubEncode(getPublicKey(x))}&n=${encodeURIComponent('えっくす')}`);
      await befriend(a, `https://app.tegami.chat/i#${nip19.npubEncode(getPublicKey(y))}&n=${encodeURIComponent('わいわい')}`);
      const now = Math.floor(Date.now() / 1000);
      await relaySend(x, wrapTo(x, a.hex, rumorTo(x, a.hex, 'ＴｅｇａｍｉでＡＢＣを話そう', [], now - 200)));
      await relaySend(y, wrapTo(y, a.hex, rumorTo(y, a.hex, 'テガミの話をしよう', [], now - 100)));
      for (let i = 1; i <= 15; i++) await relaySend(y, wrapTo(y, a.hex, rumorTo(y, a.hex, `ほかの話${i}`, [], now - 100 + i)));
      await a.page.goto(ORIGIN + '/');
      await waitText(a.page, 'ほかの話15');
      const box = a.page.getByPlaceholder('検索');
      const results = async () => (await text(a.page)).replace(/\s+/g, ' ');

      await box.fill('abc');
      await waitText(a.page, 'メッセージ');
      let t = await results();
      assert(t.includes('えっくす') && t.includes('ＡＢＣ') && !t.includes('テガミの話'), `abc: ${t.slice(0, 200)}`);
      await box.fill('TEGAMI');
      await waitText(a.page, 'ＡＢＣ');
      t = await results();
      assert(!t.includes('テガミの話'), 'TEGAMI matched katakana');
      await box.fill('てがみ'); // hiragana finds katakana
      await waitText(a.page, 'テガミの話をしよう');
      assert(!(await results()).includes('ＡＢＣ'), 'てがみ matched the latin text');
      await box.fill('ﾃｶﾞﾐ'); // half-width katakana too
      await waitText(a.page, 'テガミの話をしよう');
      await box.fill('ワイワイ'); // a chat's name
      await waitText(a.page, 'トーク');
      assert((await results()).includes('わいわい'), 'chat name not found');
      await box.fill('ぜったいにない言葉');
      await waitText(a.page, '検索結果はありません');

      // Open a result: the chat opens at that message, marked.
      await box.fill('てがみ');
      await a.page.getByText('テガミの話をしよう').click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      const marked = a.page.getByTestId('highlighted');
      await marked.waitFor({ timeout: 5000 });
      assert((await marked.innerText()).includes('テガミの話をしよう'), `marked: ${await marked.innerText()}`);
      await a.page.waitForFunction(() => {
        const r = document.querySelector('[data-testid="highlighted"]')?.getBoundingClientRect();
        return r && r.bottom > 0 && r.top < innerHeight;
      }, null, { timeout: 5000 });
      // Back: the search is still there.
      await a.page.goBack();
      await waitText(a.page, 'テガミの話をしよう');
      assert((await box.inputValue()) === 'てがみ', 'the search was lost');
      await a.context.close();
    });

    await test('Accounts: two on one browser keep their friends and messages apart; switching from the list and the title', async () => {
      const u = await person(browser, 'あい');
      const x = generateSecretKey();
      await befriend(u, `https://app.tegami.chat/i#${nip19.npubEncode(getPublicKey(x))}&n=${encodeURIComponent('えっくす')}`);
      await relaySend(x, wrapTo(x, u.hex, rumorTo(x, u.hex, 'あいさんへの手紙')));
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, 'あいさんへの手紙');
      assert((await button(u.page, 'アカウントを切り替える').count()) === 0, 'the account button shows with only one account');

      // Add a second account from settings; going back is offered while adding.
      await openSettings(u.page, 'アカウント');
      await waitText(u.page, '使用中');
      await button(u.page, 'アカウントを追加').last().click();
      if (NARROW) await button(u.page, 'キャンセル').waitFor();
      else assert((await button(u.page, 'キャンセル').count()) === 0, 'キャンセル shows beside the rail');
      await button(u.page, 'アカウントを作成').click();
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      let t = await text(u.page);
      assert(!t.includes('えっくす') && !t.includes('あいさんへの手紙'), `the first account's chats show in the second: ${t.slice(0, 200)}`);
      await u.page.goto(ORIGIN + '/add');
      await waitText(u.page, 'マイQRコード');
      await u.page.getByPlaceholder('自分の名前').fill('びい');
      const bHex = nip19.decode((await text(u.page)).match(/npub1[0-9a-z]+/)[0]).data;
      assert(bHex !== u.hex, 'the second account has the same key');
      await relaySend(x, wrapTo(x, bHex, rumorTo(x, bHex, 'びいさんへの手紙')));
      await u.page.goto(ORIGIN + '/');
      await waitAccount(u.page, 'びい');
      await waitText(u.page, '知らない人から'); // x is not B's friend
      assert(!(await text(u.page)).includes('あいさんへの手紙'), 'a message for A shows in B');

      // Switch with the title; A's chats come back, B's message does not show there.
      await openAccountList(u.page);
      await u.page.getByRole('button', { name: 'あい', exact: true }).first().click();
      await waitOpen(u.page);
      await waitAccount(u.page, 'あい');
      await waitText(u.page, 'あいさんへの手紙');
      t = await text(u.page);
      assert(!t.includes('知らない人から') && !t.includes('びいさんへの手紙'), "B's message shows in A");
      assert(!((await u.page.evaluate(() => __tegamiStore.getItem('tegami.messages'))) ?? '').includes('びいさんへの手紙'), "B's message in A's storage");
      // The open account is remembered across a reload.
      await u.page.reload();
      await waitOpen(u.page);
      await waitAccount(u.page, 'あい');
      // B still has its message after switching back from settings.
      await openSettings(u.page, 'アカウント');
      await u.page.getByRole('button', { name: 'びい', exact: true }).last().click();
      await waitOpen(u.page);
      await u.page.getByText('知らない人から').click();
      await waitText(u.page, 'びいさんへの手紙');
      // Only B is open now: A's records cannot be read (they are another account's), and no message is kept as plain text.
      assert((await u.page.evaluate(() => __tegamiStore.getItem('tegami.messages'))) === null, "A's messages are readable while B is open");
      assert(!(await leaks(u.page, 'びいさんへの手紙')).length, 'a message is kept as plain text');
      await u.context.close();
    });

    await test('Accounts: an account from the earlier version becomes the first one; giving up adding goes back to it', async () => {
      const u = await person(browser, 'まえ');
      const x = generateSecretKey();
      await relaySend(x, wrapTo(x, u.hex, rumorTo(x, u.hex, '前の版からの手紙')));
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, '知らない人から');
      // The earlier version had no account list.
      await u.page.evaluate(() => localStorage.removeItem('tegami.accounts'));
      const before = await storage(u.page);
      const messagesBefore = await u.page.evaluate(() => __tegamiStore.getItem('tegami.messages'));
      assert(messagesBefore && messagesBefore.includes('前の版からの手紙'), 'setup: the message is not kept');
      await u.page.reload();
      await waitOpen(u.page);
      await waitText(u.page, '知らない人から');
      const after = await storage(u.page);
      for (const k of ['tegami.device', 'tegami.myName', 'tegami.setupAt'])
        assert(after[k] === before[k], `${k} changed when the account list was made`);
      assert((await u.page.evaluate(() => __tegamiStore.getItem('tegami.messages'))) === messagesBefore, 'the messages changed when the account list was made');

      await openSettings(u.page, 'アカウント');
      await button(u.page, 'アカウントを追加').last().click();
      await giveUpAdding(u.page);
      await waitOpen(u.page);
      await waitText(u.page, '知らない人から');
      const left = await storage(u.page);
      assert(!Object.keys(left).some((k) => k.startsWith('tegami@')), `storage left behind: ${Object.keys(left)}`);
      assert(JSON.parse(left['tegami.accounts']).list.length === 1, `account list: ${left['tegami.accounts']}`);
      // Closing the app while adding: the empty account is gone next time, and the first one opens.
      await u.page.goto(ORIGIN + '/settings/account');
      await button(u.page, 'アカウントを追加').last().click();
      await button(u.page, 'アカウントを作成').waitFor();
      await u.page.evaluate(() => {
        const i = JSON.parse(localStorage.getItem('tegami.accounts'));
        i.current = 'main';
        localStorage.setItem('tegami.accounts', JSON.stringify(i));
      });
      await u.page.reload();
      await waitOpen(u.page);
      assert(JSON.parse((await storage(u.page))['tegami.accounts']).list.length === 1, 'the empty account stayed in the list');
      await u.context.close();
    });

    await test('Accounts: notifications are per account; turning one off keeps the other on the same browser', async () => {
      const u = await newUser(browser, { prf: false });
      await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
      await u.page.addInitScript(() => {
        window.__unsubscribed = 0;
        const sub = {
          endpoint: 'https://fcm.googleapis.com/fcm/send/shared-device',
          toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/shared-device', keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }),
          unsubscribe: async () => {
            window.__unsubscribed++;
            return true;
          },
        };
        PushManager.prototype.subscribe = async () => sub;
        PushManager.prototype.getSubscription = async () => sub;
      });
      await u.page.reload();
      const begin = async () => {
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
      };
      await begin();
      const sw = () => u.page.getByRole('switch', { name: '通知', exact: true });
      const devices = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_push`)).json()).filter((d) => d.endpoint.endsWith('/shared-device'));
      const until = async (n) => {
        // The first registration waits for the service worker and the relay: slow on a busy computer.
        const end = Date.now() + 15000;
        for (;;) {
          const list = await devices();
          if (list.length === n) return list;
          if (Date.now() > end) throw new Error(`expected ${n} registrations, got ${list.length}`);
          await u.page.waitForTimeout(100);
        }
      };
      await openItem(u.page, '通知');
      await sw().click();
      const [first] = await until(1);
      await openAccountPage(u.page);
      await button(u.page, 'アカウントを追加').last().click();
      await begin();
      await openItem(u.page, '通知');
      assert(!(await sw().isChecked()), 'the second account shows notifications on before turning them on');
      await sw().click();
      const both = await until(2);
      assert(new Set(both.map((d) => d.pubkey)).size === 2 && both.some((d) => d.pubkey === first.pubkey), 'not one registration per account');
      await sw().click();
      const [kept] = await until(1);
      assert(kept.pubkey === first.pubkey, 'the wrong account was removed');
      assert((await u.page.evaluate(() => window.__unsubscribed)) === 0, 'the shared subscription was stopped while the first account uses it');
      // The first account (no name: shown by its short id) still has notifications on.
      await openAccountPage(u.page);
      // Opening an account with notifications on registers it again. Turning them off before that has ended
      // would let the late registration bring the device back.
      const again = u.page.waitForResponse((r) => r.url() === `http://localhost:${RELAY_PORT}/push` && r.request().method() === 'POST');
      await (NARROW ? u.page : u.page.getByRole('region', { name: '設定' })).getByRole('button', { name: /^npub1[^（]*$/ }).click();
      await again;
      await waitOpen(u.page);
      await openItem(u.page, '通知');
      assert(await sw().isChecked(), 'the first account lost its notifications');
      await sw().click();
      await until(0);
      // The relay forgets it first; the subscription stops right after.
      await u.page.waitForFunction(() => window.__unsubscribed === 1, null, { timeout: 5000 }).catch(() => {
        throw new Error('the subscription was not stopped when no account uses it');
      });
      await u.context.close();
    });

    // Opening the app with notifications on registers the device again. Turning them off meanwhile must
    // leave nothing on the relay, at whichever step that registration is.
    for (const [what, path, method] of [
      ['before it tells the relay', '/push/key', 'GET'],
      ['while it tells the relay', '/push', 'POST'],
    ]) {
      await test(`Notifications turned off while opening registers again, ${what}: the relay forgets the device`, async () => {
        const u = await newUser(browser, { prf: false });
        await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
        const endpoint = `https://fcm.googleapis.com/fcm/send/late-${method}-${NARROW ? 'narrow' : 'wide'}`;
        await u.page.addInitScript((endpoint) => {
          const sub = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }), unsubscribe: async () => true };
          PushManager.prototype.subscribe = async () => sub;
          PushManager.prototype.getSubscription = async () => sub;
        }, endpoint);
        await u.page.reload();
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
        const count = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_push`)).json()).filter((d) => d.endpoint === endpoint).length;
        const until = async (n) => {
          const end = Date.now() + 15000;
          while ((await count()) !== n) {
            if (Date.now() > end) throw new Error(`expected ${n} registrations, got ${await count()}`);
            await u.page.waitForTimeout(100);
          }
        };
        const sw = () => u.page.getByRole('switch', { name: '通知', exact: true });
        await openItem(u.page, '通知');
        await sw().click();
        await until(1);

        const url = `http://localhost:${RELAY_PORT}${path}`;
        let release;
        const released = new Promise((r) => (release = r));
        let held;
        const holding = new Promise((r) => (held = r));
        await u.context.route(url, async (route) => {
          if (route.request().method() !== method) return route.continue();
          held();
          await released;
          await route.continue();
        });
        await u.page.reload();
        await waitOpen(u.page);
        await holding;
        await openItem(u.page, '通知');
        const answered = (m) => u.page.waitForResponse((r) => r.url() === `http://localhost:${RELAY_PORT}/push` && r.request().method() === m, { timeout: 3000 }).catch(() => null);
        const removed = answered('DELETE');
        await sw().click();
        // The removal goes out at once, unless it waits for the registration that is being sent.
        await removed;
        const registered = answered('POST');
        release();
        // Nothing to see when the late registration is given up: wait a while for it.
        await registered;
        await until(0);
        await u.page.waitForFunction(() => !document.querySelector('[role="switch"]')?.disabled);
        assert(!(await sw().isChecked()), 'the switch is on');
        assert((await count()) === 0, 'the relay still has the device');
        await u.page.reload();
        await waitOpen(u.page);
        await openItem(u.page, '通知');
        assert(!(await sw().isChecked()), 'notifications look on after opening again');
        await u.context.close();
      });
    }

    // The relay takes a registration and never answers: turning off and logging out still end.
    for (const what of ['turning them on', 'turning them off', 'logging out']) {
      await test(`Notifications: a registration that gets no answer does not hold up ${what}`, async () => {
        const u = await newUser(browser, { prf: false });
        await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
        const endpoint = `https://fcm.googleapis.com/fcm/send/silent-${what.replace(/ /g, '-')}-${NARROW ? 'narrow' : 'wide'}`;
        await u.page.addInitScript((endpoint) => {
          const sub = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }), unsubscribe: async () => true };
          PushManager.prototype.subscribe = async () => sub;
          PushManager.prototype.getSubscription = async () => sub;
        }, endpoint);
        await u.page.reload();
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        await waitOpen(u.page);
        const count = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_push`)).json()).filter((d) => d.endpoint === endpoint).length;
        const until = async (n) => {
          const end = Date.now() + 25000;
          while ((await count()) !== n) {
            if (Date.now() > end) throw new Error(`expected ${n} registrations, got ${await count()}`);
            await u.page.waitForTimeout(100);
          }
        };
        const sw = () => u.page.getByRole('switch', { name: '通知', exact: true });
        const idle = () => u.page.waitForFunction(() => !document.querySelector('[role="switch"]')?.disabled, null, { timeout: 30000 });
        const loseAnswers = () =>
          u.context.route(`http://localhost:${RELAY_PORT}/push`, async (route) => {
            if (route.request().method() !== 'POST') return route.continue();
            await route.fetch();
          });
        if (what === 'turning them on') {
          await loseAnswers();
          await openItem(u.page, '通知');
          await sw().click();
          await until(1);
          await idle();
          assert(!(await sw().isChecked()), 'the switch is on');
          await until(0);
        } else {
          await openItem(u.page, '通知');
          await sw().click();
          await until(1);
          await idle();
          await loseAnswers();
          const sent = u.page.waitForRequest((r) => r.url() === `http://localhost:${RELAY_PORT}/push` && r.method() === 'POST');
          await u.page.reload();
          await waitOpen(u.page);
          await sent;
          if (what === 'turning them off') {
            await openItem(u.page, '通知');
            await sw().click();
            await idle();
            assert(!(await sw().isChecked()), 'the switch is on');
          } else {
            await startLogout(u.page);
            await u.page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
            await button(u.page, 'アカウントを作成').waitFor({ timeout: 30000 });
          }
          await until(0);
        }
        await u.context.close();
      });
    }

    await test('Notifications turned off without a connection: the browser subscription is stopped, so nothing more arrives', async () => {
      const u = await newUser(browser, { prf: false });
      await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
      await u.page.addInitScript(() => {
        window.__unsubscribed = 0;
        const sub = {
          endpoint: 'https://fcm.googleapis.com/fcm/send/offline-device',
          toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/offline-device', keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }),
          unsubscribe: async () => {
            window.__unsubscribed++;
            return true;
          },
        };
        PushManager.prototype.subscribe = async () => sub;
        PushManager.prototype.getSubscription = async () => sub;
      });
      await u.page.reload();
      await button(u.page, 'アカウントを作成').click();
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      const registered = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_push`)).json()).some((d) => d.endpoint.endsWith('/offline-device'));
      await openItem(u.page, '通知');
      const sw = u.page.getByRole('switch', { name: '通知', exact: true });
      await sw.click();
      for (let i = 0; i < 30 && !(await registered()); i++) await u.page.waitForTimeout(100);
      assert(await registered(), 'not registered');
      await u.context.route(`http://localhost:${RELAY_PORT}/push`, (route) => route.abort());
      await sw.click();
      await u.page.waitForFunction(() => window.__unsubscribed === 1, null, { timeout: 5000 }).catch(() => {
        throw new Error('the subscription was kept: notifications would still arrive');
      });
      assert(!(await sw.isChecked()), 'the switch is still on');
      await u.context.close();
    });

    await test('Accounts: a notification says which account it is for, marks it in the list, and opens it', async () => {
      const u = await newUser(browser, { prf: false, askName: true });
      await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
      // A push straight to the service worker, as the relay would send it (DevTools).
      const sw = await u.context.newCDPSession(u.page);
      const regs = new Map();
      sw.on('ServiceWorker.workerRegistrationUpdated', (e) => {
        for (const r of e.registrations) if (!r.isDeleted) regs.set(r.scopeURL, r.registrationId);
      });
      await sw.send('ServiceWorker.enable');
      const push = async (data) => {
        for (let i = 0; i < 50 && !regs.size; i++) await u.page.waitForTimeout(100);
        assert(regs.size, 'no service worker registration');
        await sw.send('ServiceWorker.deliverPushMessage', { origin: ORIGIN, registrationId: [...regs.values()][0], data: JSON.stringify(data) });
      };
      const notices = () => u.page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag })));
      const clearNotices = () => u.page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).forEach((n) => n.close()));
      const waitNotice = async (pred, what) => {
        for (let i = 0; i < 50; i++) {
          const list = await notices();
          if (list.some(pred)) return list;
          await u.page.waitForTimeout(100);
        }
        throw new Error(`no notification ${what}: ${JSON.stringify(await notices())}`);
      };
      const begin = async (name) => {
        await button(u.page, 'アカウントを作成').click();
        await button(u.page, 'パスキーを使わずに始める').click();
        // Both accounts are asked for a name on the first screen (askName above). Answer it here: left
        // to waitOpen it can come a moment late, over /settings/profile, giving two 名前 fields.
        await giveName(u.page, name);
        await waitOpen(u.page);
        await u.page.goto(ORIGIN + '/settings/profile');
        await u.page.getByPlaceholder('名前', { exact: true }).fill(name);
        await u.page.waitForTimeout(300);
        // Up to the settings list, then the page with the list of accounts (on a desktop the app settings').
        if (NARROW) {
          await button(u.page, '戻る').click();
          await u.page.getByRole('button', { name: 'アカウント', exact: true }).last().click();
        } else await openAccountPage(u.page);
        await waitText(u.page, '使用中');
      };
      await begin('えー');
      const key = (name) => u.page.evaluate((n) => JSON.parse(localStorage.getItem('tegami.accounts')).list.find((a) => a.name === n)?.pubkey, name);
      const aKey = await key('えー');
      // One account: the notification is titled Tegami, as before.
      await push({ t: 'message', p: aKey });
      await waitNotice((n) => n.title === 'Tegami' && n.body === '新しいメッセージがあります', 'titled Tegami');
      await clearNotices();

      await button(u.page, 'アカウントを追加').last().click();
      await begin('びー');
      const bKey = await key('びー');
      // Two accounts: the title is the account's name; a call and a message for different accounts both stay.
      await push({ t: 'message', p: aKey });
      await waitNotice((n) => n.title === 'えー' && n.body === '新しいメッセージがあります', 'titled えー');
      await push({ t: 'call', p: bKey });
      const both = await waitNotice((n) => n.title === 'びー' && n.body === '着信があります', 'titled びー');
      assert(both.length === 2, `one notification replaced the other: ${JSON.stringify(both)}`);
      // The list in settings counts what arrived for the other account (a call does not count;
      // the open account never shows one). A push may tell of several messages (n).
      await u.page.getByRole('button', { name: 'えー（未読 1件）', exact: true }).waitFor({ timeout: 5000 });
      await push({ t: 'message', p: aKey, n: 3 });
      await u.page.getByRole('button', { name: 'えー（未読 4件）', exact: true }).waitFor({ timeout: 5000 });
      await push({ t: 'message', p: bKey });
      await u.page.waitForTimeout(500);
      assert(await u.page.getByRole('button', { name: 'びー（使用中）', exact: true }).isVisible(), 'the open account shows a count');
      // The chat list shows the other accounts' total on the account button.
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await (NARROW ? button(u.page, 'アカウントを切り替える') : button(u.page, 'えー')).getByLabel('未読 4件').waitFor({ timeout: 5000 });
      await openSettings(u.page);
      // Tapping the notification: the service worker leaves the request in IndexedDB and sends a
      // message. An app that was asleep (iPhone) misses the message and reads the request when it
      // is on screen again; here the request is left and only the screen coming back is signalled.
      const leaveOpenRequest = (p, at) =>
        u.page.evaluate(
          ([p, at]) =>
            new Promise((ok) => {
              const req = indexedDB.open('tegami-sw', 1);
              req.onupgradeneeded = () => req.result.createObjectStore('kv');
              req.onsuccess = () => {
                const tx = req.result.transaction('kv', 'readwrite');
                tx.objectStore('kv').put({ p, at }, 'open');
                tx.oncomplete = ok;
              };
            }),
          [p, at],
        );
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await leaveOpenRequest(aKey, Date.now() - 5 * 60_000); // an old tap: ignored
      await u.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await u.page.waitForTimeout(800);
      await waitAccount(u.page, 'びー');
      // The screen comes back first and the request is written a moment later (both are woken
      // by the same tap): the app looks again for a few seconds.
      await u.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await u.page.waitForTimeout(700);
      await leaveOpenRequest(aKey, Date.now());
      await waitOpen(u.page);
      await waitAccount(u.page, 'えー');
      // The request is used once: coming back to the screen again stays on A after switching to B.
      await openAccountList(u.page);
      await u.page.getByRole('button', { name: /^びー/ }).first().click();
      await waitOpen(u.page);
      await u.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await u.page.waitForTimeout(800);
      await waitAccount(u.page, 'びー');
      // The message path (app awake): the request plus a message opens the account at once.
      await leaveOpenRequest(aKey, Date.now());
      await u.page.evaluate((p) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { tegami: 'open', p } })), aKey);
      await waitOpen(u.page);
      await waitAccount(u.page, 'えー');
      // Seen: back on B, A is no longer marked.
      await openSettings(u.page, 'アカウント');
      await u.page.getByRole('button', { name: 'びー', exact: true }).last().click();
      await waitOpen(u.page);
      await openSettings(u.page, 'アカウント');
      await u.page.getByRole('button', { name: 'えー', exact: true }).last().waitFor();
      // Tapping it while the app is closed opens /?a=<key>: that account, and the address goes back to /.
      await push({ t: 'message', p: aKey });
      await u.page.getByRole('button', { name: 'えー（未読 1件）', exact: true }).waitFor({ timeout: 5000 });
      await u.page.goto(`${ORIGIN}/?a=${aKey}`);
      await waitOpen(u.page);
      await waitAccount(u.page, 'えー');
      // The app clears the address a few times over about 2 seconds (openFromAddress): wait for it.
      for (let i = 0; i < 40 && u.page.url().includes('a='); i++) await u.page.waitForTimeout(100);
      assert(!u.page.url().includes('a='), `the key stayed in the address: ${u.page.url()}`);
      // A key that is not on this device changes nothing.
      await u.page.goto(`${ORIGIN}/?a=${'0'.repeat(64)}`);
      await waitOpen(u.page);
      await waitAccount(u.page, 'えー');
      // The test notifications show on the real desktop (Windows): close them.
      await clearNotices();
      await u.context.close();
    });
    await test('Registration: an invite link registers as invited and carries my code; without one, only friends get my messages', async () => {
      const members = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_members`)).json());
      const via = async (hex) => (await members()).find((m) => m.pubkey === hex)?.via;
      // A: registered as invited. Its invite link carries its code.
      const a = await person(browser, 'えー');
      await a.page.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
      a.link = (await text(a.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
      assert(/&c=[a-z2-9]{6,}/.test(a.link), `no code in the invite link: ${a.link}`);
      assert((await via(a.hex)) === 'invite', 'A is not registered as invited');
      // B starts without an invite: an open key, and no code to hand out.
      await devOpen(true);
      try {
        const b = await person(browser, 'びー');
        await b.page.waitForTimeout(1500);
        assert((await via(b.hex)) === 'open', `B is ${await via(b.hex)}, not open`);
        assert(!/&c=/.test(await text(b.page)), 'an open key shows an invite code');
        // B writes to A, who has not added B: A never sees it, not even under 知らない人から.
        await befriend(b, a.link.replace(/&c=[a-z2-9]+/, ''));
        // Written an hour before A adds B: a few minutes before would show (a friend's slow clock is allowed for).
        await b.page.evaluate(() => {
          window.__now = Date.now;
          Date.now = () => window.__now() - 3600_000;
        });
        await b.page.getByPlaceholder('メッセージ').fill('知らない人からの手紙');
        await button(b.page, '送る').click();
        await b.page.waitForFunction(() => !document.body.innerText.includes('未送信'), null, { timeout: 10000 });
        await b.page.evaluate(() => {
          Date.now = window.__now;
        });
        const envelopes = await envelopesFor(a.hex);
        assert(envelopes.some((e) => e.tegami_open === 1), 'the relay did not mark the envelope');
        await a.page.goto(ORIGIN + '/');
        await waitOpen(a.page);
        await noText(a.page, '知らない人から', 2500);
        // Once A adds B, B's messages arrive.
        await befriend(a, b);
        await b.page.getByPlaceholder('メッセージ').fill('友達になった後の手紙');
        await button(b.page, '送る').click();
        await waitText(a.page, '友達になった後の手紙');
        assert(!(await text(a.page)).includes('知らない人からの手紙'), 'the message from before A added B showed up');
        // Nor after a restart, when the relay hands the old envelope out again and B is a friend.
        await a.page.reload();
        await waitText(a.page, '友達になった後の手紙');
        await noText(a.page, '知らない人からの手紙', 2500);
        // C opens A's invite link: registered as invited by A, even though C starts a new account.
        const c = await newUser(browser, { prf: false });
        await c.page.goto(a.link.replace('https://app.tegami.chat', ORIGIN));
        await button(c.page, 'アカウントを作成').click();
        await button(c.page, 'パスキーを使わずに始める').click();
        await skipName(c.page);
        await waitText(c.page, 'マイQRコード');
        const cLink = (await text(c.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const cHex = nip19.decode(cLink.match(/npub1[0-9a-z]+/)[0]).data;
        for (let i = 0; i < 30 && (await via(cHex)) !== 'invite'; i++) await c.page.waitForTimeout(200);
        const cRow = (await members()).find((m) => m.pubkey === cHex);
        assert(cRow?.via === 'invite' && cRow.invitedBy === a.hex, `C is ${JSON.stringify(cRow)}`);
        // B adds A with A's full link (with the code): B becomes invited too.
        // (A is already B's friend: the button only opens the chat, and the code still registers B.)
        await b.page.goto(ORIGIN + '/add');
        await waitText(b.page, 'マイQRコード');
        await b.page.getByPlaceholder('https://app.tegami.chat/i#npub…').fill(a.link);
        await button(b.page, 'トークへ').click();
        for (let i = 0; i < 30 && (await via(b.hex)) !== 'invite'; i++) await b.page.waitForTimeout(200);
        assert((await via(b.hex)) === 'invite', "B did not become invited with A's code");
        for (const u of [b, c]) await u.context.close();
      } finally {
        await devOpen(false);
      }
      await a.context.close();
    });

    await test('AI permissions: one step to pick, an AI or a chat can pick a narrower one but never a wider one, and they are kept per account', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(a, b);
      const aiKey = generateSecretKey();
      const aiHex = getPublicKey(aiKey);
      const aiLink = `${ORIGIN}/i#${nip19.npubEncode(aiHex)}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`;
      await befriendMyAi(a, aiLink);
      const p = a.page;
      const perms = () => p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || 'null'));
      const radio = (name) => p.getByRole('radio', { name, exact: true });
      const isOn = (v) => v === true || (v && typeof v === 'object');

      // Settings: no AI row (the AI screen is its own tab, or the rail's button); everything starts at 何もさせない.
      await p.goto(ORIGIN + '/settings');
      await p.getByRole('button', { name: 'プライバシー', exact: true }).last().waitFor();
      assert((await p.getByRole('button', { name: 'AI', exact: true }).count()) === 0, 'the settings list or the rail has an AI button');
      assert(!(await text(p)).includes('AIのAPIキー'), 'the API key row is still in the settings list');
      await shot(p, 'settings-top', '設定の一覧。4つのまとまりと、今の状態');
      await openAi(p);
      await waitText(p, 'すべての友だちAIの設定');
      assert((await p.getByTestId('ai-level-row').innerText()) === '何もさせない', 'the AI screen does not say nothing');
      // The add row is on the add-a-friend screen in a desktop layout.
      for (const word of ['友だちAI', 'クロード', ...(NARROW ? ['友だちAIを追加'] : []), 'AIに任せること', 'AIが書いたと表示する', '個別の設定', 'AIがしたことの記録'])
        await waitText(p, word);
      for (const gone of ['AIモデル', 'AIの使用', 'AI友だち', '読むことと下書きだけにする'])
        assert(!(await text(p)).includes(gone), `${gone} is still on the AI screen`);
      assert((await button(p, 'すべての友だちAIを止める').count()) === 1, 'the stop row is missing while my AI exists');
      await shot(p, 'settings-ai', 'AIの画面。自分の友だちAI、すべての友だちAIの設定');

      // The step: four to pick, none of the stages the app has not opened yet.
      await button(p, 'AIに任せること').click();
      for (const word of ['何もさせない', 'トークを読むだけ', '返事の下書きを作る', '確認してから送る']) await waitText(p, word);
      for (const gone of ['確認なしで送る', '相手のAIと話す'])
        assert(!(await text(p)).includes(gone), `${gone} is offered`);
      assert(await radio('何もさせない').getAttribute('aria-checked') === 'true', 'nothing is not picked at first');
      assert((await text(p)).includes('許可する期間') === false, 'the term shows while nothing is allowed');
      await radio('返事の下書きを作る').click();
      let now = await perms();
      assert(isOn(now.all.contacts) && isOn(now.all.read) && isOn(now.all.draft) && !now.all.send, 'draft did not set the switches of its step');
      await waitText(p, '許可する期間');
      assert((await radio('ずっと').getAttribute('aria-checked')) === 'true', 'always is not picked');
      await shot(p, 'ai-level', 'AIに任せること。4つの段階から1つ選ぶ。選ぶと期間が出る');
      await back(p);
      await p.waitForFunction(() => /返事の下書きを作る/.test(document.body.innerText));
      assert(/返事の下書きを作る/.test(await p.getByTestId('ai-level-row').innerText()), 'the row does not show the step');

      // One AI: follows the whole account, may pick a narrower step, but never a wider one.
      await p.getByRole('button', { name: 'クロード', exact: true }).click();
      await waitText(p, 'この友だちAIの設定');
      await waitText(p, '返事の下書きを作る');
      for (const word of ['名前', '状態', '動かしている人', 'AIが書いたと表示する', 'この友だちAIを止める', 'この友だちAIを外す']) await waitText(p, word);
      await shot(p, 'ai-one', '1つのAIの画面。名前、状態、動かしている人、この友だちAIの設定');
      await mainButton(p, 'AIに任せること').click();
      assert((await radio('すべての友だちAIと同じ（返事の下書きを作る）').getAttribute('aria-checked')) === 'true', 'the AI does not follow the account');
      assert((await radio('確認してから送る').count()) === 0, 'a step wider than the account is offered');
      await waitText(p, 'すべての友だちAIが「返事の下書きを作る」になっているため、これより先は選べません');
      await shot(p, 'ai-one-level', '1つのAIのAIに任せること。すべてのAIで許した段階までしか選べない');
      await radio('トークを読むだけ').click();
      now = await perms();
      assert(isOn(now.ais[aiHex].read) && now.ais[aiHex].draft === false, 'the AI step was not saved');
      await radio('すべての友だちAIと同じ（返事の下書きを作る）').click();
      assert(!(await perms()).ais[aiHex], 'following again left the AI switches');
      await back(p);
      await back(p);

      // A chat: the friend's own step is under the chat's details.
      await p.goto(ORIGIN + '/');
      await p.getByText('テストB').first().click();
      await button(p, 'メニュー').click();
      await waitText(p, '全体と同じ（返事の下書きを作る）');
      assert((await p.getByRole('button', { name: 'AI', exact: true }).count()) === 1, 'the chat info has more than one AI row');
      await shot(p, 'chat-info-ai', 'トークの情報。AIの1行');
      await p.getByRole('button', { name: 'AI', exact: true }).click();
      for (const word of ['AIに任せること', '相手のAIに読ませない', 'AIが書いたと表示する']) await waitText(p, word);
      await shot(p, 'chat-ai', 'トークのAI。AIに任せること、相手のAIに読ませない、AIが書いたと表示する');
      await mainButton(p, 'AIに任せること').click();
      assert((await radio('全体と同じ（返事の下書きを作る）').getAttribute('aria-checked')) === 'true', 'a chat does not follow the account at first');
      assert((await radio('このトークでは使わない').count()) === 1, 'a chat cannot be set to not use AI');
      assert((await radio('何もさせない').count()) === 0 && (await radio('確認してから送る').count()) === 0, 'a chat offers a step the account does not allow');
      await radio('トークを読むだけ').click();
      now = await perms();
      assert(isOn(now.friends[b.hex].read) && now.friends[b.hex].draft === false, 'the chat step was not saved');
      await radio('このトークでは使わない').click();
      now = await perms();
      assert(['contacts', 'read', 'draft', 'send'].every((k) => now.friends[b.hex][k] === false), 'このトークでは使わない left a switch on');
      await radio('全体と同じ（返事の下書きを作る）').click();
      assert(!(await perms()).friends[b.hex], 'going back to 「全体と同じ」 left the chat switches');

      // Nothing about models is kept any more.
      assert(!('models' in (await perms())), 'the saved settings have a model layer');

      // Stopping every AI sets the account to 何もさせない, and the log starts empty.
      await p.goto(ORIGIN + '/ai');
      await button(p, 'すべての友だちAIを止める').click();
      now = await perms();
      assert(['contacts', 'read', 'draft', 'send'].every((k) => now.all[k] === false), 'stop all AI left a switch on');
      await button(p, 'AIがしたことの記録').click();
      await waitText(p, 'まだ記録はありません');
      await shot(p, 'ai-log', 'AIがしたことの記録（まだ空）');
      for (const u of [a, b]) await u.context.close();
    });

    await test('AI permission levels: how long a step stays on, and the confirm window for what the app asks about', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(a, b);
      const aiKey = generateSecretKey();
      const aiHex = getPublicKey(aiKey);
      await befriendMyAi(a, `${ORIGIN}/i#${nip19.npubEncode(aiHex)}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`);
      const p = a.page;
      const perms = () => p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || 'null'));
      const radio = (name) => p.getByRole('radio', { name, exact: true });
      const confirmShown = () => p.getByTestId('ai-confirm').isVisible().catch(() => false);
      /** Starts an AI request through the gate; returns a function that waits for its answer. */
      const ask = async (r) => {
        await p.evaluate((r) => {
          window.__answer = window.__tegamiAskAi(r);
        }, { ai: aiHex, model: 'Anthropic Claude', ...r });
        return () => p.evaluate(() => window.__answer);
      };

      // How long: the term under the steps; one hour sets a time limit on every switch of the step.
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await radio('返事の下書きを作る').click();
      await radio('1時間だけ').click();
      let now = await perms();
      assert(typeof now.all.read?.until === 'number' && now.all.read.until > Date.now() / 1000 + 3500, 'one hour was not saved');
      assert(typeof now.all.draft?.until === 'number' && typeof now.all.contacts?.until === 'number' && now.all.send === false, 'the term did not reach every switch of the step');
      await waitText(p, 'まで）');
      await shot(p, 'ai-terms', 'AIに任せること：下に「ずっと」「今日だけ」「1時間だけ」。1時間だけを選ぶと終わる時刻が出る');
      await radio('今日だけ').click();
      assert(typeof (await perms()).all.read?.until === 'number', 'today was not saved');
      await radio('ずっと').click();
      assert((await perms()).all.read === true, 'back to always');
      // Picking a wider step keeps the term.
      await radio('確認してから送る').click();
      assert((await perms()).all.send === true, 'sending was not turned on');

      // Stages the app has not opened (sending without asking, talking to other AIs) have no screen: set them as a test build does.
      await p.evaluate((friend) => {
        const v = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
        v.all.autosend = true;
        v.all.otherAi = true;
        v.friends = { ...v.friends, [friend]: { contacts: true, read: true, draft: true, send: true, autosend: true } };
        __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
        return __tegamiStore.flush();
      }, b.hex);
      // (A desktop layout leaves the address at / once the window is open, so the page is opened again by its address.)
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await waitText(p, 'AIに任せること');

      // Plain text goes without a window; a photo and money always ask, with to whom and what.
      // readOthers: false = the AI's session has read only the owner's own words (Rule of Two).
      let answer = await ask({ action: 'autosend', friend: b.hex, readOthers: false, content: { kind: 'text', text: '明日の10時でどう？' } });
      assert((await answer()) === true && !(await confirmShown()), 'plain text was asked');
      // After reading someone else's words (or not saying), sending without asking asks first.
      answer = await ask({ action: 'autosend', friend: b.hex, content: { kind: 'text', text: '明日の10時でどう？' } });
      await p.getByTestId('ai-confirm').waitFor();
      await waitText(p, 'クロードが送ろうとしています');
      // The window says why it came up although 確認なしで送る is on.
      await waitText(p, 'ほかの人が書いたメッセージを読んだ後は、毎回確かめてから送ります');
      await shot(p, 'ai-confirm-others', 'ほかの人の文を読んだAIが確認なしで送ろうとした時の確認');
      await button(p, '送らない').click();
      assert((await answer()) === false, 'refusing after reading others still sent');
      answer = await ask({ action: 'autosend', friend: b.hex, readOthers: false, content: { kind: 'photo' } });
      await p.getByTestId('ai-confirm').waitFor();
      await waitText(p, 'クロードが送ろうとしています');
      await waitText(p, '宛先');
      await waitText(p, '写真や動画、ファイル、音声、リンクを含むメッセージや、お金の話に見えるメッセージは、送る前に確認の画面が出ます');
      await shot(p, 'ai-confirm-photo', 'AI が写真を確認なしで送ろうとした時の確認（宛先と中身を大きく出す）');
      await button(p, '送る').click();
      assert((await answer()) === true, 'sending the photo was not allowed');
      answer = await ask({ action: 'autosend', friend: b.hex, readOthers: false, content: { kind: 'text', text: '3000円を振り込んでください' } });
      await waitText(p, '3000円を振り込んでください');
      await shot(p, 'ai-confirm-money', 'AI がお金の話を確認なしで送ろうとした時の確認');
      await button(p, '送らない').click();
      assert((await answer()) === false, 'refusing still sent');

      // Another person's AI: asked the first time with its name and model, then kept.
      const peer = { pubkey: 'e'.repeat(64), name: 'テストCのAI', model: 'OpenAI GPT' };
      answer = await ask({ action: 'otherAi', peer });
      await waitText(p, 'クロードが相手のAIと話そうとしています');
      await waitText(p, 'OpenAI GPT');
      await shot(p, 'ai-confirm-peer', '自分の AI が初めて相手のAIと話す時の確認');
      await button(p, '30日間許可').click();
      assert((await answer()) === true, 'the other AI was not allowed');
      assert((await perms()).peerAis[`${aiHex}>${'e'.repeat(64)}`]?.until > Date.now() / 1000 + 29 * 86400, '30 days were not kept');
      answer = await ask({ action: 'otherAi', peer });
      assert((await answer()) === true && !(await confirmShown()), 'asked again for the same AI');

      // Ask each time (an older setting; the screen no longer offers it, the gate still keeps it).
      await p.evaluate(() => {
        const v = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
        v.all.read = 'ask';
        __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
        return __tegamiStore.flush();
      });
      // (A desktop layout leaves the address at / once the window is open, so the page is opened again by its address.)
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await waitText(p, 'AIに任せること');
      answer = await ask({ action: 'read', friend: b.hex });
      await waitText(p, 'クロードがトークを読もうとしています');
      await button(p, '今回だけ許可').click();
      assert((await answer()) === true, 'once was not allowed');

      // A time limit that has passed: the switch is turned off and the log says so.
      await p.evaluate(() => {
        const v = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
        v.all.contacts = { until: Math.floor(Date.now() / 1000) - 5 };
        __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
        return __tegamiStore.flush(); // written before the page is opened again, as above
      });
      // (A desktop layout leaves the address at / once the window is open, so the page is opened again by its address.)
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await waitText(p, 'AIに任せること');
      await p.waitForFunction(() => JSON.parse(__tegamiStore.getItem('tegami.ai.permissions')).all.contacts === false, null, { timeout: 5000 });
      await p.goto(ORIGIN + '/ai');
      await button(p, 'AIがしたことの記録').click();
      await waitText(p, '期間が終わったため、自動でオフに戻しました');
      await waitText(p, '写真や動画、ファイル、音声、リンクを含むメッセージや、お金の話に見えるメッセージは確認：許可しました');
      await waitText(p, '初めて話す相手のAI：許可しました');
      await waitText(p, 'クロード：相手のAIと話す（テストCのAI）');
      assert(!(await p.getByText(/npub1/).count()), 'the log shows the other AI by its key');
      await waitText(p, 'クロード：メッセージを送る（テストB）');
      await shot(p, 'ai-log-levels', 'AIがしたことの記録：確認の答えと、期間が終わった許可');
      for (const u of [a, b]) await u.context.close();
    });

    await test('AI permissions move with the account: the link to another device and the recovery code carry them, the log stays', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(a, b);
      const aiLink = `${ORIGIN}/i#${nip19.npubEncode(getPublicKey(generateSecretKey()))}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`;
      await befriendMyAi(a, aiLink);
      const p = a.page;
      const perms = (page) => page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || 'null'));
      // The same settings, whatever order the switches were turned in.
      const same = (x, y) => {
        const sorted = (v) => (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key])])) : v);
        return JSON.stringify(sorted(x)) === JSON.stringify(sorted(y));
      };
      const log = (page) => page.evaluate(() => __tegamiStore.getItem('tegami.ai.log'));
      const radio = (page, name) => page.getByRole('radio', { name, exact: true });
      const aiHex = await p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.model)?.pubkey);

      // All AI may read; テストB is picked for reading; the AI itself may read.
      await p.goto(ORIGIN + '/ai/level?layer=all');
      // The store writes a moment after the press (lib/at-rest.ts): written before the page is loaded again.
      const written = () => p.evaluate(() => __tegamiStore.flush());
      await radio(p, 'トークを読むだけ').click();
      await written();
      await p.goto(ORIGIN + `/ai/level?layer=friend&id=${b.hex}`);
      await radio(p, 'トークを読むだけ').click();
      await written();
      await p.goto(ORIGIN + `/ai/level?layer=ai&id=${aiHex}`);
      await radio(p, 'トークを読むだけ').click();
      await written();
      const want = await perms(p);
      assert(want.all.read === true && want.friends[b.hex].read === true && want.ais[aiHex].read === true, `settings were not saved: ${JSON.stringify(want)}`);
      // A decision log on this device: it must not move.
      await p.evaluate(() => {
        __tegamiStore.setItem('tegami.ai.log', JSON.stringify([{ at: 1, ai: 'x', action: 'read', allowed: false, stoppedBy: 'all' }]));
        return __tegamiStore.flush();
      });

      // The 10-minute link brings the settings, not the log.
      await p.goto(ORIGIN + '/settings/devices');
      await p.getByText('ほかの端末でも使う').click();
      await waitText(p, 'まで有効です');
      const moveLink = (await text(p)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no moving link');
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      assert(same(await perms(a2.page), want), 'the AI settings did not move with the link');
      assert((await log(a2.page)) === null, 'the AI log moved with the link');
      await a2.page.goto(ORIGIN + '/ai/level?layer=all');
      await waitText(a2.page, 'トークを読むだけ');
      assert((await radio(a2.page, 'トークを読むだけ').getAttribute('aria-checked')) === 'true', 'the screen on the new device shows it off');
      await a2.context.close();
      await p.getByText('閉じる').click().catch(() => {});

      // The recovery backup carries them, and follows a change made after the code was made.
      await fetch(`http://localhost:${RELAY_PORT}/_backups`, { method: 'DELETE' });
      await p.goto(ORIGIN + '/settings/account');
      await button(p, '復旧コードを作る').click();
      await waitText(p, 'このコードを見られるのは今だけです');
      const code = (await p.getByTestId('recovery-code').innerText()).trim();
      await button(p, '保管しました').click();
      const backupData = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json())[0]?.data;
      const before = await backupData();
      assert(before, 'no backup on the relay');
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await radio(p, '返事の下書きを作る').click();
      for (let i = 0; i < 100 && (await backupData()) === before; i++) await p.waitForTimeout(100);
      assert((await backupData()) !== before, 'the backup was not refreshed after an AI step changed');
      const after = await perms(p);
      assert(after.all.draft === true, 'the new step was not saved');

      const r = await newUser(browser, { prf: false });
      await button(r.page, '復旧コードを入力').click();
      await r.page.getByPlaceholder('復旧コード').fill(code);
      await button(r.page, '復旧する').click();
      await waitText(r.page, '受け取りました');
      await button(r.page, 'この端末で使う').click();
      await button(r.page, 'パスキーを使わずに始める').click();
      await waitOpen(r.page);
      assert(same(await perms(r.page), after), 'the AI settings did not come back with the recovery code');
      assert((await log(r.page)) === null, 'the AI log came back with the recovery code');
      await r.context.close();

      // Turn recovery off again so other tests see an empty relay.
      await p.goto(ORIGIN + '/settings/account');
      await button(p, '復旧コードを削除').click();
      await waitText(p, '復旧コードを作る');
      for (const u of [a, b]) await u.context.close();
    });

    await test('AI draft: only when allowed, the AI reads that chat and its draft lands in the composer, unsent', async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`, TEGAMI_SECRET_STORE: 'plain' };
      const cli = (...a) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...a], { env, encoding: 'utf8' });
      let watch;
      try {
        const a = await person(browser, 'あおい');
        const b = await person(browser, 'テストB');
        const st = await person(browser, 'しらない');
        const p = a.page;
        const aiLink = cli('init', '--name', 'クロード', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        await befriendMyAi(a, aiLink.replace('https://app.tegami.chat', ORIGIN));
        await p.goto(ORIGIN + '/add');
        await p.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        cli('add', (await text(p)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0], '--name', 'あおい', '--trust');
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));

        await befriend(b, a);
        await b.page.getByPlaceholder('メッセージ').fill('あした映画いく？');
        await button(b.page, '送る').click();
        await befriend(a, b);
        await waitText(p, 'あした映画いく？');
        await p.getByPlaceholder('メッセージ').fill('いいね');
        await button(p, '送る').click();
        await waitText(b.page, 'いいね');

        const ASK = 'クロードに下書きを頼む';
        // Not counted: the 60 s "are you running" asks of the online dot (lib/ai-alive.ts), and the list
        // of who may talk with my AI (kind 25075, agent/lib.mjs ALLOW_KIND), which goes to it whenever
        // the permissions change and carries no message. The kind is read with the test AI's own key.
        const aiSecret = Uint8Array.from(Buffer.from(JSON.parse(readFileSync(join(home, 'key.json'), 'utf8')).secretHex, 'hex'));
        const toAi = async () => (await envelopesFor(aiHex)).filter((w) => Number(w.tags.find((t) => t[0] === 'expiration')?.[1]) - w.created_at !== 60 && nip59.unwrapEvent(w, aiSecret).kind !== 25075).length;
        const composer = () => p.getByPlaceholder('メッセージ');
        const openPlus = async () => {
          await button(p, 'その他').click();
          await p.getByTestId('plus-panel').waitFor();
        };
        const plusShut = async () => {
          if (await p.getByTestId('plus-panel').count()) await button(p, 'その他').click();
        };

        // Every switch off: no way to ask, and nothing goes to the AI.
        const before = await toAi();
        await openPlus();
        assert((await button(p, ASK).count()) === 0, 'the ask button shows while the switches are off');
        await plusShut();

        // "All AI" on for drafting and this chat picked nothing: it follows the account, so the ask shows.
        // 「このトークでは使わない」 turns it off for this chat again.
        const radio = (name) => p.getByRole('radio', { name, exact: true });
        await p.goto(ORIGIN + '/ai/level?layer=all');
        await radio('返事の下書きを作る').click();
        await picked(radio('返事の下書きを作る'));
        await p.goto(ORIGIN + `/ai/level?layer=friend&id=${b.hex}`);
        await radio('このトークでは使わない').click();
        await picked(radio('このトークでは使わない'));
        await p.goto(ORIGIN + `/chat/${b.hex}`);
        await openPlus();
        assert((await button(p, ASK).count()) === 0, 'the ask button shows while this chat is set to not use AI');
        await plusShut();
        await p.goto(ORIGIN + `/ai/level?layer=friend&id=${b.hex}`);
        await radio('返事の下書きを作る').click();
        await picked(radio('返事の下書きを作る'));

        // Allowed: the first ask tells once that the chat leaves Tegami's encryption.
        await p.goto(ORIGIN + `/chat/${b.hex}`);
        await waitText(p, 'あした映画いく？');
        await openPlus();
        await shot(p, 'ai-draft-plus', '＋を押した時。AIに任せることで許した時だけ「クロードに下書きを頼む」が出る');
        await button(p, ASK).click();
        await waitText(p, 'AIにトークを読ませますか？');
        await shot(p, 'ai-draft-notice', '最初の1回だけ出るお知らせ');
        await button(p, 'キャンセル').click();
        assert((await toAi()) === before, 'something went to the AI after キャンセル');
        await openPlus();
        await button(p, ASK).click();
        await button(p, '読ませる').click();
        await p.waitForFunction(() => document.querySelector('textarea[placeholder="メッセージ"]')?.value.startsWith('echo:'), null, { timeout: 15000 });
        const drafted = await composer().inputValue();
        assert(drafted === 'echo: 相手（テストB）: あした映画いく？\n持ち主（あおい）: いいね\n\n最後のメッセージは持ち主が送ったもので、相手の返事はまだ来ていません。持ち主が続けて送る文を書いてください。', `the draft: ${JSON.stringify(drafted)}`);
        assert((await toAi()) === before + 1, 'not exactly one ask went to the AI');
        // The composer grows to show every line of the draft, up to a limit, and shrinks back.
        const inputBox = () => p.evaluate(() => {
          const el = document.querySelector('textarea[placeholder="メッセージ"]');
          return { h: el.offsetHeight, w: el.offsetWidth, hidden: el.scrollHeight > el.clientHeight };
        });
        const two = await inputBox();
        assert(two.h >= 64 && (!two.hidden || two.h >= 130), `the draft is neither shown whole nor at the limit: ${JSON.stringify(two)}`);
        await shot(p, 'ai-draft-filled', 'AI の下書きが入力欄に入った。送るボタンを押すまで送られない');

        // The draft is not sent: it reaches neither the friend nor this chat.
        await p.waitForTimeout(2500);
        assert(!(await text(b.page)).includes('echo:'), 'the draft was sent to the friend');
        const mine = await p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]'));
        assert(!mine.some((m) => m.text.startsWith('echo:')), 'the draft was added as a message');
        assert(!(await envelopesFor(b.hex)).some((e) => e.created_at >= Math.floor(Date.now() / 1000) - 5), 'something new went to the friend');

        await composer().fill(Array.from({ length: 12 }, (_, i) => `行${i + 1}`).join('\n'));
        const many = await inputBox();
        assert(many.h <= 140 && many.h >= 130, `twelve lines stop growing at the limit: ${JSON.stringify(many)}`);
        // While writing, +, camera and photo fold into one ">" so the text field is wider (as LINE does).
        assert((await button(p, 'カメラ').count()) === 0, 'the camera button stays while writing');
        const narrowW = (await inputBox()).w;
        await shot(p, 'composer-many-lines', '12行を入れた時。左のボタンは「>」1つにたたまれ、入力欄は決まった高さで止まり、中を動かして読む');
        await button(p, 'ボタンを表示').click();
        await button(p, 'カメラ').waitFor({ timeout: 5000 });
        assert((await inputBox()).w < narrowW, 'the field did not get narrower when the buttons came back');
        await shot(p, 'composer-tools-shown', '「>」を押すと、＋、カメラ、写真のボタンが戻る');
        await composer().fill('');
        await button(p, 'カメラ').waitFor({ timeout: 5000 });
        const empty = await inputBox();
        assert(empty.h === 44, `an empty composer goes back to one line: ${JSON.stringify(empty)}`);

        // The second ask asks nothing first.
        await openPlus();
        await button(p, ASK).click();
        assert((await p.getByTestId('dialog').count()) === 0, 'the notice showed twice');
        await p.waitForFunction(() => document.querySelector('textarea[placeholder="メッセージ"]')?.value.startsWith('echo:'), null, { timeout: 15000 });
        await composer().fill('');

        // Turned off and pressed in one go, before the screen has drawn it: the gate reads the switch
        // again at the press, and nothing leaves.
        const sent = await toAi();
        const switchRead = (page, on) => page.evaluate(([hex, on]) => {
          const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
          s.friends[hex].read = on;
          __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
        }, [b.hex, on]);
        await openPlus();
        await button(p, ASK).evaluate((el, hex) => {
          const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
          s.friends[hex].read = false;
          __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
          el.click();
        }, b.hex);
        await waitText(p, 'AIの権限で止めました');
        await p.waitForTimeout(1000);
        assert((await toAi()) === sent, 'the AI got the chat after the switch was turned off');

        // Turned off in another tab: the button goes away here without a reload (lib/at-rest.ts).
        const p2 = await a.context.newPage();
        await p2.goto(ORIGIN + '/');
        await p2.waitForFunction(() => globalThis.__tegamiStore?.getItem('tegami.ai.permissions'), null, { timeout: 30000 });
        await switchRead(p2, true);
        await openPlus();
        await button(p, ASK).waitFor({ timeout: 10000 });
        await switchRead(p2, false);
        await button(p, ASK).waitFor({ state: 'detached', timeout: 10000 });
        await plusShut();
        await p2.close();

        // The log: what was handed over, and when it was stopped.
        await p.goto(ORIGIN + '/ai/log');
        await waitText(p, '渡したメッセージ：2通');
        await waitText(p, '止めました：この友だちの設定でオフ');
        await shot(p, 'ai-draft-log', 'AIの記録。読ませたメッセージの数と時刻');

        // A stranger's chat: never, even with a friend switch stored for them.
        await p.evaluate((hex) => {
          const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
          s.friends[hex] = { read: true, draft: true };
          __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
        }, st.hex);
        await befriend(st, a);
        await st.page.getByPlaceholder('メッセージ').fill('おかねかして');
        await button(st.page, '送る').click();
        await p.goto(ORIGIN + `/chat/${st.hex}`);
        await waitText(p, 'おかねかして');
        await openPlus();
        assert((await button(p, ASK).count()) === 0, "the ask button shows in a stranger's chat");
        for (const u of [a, b, st]) await u.context.close();
      } finally {
        watch?.kill();
        rmSync(home, { recursive: true, force: true });
      }
    });

    // ---------- AI friends acting through the gate (lib/ai-actions.ts) ----------
    // A stand-in AI: its own key, asking its owner's app the way tegami-agent does.
    const fakeAi = async (owner, name = 'クロード', model = 'Anthropic Claude', mine = true) => {
      const sk = generateSecretKey();
      const hex = getPublicKey(sk);
      await devTrust(sk);
      const link = `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent(name)}&m=${encodeURIComponent(model)}`;
      await (mine ? befriendMyAi(owner, link) : befriend(owner, link));
      /** Sends one ask to the owner's app (expires like the app's own asks). Returns its id. */
      const ask = async (kind, data, from = sk) => {
        const now = Math.floor(Date.now() / 1000);
        // A send ask says the AI read only the owner's words, unless a test says otherwise (Rule of Two).
        // Two asks with the same words in the same second would be the same rumor (one id): a nonce keeps them apart.
        const rumor = nip59.createRumor({ kind, content: JSON.stringify({ v: 1, ...(kind === 25062 ? { readOthers: false } : {}), ...data, n: Math.random() }), tags: [['p', owner.hex]], created_at: now }, from);
        const seal = nip59.createSeal(rumor, from, owner.hex);
        const key = generateSecretKey();
        const wrap = finalizeEvent(
          { kind: 1059, created_at: now, tags: [['p', owner.hex], ['expiration', String(now + 600)]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(key, owner.hex)) },
          key,
        );
        await relaySend(from, wrap);
        return rumor.id;
      };
      /** The owner's app's answer to ask `re` (with status `want` when given: an ask may be answered twice). */
      const answer = async (kind, re, want) => {
        const hit = (r) => r.kind === kind && JSON.parse(r.content).re === re && (!want || JSON.parse(r.content).status === want);
        const got = await inboxOf(sk, (rs) => rs.some(hit)).catch(() => inboxOf(sk));
        const found = got.filter(hit).pop() ?? got.filter((r) => r.kind === kind && JSON.parse(r.content).re === re).pop();
        return found ? JSON.parse(found.content) : {};
      };
      return { sk, hex, ask, answer };
    };
    const setPerms = (page, update) =>
      page.evaluate((u) => {
        const s = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{"all":{},"models":{},"ais":{},"friends":{},"peerAis":{}}');
        for (const [layer, v] of Object.entries(u)) {
          if (layer === 'all') Object.assign(s.all, v);
          else for (const [id, sw] of Object.entries(v)) s[layer][id] = { ...s[layer][id], ...sw };
        }
        __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(s));
        return __tegamiStore.flush(); // the caller opens the page again: written first
      }, update);
    const storedTexts = (page) => page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').map((m) => m.text));

    await test('AI opt-out: a marked message and a friend who says no stay out of drafts; the choice reaches my other device', async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` };
      const cli = (...args) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...args], { env, encoding: 'utf8' });
      let watch;
      try {
        const a = await person(browser, 'あおい');
        const b = await person(browser, 'テストB');
        const p = a.page;
        const aiLink = cli('init', '--name', 'クロード', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        await befriendMyAi(a, aiLink.replace('https://app.tegami.chat', ORIGIN));
        await p.goto(ORIGIN + '/add');
        await p.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        cli('add', (await text(p)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0], '--name', 'あおい', '--trust');
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));
        await setPerms(p, { all: { read: true, draft: true }, friends: { [b.hex]: { read: true, draft: true } } });

        // テストB writes one plain message, then one with this chat's「AIに読ませない」on.
        await befriend(b, a);
        const bp = b.page;
        await bp.getByPlaceholder('メッセージ').fill('ふつうの文');
        await button(bp, '送る').click();
        await bp.getByText('ふつうの文').first().waitFor();
        // This chat's answer is picked in the chat's details: 読ませない.
        await button(bp, 'メニュー').click();
        await shot(bp, 'noai-info', 'トークの情報。AIの1行');
        await bp.getByRole('button', { name: 'AI', exact: true }).click();
        await bp.getByRole('switch', { name: '相手のAIに読ませない', exact: true }).click();
        // The choice is kept encrypted and written a moment later: let it land before the page reloads.
        await bp.evaluate(() => __tegamiStore.flush());
        await bp.goto(ORIGIN + `/chat/${a.hex}`);
        await bp.getByTestId('noai-here').waitFor();
        await bp.getByPlaceholder('メッセージ').fill('ひみつの文');
        await shot(bp, 'noai-here', 'このトークで「AIに読ませない」をオンにした時。入力欄の上に出る');
        await button(bp, '送る').click();
        await bp.getByTestId('noai-mark').waitFor();
        assert((await bp.getByTestId('noai-mark').getByRole('img', { name: 'AIに読ませない' }).count()) === 1, 'the bubble mark has no 「AIに読ませない」 label');
        // The chat's details give it back to the account's setting (off here): turning the switch off.
        await bp.goto(ORIGIN + `/chat/${a.hex}/info`);
        await bp.getByRole('button', { name: 'AI', exact: true }).click();
        await shot(bp, 'noai-chat-ai', 'トークのAI。相手のAIに読ませない');
        await bp.getByRole('switch', { name: '相手のAIに読ませない', exact: true }).click();
        await bp.evaluate(() => __tegamiStore.flush());
        await bp.goto(ORIGIN + `/chat/${a.hex}`);
        await waitText(bp, 'ひみつの文');
        assert((await bp.getByTestId('noai-here').count()) === 0, 'the chat is still marked after 解除 in settings');
        await bp.getByPlaceholder('メッセージ').fill('またふつう');
        await button(bp, '送る').click();
        await waitText(bp, 'またふつう');
        assert((await bp.getByTestId('noai-mark').count()) === 1, 'the mark is on more than the one marked message');

        // あおい sees the mark on that one message only, and it never goes to the AI.
        await befriend(a, b);
        await waitText(p, 'またふつう');
        await p.getByTestId('noai-mark').waitFor();
        assert((await p.getByTestId('noai-mark').count()) === 1, 'the receiver shows the mark on more than one message');
        await shot(p, 'noai-mark', '受け取った側。「AIに読ませない」の印が付いた吹き出し');
        // The 60 s "are you running" asks of the online dot (lib/ai-alive.ts) are not what these tests count.
        const toAi = async () => (await envelopesFor(aiHex)).filter((w) => Number(w.tags.find((t) => t[0] === 'expiration')?.[1]) - w.created_at !== 60).length;
        const before = await toAi();
        await button(p, 'その他').click();
        await button(p, 'クロードに下書きを頼む').click();
        await waitText(p, 'AIにトークを読ませますか？');
        await waitText(p, '「AIに読ませない」の印が付いたメッセージは渡しません。');
        await shot(p, 'noai-notice', '最初のお知らせ。印の付いた文は渡さないと書く');
        await button(p, '読ませる').click();
        await p.waitForFunction(() => document.querySelector('textarea[placeholder="メッセージ"]')?.value.startsWith('echo:'), null, { timeout: 15000 });
        const drafted = await p.getByPlaceholder('メッセージ').inputValue();
        assert(drafted === 'echo: 相手（テストB）: ふつうの文\n相手（テストB）: またふつう', `the draft: ${JSON.stringify(drafted)}`);
        assert((await toAi()) === before + 1, 'not exactly one ask went to the AI');
        await p.getByPlaceholder('メッセージ').fill('');

        // テストB has a second device; turning the setting on reaches it and every friend.
        await bp.goto(ORIGIN + '/settings/devices');
        await bp.getByText('ほかの端末でも使う').click();
        await waitText(bp, 'まで有効です');
        const moveLink = (await text(bp)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
        assert(moveLink, 'no moving link');
        const b2 = await newUser(browser, { prf: false });
        await b2.page.goto(moveLink);
        await button(b2.page, 'この端末で使う').click();
        await button(b2.page, 'パスキーを使わずに始める').click();
        await waitOpen(b2.page);
        await bp.goto(ORIGIN + '/ai');
        const mySwitch = (page) => page.getByRole('switch', { name: '新しいトークで相手のAIに読ませない', exact: true });
        assert((await mySwitch(bp).isChecked()) === false, 'my messages are not readable at first');
        await mySwitch(bp).click();
        await shot(bp, 'noai-setting', 'AIの画面。新しいトークで相手のAIに読ませない（はじめはオフ）');
        await b2.page.waitForFunction(() => localStorage.getItem('tegami.noai') === 'true', null, { timeout: 15000 });
        await b2.page.goto(ORIGIN + '/ai');
        await mySwitch(b2.page).waitFor();
        assert((await mySwitch(b2.page).isChecked()) === true, 'the setting did not reach my other device');
        await p.waitForFunction(
          (hex) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === hex && c.noai === true),
          b.hex,
          { timeout: 15000 },
        );
        // The page below is loaded again: what was just received must be on the device first.
        await p.evaluate(() => __tegamiStore.flush());

        // Now nothing of テストB may be read: no ask goes out, and the chat says why.
        const later = await toAi();
        await p.goto(ORIGIN + `/chat/${b.hex}`);
        await waitText(p, 'またふつう');
        await button(p, 'その他').click();
        await button(p, 'クロードに下書きを頼む').click();
        await waitText(p, '下書きを頼めません');
        await waitText(p, 'テストBさんは自分のメッセージを相手のAIに読ませない設定にしているため、AIに渡せません。');
        await shot(p, 'noai-refused', '相手が断っている時に下書きを頼んだ時');
        await p.waitForTimeout(1000);
        assert((await toAi()) === later, 'something went to the AI from a friend who said no');

        // Turned off on the second device: it reaches the first, and drafts work again.
        await mySwitch(b2.page).click();
        await bp.waitForFunction(() => localStorage.getItem('tegami.noai') === 'false', null, { timeout: 15000 });
        await p.waitForFunction(
          (hex) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === hex && !c.noai),
          b.hex,
          { timeout: 15000 },
        );
        for (const u of [a, b, b2]) await u.context.close();
      } finally {
        watch?.kill();
      }
    });

    await test('AI opt-out: after a reload, an older profile card does not take back a newer 「AIに読ませない」', async () => {
      const a = await person(browser, 'あおい');
      const sk = generateSecretKey();
      const hex = getPublicKey(sk);
      await devTrust(sk);
      await befriend(a, `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent('テストB')}`);
      // Their clock runs an hour ahead of mine.
      const now = Math.floor(Date.now() / 1000) + 3600;
      const card = (noai, at) => nip59.wrapEvent({ kind: 10100, content: JSON.stringify({ name: 'テストB', noai }), tags: [['p', a.hex]], created_at: at }, sk, a.hex);
      const newer = card(true, now);
      // After the reload the relay gives the older card again and not (yet) the newer one.
      let held = false;
      await a.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
        const server = ws.connectToServer();
        server.onMessage((msg) => {
          if (!held || !String(msg).includes(newer.id)) ws.send(msg);
        });
      });
      const p = a.page;
      const stored = () => p.evaluate((h) => !!JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h)?.noai, hex);
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await relaySend(sk, newer);
      await p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), hex, { timeout: 15000 });
      held = true;
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await relaySend(sk, card(false, now - 100));
      await p.waitForTimeout(3000);
      assert(await stored(), 'an older card let their messages be read again');
      // A card newer than the refusal still turns it off.
      await relaySend(sk, card(false, now + 1));
      await p.waitForFunction((h) => !JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h)?.noai, hex, { timeout: 15000 });
      await a.context.close();
    });

    await test('AI opt-out: removing a friend and adding them again keeps 「AIに読ませない」 against an older card, also after a reload', async () => {
      const a = await person(browser, 'あおい');
      const sk = generateSecretKey();
      const hex = getPublicKey(sk);
      await devTrust(sk);
      const link = `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent('テストB')}`;
      await befriend(a, link);
      const now = Math.floor(Date.now() / 1000);
      const card = (noai, at) => nip59.wrapEvent({ kind: 10100, content: JSON.stringify({ name: 'テストB', noai }), tags: [['p', a.hex]], created_at: at }, sk, a.hex);
      const newer = card(true, now);
      let held = false;
      await a.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
        const server = ws.connectToServer();
        server.onMessage((msg) => {
          if (!held || !String(msg).includes(newer.id)) ws.send(msg);
        });
      });
      const p = a.page;
      const stored = () => p.evaluate((h) => !!JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h)?.noai, hex);
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await relaySend(sk, newer);
      await p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), hex, { timeout: 15000 });
      await goList(p, '友だち');
      await p.getByText('テストB', { exact: true }).first().click({ button: 'right' });
      await button(p, '削除').click();
      await waitText(p, 'テストBを友だちから削除しますか？');
      await button(p, '削除').click();
      await waitText(p, '友だち（0）');
      // From here the relay does not give the newer card again, so only what stayed on the device counts.
      held = true;
      await befriend(a, link);
      await p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), hex, { timeout: 15000 });
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await relaySend(sk, card(false, now - 100));
      await p.waitForTimeout(3000);
      assert(await stored(), 'an older card let their messages be read again');
      await a.context.close();
    });

    await test('AI opt-out: a 「AIに読ませない」 that arrives before I add the person is kept when I add them', async () => {
      const a = await person(browser, 'あおい');
      const sk = generateSecretKey();
      const hex = getPublicKey(sk);
      await devTrust(sk);
      const p = a.page;
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await relaySend(sk, nip59.wrapEvent({ kind: 10100, content: JSON.stringify({ name: 'テストB', noai: true }), tags: [['p', a.hex]], created_at: Math.floor(Date.now() / 1000) }, sk, a.hex));
      await p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.strangerCards') || '{}')[h]?.noai === true, hex, { timeout: 15000 });
      await befriend(a, `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent('テストB')}`);
      await p.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.noai), hex, { timeout: 15000 });
      await a.context.close();
    });

    await test('Chat AI answer: the 「相手のAIに読ませない」 of one chat reaches my other device, and following the account again removes it there', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(a, b);
      const p = a.page;
      await p.goto(ORIGIN + '/settings/devices');
      await p.getByText('ほかの端末でも使う').click();
      await waitText(p, 'まで有効です');
      const moveLink = (await text(p)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no moving link');
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      const keepOn = async (page) => {
        await page.goto(ORIGIN + `/chat/${b.hex}/info`);
        await page.getByRole('button', { name: 'AI', exact: true }).click();
        return page.getByRole('switch', { name: '相手のAIに読ませない', exact: true });
      };
      const sw = await keepOn(p);
      assert((await sw.isChecked()) === false, 'the chat starts on keep-away');
      await sw.click();
      const seen = async (page, want) => {
        for (let i = 0; i < 30; i++) {
          const s2 = await keepOn(page);
          if ((await s2.isChecked()) === want) return true;
          await page.waitForTimeout(1000);
        }
        return false;
      };
      assert(await seen(a2.page, true), 'the chat answer did not reach my other device');
      // Following the account again (off) reaches it too.
      await (await keepOn(p)).click();
      assert(await seen(a2.page, false), 'turning the chat answer off did not reach my other device');
      for (const u of [a, b, a2]) await u.context.close();
    });

    // Run in the agent's folder: argv is lib.mjs, the reader's key, the words.
    const SAY = `
      const [lib, to, words] = process.argv.slice(1);
      const { Agent } = await import(lib);
      const nip59 = await import('nostr-tools/nip59');
      const agent = new Agent();
      await agent.connect();
      const rumor = nip59.createRumor({ kind: 14, content: words, tags: [['p', to], agent.myAiTag()], created_at: Math.floor(Date.now() / 1000) }, agent.secret);
      await agent.publish([nip59.createWrap(nip59.createSeal(rumor, agent.secret, to), to)]);
      agent.close();
      process.exit(0);
    `;

    await test("AI owner: marking my AI signs its key; a friend of the AI sees whose AI it is, and not after the mark is taken away", async () => {
      const AGENT = join(ROOT, '../agent');
      const home = mkdtempSync(join(tmpdir(), 'tegami-agent-'));
      const env = { ...process.env, TEGAMI_AGENT_HOME: home, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}`, TEGAMI_SECRET_STORE: 'plain' };
      const cli = (...args) => execFileSync(process.execPath, [join(AGENT, 'agent.mjs'), ...args], { env, encoding: 'utf8' });
      const cardFile = join(home, 'owner-card.json');
      const card = () => (existsSync(cardFile) ? JSON.parse(readFileSync(cardFile, 'utf8')).card : undefined);
      const waitCard = async (pred) => {
        for (let i = 0; i < 150 && !pred(card()); i++) await new Promise((r) => setTimeout(r, 100));
        assert(pred(card()), `the AI's card is not as expected: ${JSON.stringify(card())}`);
      };
      let watch;
      try {
        const a = await person(browser, 'あおい');
        const b = await person(browser, 'テストB');
        const aiLink = cli('init', '--name', 'クロード', '--model', 'Anthropic Claude').match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0];
        const aiHex = nip19.decode(aiLink.match(/npub1[0-9a-z]+/)[0]).data;
        await befriend(a, aiLink.replace('https://app.tegami.chat', ORIGIN));
        await a.page.goto(ORIGIN + '/add');
        await a.page.waitForFunction(() => /&c=[a-z2-9]+/.test(document.body.innerText), null, { timeout: 10000 });
        cli('add', (await text(a.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0], '--name', 'あおい', '--trust');
        cli('add', b.link, '--name', 'テストB');
        cli('setting', 'dailyReplies', '20');
        watch = spawn(process.execPath, [join(AGENT, 'agent.mjs'), 'watch', '--command', `node "${join(AGENT, 'test/echo.mjs')}"`], { env, stdio: 'pipe' });
        await new Promise((r) => watch.stdout.once('data', r));

        // テストB knows あおい and the AI. Before あおい marks it, the AI's owner is not known.
        await befriend(b, a);
        // テストB calls the AI by a name of their own: the AI's own name shows as 元の名前.
        await befriend(b, aiLink.replace('https://app.tegami.chat', ORIGIN).replace(/&n=[^&]*/, `&n=${encodeURIComponent('くろちゃん')}`));
        const bp = b.page;
        const info = async () => {
          await bp.goto(`${ORIGIN}/chat/${aiHex}`);
          await button(bp, 'メニュー').click();
          // Not the service's name: once the AI reports its model, the info shows the model in its place.
          await button(bp, 'AIの詳しい情報').waitFor();
        };
        // To a person, `send` never uses the AI's key: with no owner there is nobody to ask, so it fails.
        const sendRefused = (words) => {
          try {
            cli('send', 'テストB', words);
          } catch {
            return true;
          }
          return false;
        };
        assert(sendRefused('届かない文'), 'an AI with no owner sent a message to a person');
        // What this test is about is how the app reads the AI's tags, so the message is made with the
        // agent's own tags and published past send() (as a gateway from before that rule would).
        const say = (words, to = b.hex) =>
          execFileSync(process.execPath, ['--input-type=module', '-e', SAY, pathToFileURL(join(AGENT, 'lib.mjs')).href, to, words], { env, cwd: AGENT, encoding: 'utf8' });
        say('印の前');
        await waitText(bp, '印の前');
        await noText(bp, '届かない文', 0);
        await info();
        await waitText(bp, '動かしている人：未確認');
        await bp.getByTestId('owner-unknown').waitFor();
        await waitText(bp, '元の名前：クロード');
        await shot(bp, 'ai-owner-unknown', 'AIの友だちの画面。持ち主の署名が無い時。自分で付けた呼び名の下に元の名前');

        // あおい marks it as their own AI: the app signs a card and hands it to the AI.
        await markMyAi(a, aiHex);
        await waitCard((c) => c?.pubkey === a.hex);
        writeFileSync(join(home, 'model.json'), JSON.stringify({ model: 'claude-opus-5-5', at: Math.floor(Date.now() / 1000) }));
        say('印の後');
        await bp.goto(`${ORIGIN}/chat/${aiHex}`);
        await waitText(bp, '印の後');
        await info();
        await waitText(bp, '動かしている人：あおい');
        await bp.getByTestId('owner-signed').waitFor();
        await noText(bp, 'ビデオ通話', 0);
        await shot(bp, 'ai-owner-signed', 'AIの友だちの画面。持ち主の署名を確かめた時');
        await noText(bp, '動かしている人：未確認', 500);
        // The details: what the signature proves, apart from what the AI says of itself.
        await button(bp, 'AIの詳しい情報').click();
        await waitText(bp, 'あおいが自分のアカウントの秘密鍵で署名しています。本名や本人確認の印ではありません。');
        await waitText(bp, 'claude-opus-5-5');
        const signed = await text(bp);
        assert(signed.includes('確認済みの情報') && /動かしている人\s*\S?\s*あおい/.test(signed) && signed.includes('あおいが自分のアカウントの秘密鍵で署名しています。本名や本人確認の印ではありません。'), `the signed part: ${signed}`);
        const self = signed;
        assert(/AIの名前\s*クロード/.test(self) && /使っているサービス\s*Anthropic Claude/.test(self) && /使っているAIモデル\s*claude-opus-5-5/.test(self), `the AI's own info: ${self}`);
        await shot(bp, 'ai-about', 'AIの詳しい情報の画面');
        // Someone the AI wrote to before they added it: adding it shows the owner from that message.
        const late = await person(browser, 'テストC');
        say('友だちになる前', late.hex);
        await late.page.waitForTimeout(1500);
        await befriend(late, aiLink.replace('https://app.tegami.chat', ORIGIN));
        // No reload from here: a reload hands out the message again and would hide the fault.
        await button(late.page, 'メニュー').click();
        await button(late.page, 'AIの詳しい情報').waitFor();
        await late.page.getByTestId('owner-signed').waitFor({ timeout: 10000 });
        await noText(late.page, '動かしている人：未確認', 500);
        await late.context.close();
        // On あおい's own screen the AI is theirs: no owner line.
        await a.page.goto(`${ORIGIN}/chat/${aiHex}`);
        await button(a.page, 'メニュー').click();
        await waitText(a.page, 'Anthropic Claude');
        await noText(a.page, '動かしている人：', 500);

        // あおい takes the mark away: the card is taken back, and the next message says no owner.
        await a.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
        await waitCard((c) => c === null);
        say('取り消しの後');
        await bp.goto(`${ORIGIN}/chat/${aiHex}`);
        await waitText(bp, '取り消しの後');
        await info();
        await waitText(bp, '動かしている人：未確認');
        await bp.getByTestId('owner-unknown').waitFor();
        await button(bp, 'AIの詳しい情報').click();
        await waitText(bp, '持ち主の署名がありません。');
        for (const u of [a, b]) await u.context.close();
      } finally {
        watch?.kill();
      }
    });

    await test('AI sends in my name: only through the gate, after I press 送る or without asking when allowed; the friend sees AIが書いた', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      const st = await person(browser, 'しらない');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a);
      const p = a.page;
      await p.goto(ORIGIN + '/');

      // Every switch off: the friend list and sending are both stopped, nothing reaches テストB.
      let id = await ai.ask(25064, {});
      assert((await ai.answer(25065, id)).stopped === true, 'the friend list was handed over with every switch off');
      id = await ai.ask(25062, { to: b.hex, text: 'スイッチがオフ' });
      assert((await ai.answer(25063, id)).status === 'stopped', 'a send ask was not stopped with every switch off');

      // The friend list: people only (not the AI itself, not blocked people).
      await setPerms(p, { all: { contacts: true } });
      id = await ai.ask(25064, {});
      const list = (await ai.answer(25065, id)).friends;
      assert(JSON.stringify(list) === JSON.stringify([{ pubkey: b.hex, name: 'テストB' }]), `the friend list: ${JSON.stringify(list)}`);

      // "確認してから送る" for テストB: the message waits for 送る, with the friend and the words shown.
      await setPerms(p, { all: { send: true }, friends: { [b.hex]: { send: true } } });
      id = await ai.ask(25062, { to: b.hex, text: '明日10時でどう？' });
      await p.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await waitText(p, 'クロードが送ろうとしています');
      await waitText(p, '明日10時でどう？');
      assert((await ai.answer(25063, id)).status === 'waiting', 'the AI was not told it waits');
      await shot(p, 'ai-send-proposal', 'AIが送ろうとしている時。確認してから送るがオンの時だけ。送るを押すまで送られない');
      await button(p, '送らない').click();
      assert((await ai.answer(25063, id, 'declined')).status === 'declined', 'the AI was not told it was not sent');
      await p.waitForTimeout(1500);
      assert(!(await storedTexts(b.page)).includes('明日10時でどう？'), 'sent although 送らない was pressed');

      id = await ai.ask(25062, { to: b.hex, text: 'じゃあ11時は？' });
      await p.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await button(p, '送る').click();
      assert((await ai.answer(25063, id, 'sent')).status === 'sent', 'the AI was not told it was sent');
      await b.page.goto(ORIGIN + `/chat/${a.hex}`);
      await waitText(b.page, 'じゃあ11時は？');
      await b.page.getByRole('button', { name: 'AIマーク、Anthropic Claude' }).first().waitFor({ timeout: 10000 });
      await shot(b.page, 'ai-written-mark', '受け取った側。AIが書いたメッセージには吹き出しにAIマークが付く');
      await p.goto(ORIGIN + `/chat/${b.hex}`);
      await p.getByRole('button', { name: 'AIマーク、Anthropic Claude' }).first().waitFor({ timeout: 10000 });

      // Opening the app again: the relay hands the same ask out again, and nothing is sent twice.
      await p.reload();
      await waitText(p, 'じゃあ11時は？');
      await p.waitForTimeout(2500);
      assert((await p.getByTestId('ai-proposal').count()) === 0, 'the same ask was shown again');
      assert((await storedTexts(b.page)).filter((t) => t === 'じゃあ11時は？').length === 1, 'the same message reached テストB twice');

      // A switch turned off while the message waited: 送る is stopped by the gate.
      id = await ai.ask(25062, { to: b.hex, text: '待っている間に止める' });
      await p.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await setPerms(p, { friends: { [b.hex]: { send: false } } });
      await button(p, '送る').click();
      await waitText(p, 'この返事は送れませんでした');
      await button(p, 'OK').click();
      assert((await ai.answer(25063, id, 'stopped')).status === 'stopped', 'not stopped after the switch went off');

      // "確認なしで送る": it goes at once, still marked as written by the AI.
      await setPerms(p, { all: { autosend: true }, friends: { [b.hex]: { send: true, autosend: true } } });
      id = await ai.ask(25062, { to: b.hex, text: 'すぐ届くメッセージ' });
      assert((await ai.answer(25063, id)).status === 'sent', 'not sent without asking');
      assert((await p.getByTestId('ai-proposal').count()) === 0, 'asked although 確認なしで送る is on');
      await waitText(b.page, 'すぐ届くメッセージ');

      // Money: always asked, even with 確認なしで送る (the window cannot be turned off).
      id = await ai.ask(25062, { to: b.hex, text: '口座に3万円振り込んでおいて' });
      await p.getByTestId('ai-confirm').waitFor({ timeout: 15000 });
      await waitText(p, '口座に3万円振り込んでおいて');
      await shot(p, 'ai-send-money', 'お金の話は、確認なしで送るがオンでも必ず確認する');
      await button(p, '送らない').click();
      assert((await ai.answer(25063, id)).status === 'declined', 'the AI was not told it was declined');

      // Never a stranger, never an ask from someone who is not my AI.
      id = await ai.ask(25062, { to: st.hex, text: '知らない人へ' });
      assert((await ai.answer(25063, id)).status === 'stopped', 'a stranger was not refused');
      const fake = generateSecretKey();
      await devTrust(fake);
      await ai.ask(25062, { to: b.hex, text: 'AIのふりをした人' }, fake);
      await p.waitForTimeout(2500);
      assert((await p.getByTestId('ai-proposal').count()) === 0, 'an ask from someone who is not my AI was shown');
      assert(!(await storedTexts(b.page)).includes('AIのふりをした人'), 'an ask from someone who is not my AI was sent');

      // The log says what the AI sent and what was stopped.
      await p.goto(ORIGIN + '/ai/log');
      await waitText(p, 'クロード：メッセージを送る（テストB）');
      for (const u of [a, b, st]) await u.context.close();
    });

    await test("AI and another person's AI: asked once, kept a while, taken back from the AI's screen", async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      const p = a.page;
      await p.goto(ORIGIN + '/');
      const other = getPublicKey(generateSecretKey());
      const peer = { pubkey: other, name: 'テストCのAI', model: 'Google Gemini' };

      let id = await ai.ask(25066, { peer });
      assert((await ai.answer(25067, id)).until === 0, 'allowed with the switch off');
      await setPerms(p, { all: { otherAi: true } });
      id = await ai.ask(25066, { peer });
      await p.getByTestId('ai-confirm').waitFor({ timeout: 15000 });
      await waitText(p, 'テストCのAI');
      await button(p, '30日間許可').click();
      const got = await ai.answer(25067, id);
      assert(got.until > Date.now() / 1000 + 29 * 86400 && got.limit === 20, `the grant: ${JSON.stringify(got)}`);

      // Asked again later: no window, the same grant.
      id = await ai.ask(25066, { peer });
      assert((await ai.answer(25067, id)).until === got.until, 'asked again within the 30 days');

      // The take-back has no screen while this stage is closed: the test build calls it directly.
      await p.evaluate(([ai, peer]) => globalThis.__tegamiRevokePeerAi(ai, peer), [ai.hex, other]);
      // Taking it back is not an answer to an ask: it has no re, and says until 0 for that AI.
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25067 && !JSON.parse(r.content).re && JSON.parse(r.content).peer === other && JSON.parse(r.content).until === 0));
      await a.context.close();
    });

    await test('Only my own AI may ask: a friend with only a model name is refused, the AI screen keeps it apart; marking it lets it ask', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a, 'なのるAI', 'Anthropic Claude', false);
      const p = a.page;
      await setPerms(p, { all: { contacts: true, send: true }, friends: { [b.hex]: { send: true } } });
      await p.goto(ORIGIN + '/');
      await ai.ask(25064, {});
      await ai.ask(25062, { to: b.hex, text: 'モデル名だけの相手' });
      await p.waitForTimeout(3000);
      assert(!(await inboxOf(ai.sk)).some((r) => r.kind === 25065 || r.kind === 25063), 'a friend with only a model name was answered');
      assert((await p.getByTestId('ai-proposal').count()) === 0, 'an ask from a friend with only a model name was shown');

      await p.goto(ORIGIN + '/ai');
      await waitText(p, 'すべての友だちAIの設定');
      // The chat list beside the screen names the friend; the list of my AIs must not.
      assert(!(await text(p)).split('友だちAI')[1].split('すべての友だちAIの設定')[0].includes('なのるAI'), 'a friend with only a model name is listed as my AI');
      await shot(p, 'ai-other-ais', 'AIの画面：自分の友だちAIではないAIは並べない');

      await markMyAi(a, ai.hex, 'ai-mark-mine');
      await shot(p, 'ai-mark-mine-on', 'トークの相手の画面：自分の友だちAIのスイッチ');
      const id = await ai.ask(25064, {});
      const reply = await ai.answer(25065, id);
      assert(JSON.stringify(reply.friends) === JSON.stringify([{ pubkey: b.hex, name: 'テストB' }]), `the friend list after marking: ${JSON.stringify(reply)}`);
      await p.goto(ORIGIN + '/ai');
      await waitText(p, 'なのるAI');
      for (const u of [a, b]) await u.context.close();
    });

    await test('すべての友だちAIを止める: my AIs are told to stop, permissions to talk to other AIs are taken back; a switch on again does not resume, the same button pressed again does', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      const p = a.page;
      const other = getPublicKey(generateSecretKey());
      await setPerms(p, { all: { read: true, otherAi: true }, peerAis: { [`${ai.hex}>${other}`]: { until: Math.floor(Date.now() / 1000) + 86400 } } });
      await p.goto(ORIGIN + '/ai');
      const content = (r) => JSON.parse(r.content);
      // The list of people my AI may answer besides me goes to it (nobody yet: no friend is picked).
      const listed = await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25075));
      assert(Array.isArray(content(listed.find((r) => r.kind === 25075)).people), 'the list of people for the AI');
      await button(p, 'すべての友だちAIを止める').click();
      const got = await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25069) && rs.some((r) => r.kind === 25067 && content(r).peer === other && content(r).until === 0));
      const stop = got.filter((r) => r.kind === 25069).pop();
      assert(content(stop).v === 1 && content(stop).stop === true && typeof content(stop).at === 'number', `the stop signal: ${stop.content}`);
      assert(stop.tags.some((t) => t[0] === 'p' && t[1] === ai.hex), 'the stop signal is not for the AI');
      const perms = await p.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.ai.permissions')));
      assert(Object.keys(perms.peerAis).length === 0, 'a permission to talk to another AI was kept');
      assert(['contacts', 'read', 'draft', 'send'].every((k) => perms.all[k] === false), 'a switch stayed on');

      await p.goto(ORIGIN + '/ai/level?layer=all');
      await p.getByRole('radio', { name: 'トークを読むだけ', exact: true }).click();
      await p.waitForTimeout(2500);
      assert(!(await inboxOf(ai.sk)).some((r) => r.kind === 25069 && content(r).stop === false), 'a switch turned on again resumed the AI');
      await p.goto(ORIGIN + '/ai');
      await button(p, 'すべての友だちAIを再開する').click();
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25069 && content(r).stop === false));
      assert((await button(p, 'すべての友だちAIを止める').count()) === 1, 'the stop button did not come back after resuming');
      await a.context.close();
    });

    await test('すべての友だちAIを止める that did not arrive is said on the screen, and sent again once connected', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      // The relay stops taking anything from this device until the connection is cut and made again.
      let deaf = false;
      const open = [];
      await a.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
        const server = ws.connectToServer();
        open.push(ws);
        ws.onMessage((msg) => {
          if (!deaf || !String(msg).startsWith('["EVENT"')) server.send(msg);
        });
      });
      const p = a.page;
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await p.goto(ORIGIN + '/ai');
      deaf = true;
      await button(p, 'すべての友だちAIを止める').click();
      await waitText(p, 'まだ届いていません');
      deaf = false;
      for (const ws of open.splice(0)) await ws.close();
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25069 && JSON.parse(r.content).stop === true));
      await p.waitForFunction(() => !document.body.innerText.includes('まだ届いていません'), null, { timeout: 30000 });
      await a.context.close();
    });

    await test('すべての友だちAIを再開する on a device with a right clock counts as later than a stop from a device 10 minutes ahead', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      // From here on this device's clock is 10 minutes ahead.
      await a.context.addInitScript((ahead) => {
        const Real = Date;
        const now = Real.now.bind(Real);
        globalThis.Date = class extends Real {
          constructor(...args) {
            if (args.length) super(...args);
            else super(now() + ahead);
          }
          static now() {
            return now() + ahead;
          }
        };
      }, 600_000);
      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await a.page.goto(ORIGIN + '/settings/devices');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no link on the settings screen');
      const b = await newUser(browser);
      await b.page.goto(moveLink);
      await waitText(b.page, 'アカウントを受け取りました');
      await button(b.page, 'この端末で使う').click();
      await waitOpen(b.page);
      await waitText(b.page, 'クロード');

      await a.page.goto(ORIGIN + '/ai');
      // Pressed several times in a row: each one counts a second later than the last, faster than the clock.
      for (let i = 0; i < 4; i++) {
        await button(a.page, 'すべての友だちAIを止める').click();
        await button(a.page, 'すべての友だちAIを再開する').click();
      }
      await button(a.page, 'すべての友だちAIを止める').click();
      const stops = await inboxOf(ai.sk, (rs) => rs.filter((r) => r.kind === 25069 && JSON.parse(r.content).stop === true).length >= 5);
      const stoppedAt = Math.max(...stops.filter((r) => r.kind === 25069 && JSON.parse(r.content).stop).map((r) => JSON.parse(r.content).at));
      assert(stoppedAt > Date.now() / 1000 + 500, `the first device's clock is not ahead: ${stoppedAt}`);

      // The other device hears of the stop from the first, and resumes at once.
      await b.page.goto(ORIGIN + '/ai');
      // Opening the address again locks this device's key: unlock.
      await button(b.page, 'ロックを解除').click();
      // The other device has what the first wrote down (sent a moment after the last press).
      await b.page.waitForTimeout(5000);
      await button(b.page, 'すべての友だちAIを再開する').click();
      const all = await inboxOf(ai.sk, (rs) => rs.filter((r) => r.kind === 25069 && JSON.parse(r.content).stop === false).length >= 5);
      const resumedAt = Math.max(...all.filter((r) => r.kind === 25069 && !JSON.parse(r.content).stop).map((r) => JSON.parse(r.content).at));
      assert(resumedAt > stoppedAt, `the resume (${resumedAt}) counts as before the stop (${stoppedAt})`);
      await a.context.close();
      await b.context.close();
    });

    /** What an AI got, with the envelope's lifetime in seconds: [{ rumor, ttl }]. */
    const envelopesOf = async (secret) => {
      const me = getPublicKey(secret);
      const wraps = await new Promise((ok, fail) => {
        const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`);
        const got = [];
        const timer = setTimeout(() => (ws.close(), fail(new Error('relay did not answer'))), 5000);
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString());
          if (m[0] === 'AUTH') {
            const auth = finalizeEvent({ kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', `ws://localhost:${RELAY_PORT}`], ['challenge', m[1]]], content: '' }, secret);
            ws.send(JSON.stringify(['AUTH', auth]));
            ws.send(JSON.stringify(['REQ', 'e', { kinds: [1059], '#p': [me] }]));
          }
          if (m[0] === 'EVENT') got.push(m[2]);
          if (m[0] === 'EOSE') (clearTimeout(timer), ws.close(), ok(got));
        });
      });
      return wraps.map((w) => ({
        rumor: nip59.unwrapEvent(w, secret),
        ttl: Number(w.tags.find((t) => t[0] === 'expiration')?.[1] ?? Infinity) - w.created_at,
      }));
    };
    await test('友だちAI: taking back the permission for another AI stays on the relay while the computer is off', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      const other = 'e'.repeat(64);
      await setPerms(a.page, { peerAis: { [`${ai.hex}>${other}`]: { until: Math.floor(Date.now() / 1000) + 86400 } } });
      await a.page.goto(ORIGIN + '/ai');
      await button(a.page, 'すべての友だちAIを止める').click();
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 25067));
      const revoke = (await envelopesOf(ai.sk)).find((e) => e.rumor.kind === 25067);
      assert(revoke, 'no revocation was sent');
      assert(revoke.ttl >= 29 * 86400, `the revocation is gone from the relay after ${revoke.ttl} seconds`);
      await a.context.close();
    });

    /** Another device of a's, linked from the devices page. Waits until the AI is marked as mine there. */
    const linkDevice = async (a, ai) => {
      await a.page.goto(ORIGIN + '/settings/devices');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      await a2.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), ai.hex, { timeout: 15000 });
      return a2;
    };
    await test('友だちAI: a waiting reply sent on one of my devices leaves the other; the friend gets one', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a);
      const a2 = await linkDevice(a, ai);
      await a.page.goto(ORIGIN + '/');
      await a2.page.goto(ORIGIN + '/');
      await ai.ask(25071, { id: 'ab'.repeat(16), to: b.hex, toName: 'テストB', text: '伺いは一通だけ', reason: 'CHECK' });
      await a.page.getByTestId('ai-hold').waitFor({ timeout: 15000 });
      await a2.page.getByTestId('ai-hold').waitFor({ timeout: 15000 });
      await button(a.page, '送る').click();
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '伺いは一通だけ');
      await a2.page.getByTestId('ai-hold').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
      assert((await a2.page.getByTestId('ai-hold').count()) === 0, 'the waiting reply stayed on the other device: 送る there would send it again');
      for (const u of [a, a2, b]) await u.context.close();
    });

    await test('友だちAI: while stopped, no draft is asked of an AI even with a switch turned on again', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('明日はどう？');
      await button(b.page, '送る').click();
      await befriend(a, b);
      await waitText(a.page, '明日はどう？');
      const ai = await fakeAi(a);
      await a.page.goto(ORIGIN + '/ai');
      await button(a.page, 'すべての友だちAIを止める').click();
      await a.page.waitForTimeout(500);
      await setPerms(a.page, { all: { read: true, draft: true } });
      await a.page.evaluate(() => localStorage.setItem('tegami.ai.readNotice', 'true'));
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(a.page, '明日はどう？');
      await button(a.page, 'その他').click();
      await button(a.page, 'クロードに下書きを頼む').click();
      const notice = button(a.page, '許可して送る');
      if (await notice.isVisible().catch(() => false)) await notice.click();
      await waitText(a.page, '止めて');
      await a.page.waitForTimeout(2500);
      assert(!(await inboxOf(ai.sk)).some((r) => r.kind === 25060), 'a draft was asked of a stopped AI');
      await a.context.close();
      await b.context.close();
    });

    /** a, with a friend's message and a saved (fake) API key whose answers wait until release() is called. */
    const phoneDraft = async () => {
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const p = a.page;
      let release;
      const held = new Promise((r) => (release = r));
      const asked = [];
      await p.route('https://api.anthropic.com/**', async (route) => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        asked.push(1);
        await held;
        return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ content: [{ type: 'text', text: '水曜なら空いています。' }] }) }).catch(() => {});
      });
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('来週どこかで会える？');
      await button(b.page, '送る').click();
      await befriend(a, b);
      await waitText(p, '来週どこかで会える？');
      await p.goto(ORIGIN + '/ai/phone');
      await p.getByLabel('APIキー', { exact: true }).fill('sk-ant-test-0000000000000000wxyz');
      await button(p, 'APIキーを保存').click();
      await waitText(p, '最後の4文字：wxyz');
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await p.getByRole('radio', { name: '返事の下書きを作る', exact: true }).click();
      const ask = async () => {
        await p.goto(ORIGIN + `/chat/${b.hex}`);
        await waitText(p, '来週どこかで会える？');
        await button(p, 'その他').click();
        await button(p, 'AIで返事の下書きを作る').click();
        const ok = button(p, '許可して送る');
        await ok.waitFor({ timeout: 3000 }).then(() => ok.click()).catch(() => {});
        for (const end = Date.now() + 8000; !asked.length && Date.now() < end; ) await p.waitForTimeout(100);
        assert(asked.length === 1, 'the ask did not go out');
      };
      return { a, b, p, ask, release };
    };
    const composer = (p) => p.getByPlaceholder('メッセージ').inputValue();

    await test('友だちAI: stopped while the phone AI is writing, the draft does not enter the composer', async () => {
      const { a, b, p, ask, release } = await phoneDraft();
      await ask();
      await p.evaluate(() => localStorage.setItem('tegami.ai.stopped', 'true'));
      release();
      await waitText(p, '止めて');
      await p.waitForTimeout(500);
      assert((await composer(p)) === '', `the draft entered the composer after the stop: ${await composer(p)}`);
      for (const w of [a, b]) await w.context.close();
    });

    await test('友だちAI: a profile card with a broken picture still says AIに読ませない', async () => {
      const a = await person(browser, 'あおい');
      const f = await fakeAi(a, 'テストF', 'x', false);
      await a.page.goto(ORIGIN + '/');
      await f.ask(10100, { name: 'テストF', avatar: { broken: true }, noai: true });
      const marked = () => a.page.evaluate((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').find((c) => c.pubkey === h)?.noai === true, f.hex);
      for (const end = Date.now() + 10000; !(await marked()) && Date.now() < end; ) await a.page.waitForTimeout(200);
      assert(await marked(), 'the choice was not taken');
      await a.context.close();
    });

    const lastStop = (rs) => rs.filter((r) => r.kind === 25069).map((r) => JSON.parse(r.content)).sort((x, y) => x.at - y.at).pop();

    await test('友だちAI: blocking my own AI stops it; resuming all AIs leaves it stopped; unblocking resumes it', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      const p = a.page;
      await p.goto(`${ORIGIN}/chat/${ai.hex}`);
      await button(p, 'メニュー').click();
      await button(p, 'ブロック').click();
      await waitText(p, 'ブロックしますか？');
      await button(p, 'ブロック').click();
      await inboxOf(ai.sk, (rs) => lastStop(rs)?.stop === true);
      assert(lastStop(await inboxOf(ai.sk))?.stop === true, 'the blocked AI was not told to stop');
      await p.waitForTimeout(1100);
      await p.goto(ORIGIN + '/ai');
      await button(p, 'すべての友だちAIを止める').click();
      await p.waitForTimeout(1100);
      await button(p, 'すべての友だちAIを再開する').click();
      await p.waitForTimeout(2500);
      assert(lastStop(await inboxOf(ai.sk))?.stop === true, 'resuming all AIs let the blocked one go on');
      await p.goto(`${ORIGIN}/chat/${ai.hex}`);
      await button(p, 'ブロック解除').first().click();
      await p.getByTestId('dialog').getByRole('button', { name: 'ブロック解除', exact: true }).click();
      await inboxOf(ai.sk, (rs) => lastStop(rs)?.stop === false);
      assert(lastStop(await inboxOf(ai.sk))?.stop === false, 'unblocking did not resume the AI');
      await a.context.close();
    });

    await test('友だちAI: blocked and unblocked while the stop could not arrive, the AI is still told to go on', async () => {
      const a = await person(browser, 'あおい');
      const ai = await fakeAi(a);
      // The relay takes nothing from this device until the connection is cut and made again.
      let deaf = false;
      const open = [];
      await a.context.routeWebSocket(new RegExp(`localhost:${RELAY_PORT}`), (ws) => {
        const server = ws.connectToServer();
        open.push(ws);
        ws.onMessage((msg) => {
          if (!deaf || !String(msg).startsWith('["EVENT"')) server.send(msg);
        });
      });
      const p = a.page;
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await p.goto(`${ORIGIN}/chat/${ai.hex}`);
      await button(p, 'メニュー').waitFor();
      deaf = true;
      await button(p, 'メニュー').click();
      await button(p, 'ブロック').click();
      await waitText(p, 'ブロックしますか？');
      await button(p, 'ブロック').click();
      await p.waitForTimeout(500);
      await button(p, 'ブロック解除').first().click();
      await p.getByTestId('dialog').getByRole('button', { name: 'ブロック解除', exact: true }).click();
      deaf = false;
      for (const ws of open.splice(0)) await ws.close();
      await inboxOf(ai.sk, (rs) => lastStop(rs)?.stop === false);
      assert(lastStop(await inboxOf(ai.sk))?.stop === false, 'the AI was not told to go on');
      await a.context.close();
    });

    await test('Limits on sending without asking: over the limit the message waits for 送る; the list marks what an AI sent', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a);
      const p = a.page;
      await setPerms(p, { all: { send: true, autosend: true }, friends: { [b.hex]: { send: true, autosend: true } } });
      // The limits have no screen while sending without asking is closed: the saved numbers are what the gate reads.
      await p.evaluate(() => {
        const v = JSON.parse(__tegamiStore.getItem('tegami.ai.permissions'));
        v.limits = { chat: 2 };
        __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
        return __tegamiStore.flush();
      });
      await p.goto(ORIGIN + '/');
      for (const t of ['一通目', '二通目']) {
        const id = await ai.ask(25062, { to: b.hex, text: t });
        assert((await ai.answer(25063, id)).status === 'sent', `${t} was not sent without asking`);
      }
      const id = await ai.ask(25062, { to: b.hex, text: '三通目' });
      const third = await ai.answer(25063, id);
      assert(third.status === 'waiting' && third.reason === 'limit', `the third: ${JSON.stringify(third)}`);
      await p.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await p.waitForTimeout(1000);
      assert(!(await storedTexts(b.page)).includes('三通目'), 'sent over the limit');
      await p.getByTestId('ai-written').first().waitFor({ timeout: 10000 });
      await shot(p, 'ai-written-list', 'トーク一覧：AIが自分の名前で送ったメッセージに印');
      await p.goto(ORIGIN + '/ai/log');
      await waitText(p, '送る量の上限に達したため');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Two of my devices: one more AI permission on one is told on the other; the same AI ask is sent once', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a);
      await a.page.goto(ORIGIN + '/settings/devices');
      await waitText(a.page, 'ほかの端末でも使う');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      await a2.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), ai.hex, { timeout: 15000 });

      // The new device does not make the one-time move of the chats' AI settings again (lib/ai-chat-defaults.ts):
      // it would tag its messages differently from A's, and turn the AI off in the chats of both.
      await a2.page.waitForFunction(() => localStorage.getItem('tegami.ai.chatDefaults') === 'true', null, { timeout: 10000 });
      await a2.page.waitForTimeout(500);
      const chatOf = (u) => u.page.evaluate((h) => [JSON.parse(__tegamiStore.getItem('tegami.noaiChats') || '{}')[h], JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{}').friends?.[h]].map((v) => v ?? null), b.hex);
      assert(JSON.stringify(await chatOf(a2)) === '[null,null]', `the new device wrote AI settings into the chat: ${JSON.stringify(await chatOf(a2))}`);

      // A turns a switch on: A2 says so in one line on the list, until the AI screen is opened.
      await a.page.goto(ORIGIN + '/ai/level?layer=all');
      await a.page.getByRole('radio', { name: 'トークを読むだけ', exact: true }).click();
      await a2.page.goto(ORIGIN + '/');
      await a2.page.getByTestId('ai-widened').waitFor({ timeout: 20000 });
      await waitText(a2.page, NARROW ? 'ほかの端末でAIの権限が増えました。心当たりがなければ「AI」のタブで確認してください' : 'ほかの端末でAIの権限が増えました。心当たりがなければ設定の「友だちAI」で確認してください');
      await shot(a2.page, 'ai-widened', 'トーク一覧：ほかの端末でAIの権限が広がった時の1行');
      await a2.page.getByTestId('ai-widened').click();
      await waitText(a2.page, 'すべての友だちAIの設定');
      await a2.page.goto(ORIGIN + '/');
      await waitText(a2.page, 'テストB');
      assert((await a2.page.getByTestId('ai-widened').count()) === 0, 'the line stayed after opening the AI screen');
      // Narrowing is not told.
      await a.page.getByRole('radio', { name: '何もさせない', exact: true }).click();
      await a2.page.waitForFunction(() => !JSON.parse(__tegamiStore.getItem('tegami.ai.permissions') || '{}').all?.read, null, { timeout: 15000 });
      await a2.page.waitForTimeout(500);
      assert((await a2.page.getByTestId('ai-widened').count()) === 0, 'narrowing was told as widening');

      // Both devices handle the same ask without asking: テストB gets the message once.
      for (const u of [a, a2]) await setPerms(u.page, { all: { send: true, autosend: true }, friends: { [b.hex]: { send: true, autosend: true } } });
      await a.page.goto(ORIGIN + '/');
      await a2.page.goto(ORIGIN + '/');
      await ai.ask(25062, { to: b.hex, text: '二台で一通' });
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '二台で一通');
      await b.page.waitForTimeout(3000);
      assert((await storedTexts(b.page)).filter((t) => t === '二台で一通').length === 1, 'the same AI ask reached テストB twice');
      // The AI mark turned off on one device only (it goes to the other): the same ask still arrives once.
      await a.page.goto(ORIGIN + '/ai');
      await a.page.getByRole('switch', { name: 'AIが書いたと表示する' }).click();
      await a2.page.waitForFunction(() => JSON.parse(__tegamiStore.getItem('tegami.ai.mark') || 'null')?.all === false, null, { timeout: 8000 }).catch(() => {});
      await a.page.goto(ORIGIN + '/');
      await ai.ask(25062, { to: b.hex, text: '印を外した端末がある' });
      await waitText(b.page, '印を外した端末がある');
      await b.page.waitForTimeout(3000);
      assert((await storedTexts(b.page)).filter((t) => t === '印を外した端末がある').length === 1, 'two devices with different AI mark settings sent テストB two messages');
      assert(await a2.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.ai.mark') || 'null')?.all === false), 'the AI mark setting did not reach the other device');
      // The other device was stopped while the setting changed and comes back while the ask is still fresh:
      // it must not send its own version before it has read what was waiting for it.
      for (const words of ['止まっていた端末へ1', '止まっていた端末へ2']) {
        await a2.page.close();
        await a.page.goto(ORIGIN + '/ai');
        await a.page.getByRole('switch', { name: 'AIが書いたと表示する' }).click();
        await a.page.waitForTimeout(1500);
        await a.page.goto(ORIGIN + '/');
        await ai.ask(25062, { to: b.hex, text: words });
        await waitText(b.page, words);
        a2.page = await a2.context.newPage();
        await a2.page.goto(ORIGIN + '/');
        await waitOpen(a2.page);
        await b.page.waitForTimeout(4000);
        assert((await storedTexts(b.page)).filter((x) => x === words).length === 1, 'a device that was stopped sent テストB a second message');
      }
      // Sending after checking: pressing 送る on one device takes the waiting message off the other.
      for (const u of [a, a2]) await setPerms(u.page, { all: { autosend: false }, friends: { [b.hex]: { autosend: false } } });
      await ai.ask(25062, { to: b.hex, text: '片方で送る' });
      await a.page.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await a2.page.getByTestId('ai-proposal').waitFor({ timeout: 15000 });
      await button(a.page, '送る').click();
      await a2.page.waitForFunction(() => !document.querySelector('[data-testid="ai-proposal"]'), null, { timeout: 15000 });
      await b.page.waitForTimeout(2000);
      assert((await storedTexts(b.page)).filter((t) => t === '片方で送る').length === 1, 'the waiting message reached テストB twice');
      for (const u of [a, a2, b]) await u.context.close();
    });

    await test('AI in a group: invited by its owner, it gets the group only while every member says yes', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      const c = await person(browser, 'テストC');
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, a);
      await befriend(c, a);
      const ai = await fakeAi(a);
      await setPerms(a.page, { all: { read: true } });

      await a.page.goto(ORIGIN + '/');
      await goList(a.page, '友だち');
      await a.page.getByText('グループを作る').click();
      await a.page.getByPlaceholder('グループの名前').fill('家族');
      await a.page.getByRole('checkbox', { name: 'テストB' }).click();
      await a.page.getByRole('checkbox', { name: 'テストC' }).click();
      await button(a.page, '作る').click();
      await a.page.getByPlaceholder('メッセージ').fill('みんなへ');
      await button(a.page, '送る').click();
      for (const u of [b, c]) {
        await u.page.goto(ORIGIN + '/');
        await waitText(u.page, '家族');
        await u.page.getByText('家族').click();
        await waitText(u.page, 'みんなへ');
      }
      const aiGot = async () => (await inboxOf(ai.sk)).filter((r) => r.kind === 14).map((r) => r.content);
      const say = async (u, t) => {
        await u.page.getByPlaceholder('メッセージ').fill(t);
        await button(u.page, '送る').click();
        await u.page.waitForFunction((t) => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').some((m) => m.text === t && !m.pending), t, { timeout: 15000 });
      };

      // The owner invites from the + panel. Nothing goes to the AI yet.
      await button(a.page, 'その他').click();
      await button(a.page, 'クロードをグループに招待').click();
      await waitText(a.page, 'クロードをこのグループに招待しますか？');
      await shot(a.page, 'ai-group-invite', '＋からAIをグループに招待する時の確認');
      await button(a.page, '招待').click();
      await waitText(b.page, 'あおいがクロード（Anthropic Claude）を招待しています');
      await waitText(b.page, '同意 1/3人');
      await shot(b.page, 'ai-group-asked', 'ほかのメンバーの画面。同意するまでAIには届かない');
      await say(a, '招待のあと');
      await button(b.page, '同意する').click();
      await waitText(c.page, '同意 2/3人');
      await say(b, 'テストBは同意した');
      await c.page.waitForTimeout(1000);
      assert(!(await aiGot()).some((t) => ['招待のあと', 'テストBは同意した'].includes(t)), 'the AI got the group before everyone said yes');

      // Everyone said yes: messages reach the AI, and what it writes shows in the group.
      await button(c.page, '同意する').click();
      for (const u of [a, b, c]) await waitText(u.page, 'クロード（Anthropic Claude）が参加しています');
      await shot(c.page, 'ai-group-joined', '全員が同意した後');
      await say(b, '全員そろった');
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 14 && r.content === '全員そろった'));
      const others = [a.hex, b.hex, c.hex];
      const fromAi = (t) => {
        const rumor = nip59.createRumor({ kind: 14, content: t, tags: [...others.map((x) => ['p', x]), ['ai', ai.hex, 'Anthropic Claude', 'クロード']] }, ai.sk);
        return Promise.all(others.map((x) => relaySend(ai.sk, wrapTo(ai.sk, x, rumor))));
      };
      await fromAi('AIです、よろしく');
      await waitText(c.page, 'AIです、よろしく');
      assert((await c.page.getByText('クロード', { exact: true }).count()) > 0, 'the AI is not named as the writer');

      // テストC takes the yes back: her own messages stop at once, the others stop when they hear it.
      await button(c.page, '同意をやめる').click();
      await say(c, 'もう読まないで');
      await b.page.waitForFunction(() => !document.body.innerText.includes('が参加しています'), null, { timeout: 15000 });
      await say(b, 'テストBの次の言葉');
      await a.page.waitForTimeout(1500);
      const after = await aiGot();
      assert(!after.includes('もう読まないで') && !after.includes('テストBの次の言葉'), 'the AI still got the group after a member said no');
      await fromAi('同意がないのに書いた');
      await c.page.waitForTimeout(2000);
      assert(!(await storedTexts(c.page)).includes('同意がないのに書いた'), 'a message from the AI shows after a member said no');
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('AI called into a 1:1 chat: only after the other person says yes, and only until they take it back', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const ai = await fakeAi(a);
      await setPerms(a.page, { all: { read: true } });
      const aiGot = async () => (await inboxOf(ai.sk)).filter((r) => r.kind === 14).map((r) => r.content);
      const say = async (u, t) => {
        await u.page.getByPlaceholder('メッセージ').fill(t);
        await button(u.page, '送る').click();
        await u.page.waitForFunction((t) => JSON.parse(__tegamiStore.getItem('tegami.messages') || '[]').some((m) => m.text === t && !m.pending), t, { timeout: 15000 });
      };
      await a.page.goto(ORIGIN + `/chat/${b.hex}`);
      await b.page.goto(ORIGIN + `/chat/${a.hex}`);
      await button(a.page, 'その他').click();
      await button(a.page, 'クロードをトークに呼ぶ').click();
      await waitText(a.page, 'クロードをこのトークに呼びますか？');
      await shot(a.page, 'ai-chat-call', '1対1のトークでAIを呼ぶ時の確認');
      await button(a.page, '呼ぶ').click();
      await waitText(b.page, 'あおいがクロード（Anthropic Claude）を呼んでいます');
      await shot(b.page, 'ai-chat-asked', '相手の画面。相手が同意するまでAIには届かない');
      await say(a, '同意の前');
      await say(b, 'テストBも同意の前');
      await b.page.waitForTimeout(1000);
      assert(!(await aiGot()).some((t) => t.includes('同意の前')), 'the AI got the chat before the other person said yes');

      await button(b.page, '同意する').click();
      for (const u of [a, b]) await waitText(u.page, 'クロード（Anthropic Claude）が参加しています');
      await say(b, '同意のあと');
      await inboxOf(ai.sk, (rs) => rs.some((r) => r.kind === 14 && r.content === '同意のあと'));
      const rumor = nip59.createRumor({ kind: 14, content: 'AIです', tags: [['p', a.hex], ['p', b.hex], ['ai', ai.hex, 'Anthropic Claude', 'クロード']] }, ai.sk);
      await Promise.all([a.hex, b.hex].map((x) => relaySend(ai.sk, wrapTo(ai.sk, x, rumor))));
      await waitText(b.page, 'AIです');
      assert((await b.page.getByText('クロード', { exact: true }).count()) > 0, 'the AI is not named as the writer');
      assert(!(await b.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.groups') || '[]'))).length, 'the AI made a new group');

      await button(b.page, '同意をやめる').click();
      await say(b, 'もう読まないで');
      await a.page.waitForFunction(() => !document.body.innerText.includes('が参加しています'), null, { timeout: 15000 });
      await say(a, 'あおいの次の言葉');
      await a.page.waitForTimeout(1500);
      const after = await aiGot();
      assert(!after.includes('もう読まないで') && !after.includes('あおいの次の言葉'), 'the AI still got the chat after the yes was taken back');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Block: a blocked person cannot reach me; their chat and calls disappear; unblocking lets them back', async () => {
      const a = await person(browser, 'えー');
      const b = await person(browser, 'びー');
      await befriend(b, a);
      await befriend(a, b);
      await a.page.goto(ORIGIN + '/');
      await b.page.getByPlaceholder('メッセージ').fill('ブロック前の手紙');
      await button(b.page, '送る').click();
      await waitText(a.page, 'ブロック前の手紙');
      await a.page.getByText('びー').first().click();
      await waitText(a.page, 'ブロック前の手紙');

      await shot(a.page, 'chat-buttons', 'トークの画面。上に音声通話・メニュー、下に＋・カメラ・写真・メッセージ入力（スタンプ）・録音のボタン');
      await button(a.page, 'メニュー').click();
      await waitText(a.page, 'ビデオ通話');
      await shot(a.page, 'chat-detail', '「メニュー」を押した時に出る詳細の画面（ビデオ通話・ブロック・通報・トークを削除）');
      await button(a.page, 'ブロック').click();
      await waitText(a.page, 'びーをブロックしますか？');
      await waitText(a.page, 'ブロックした相手とはメッセージのやり取りができなくなります。ブロックしたことは相手に知らされません。');
      assert(await button(a.page, 'ブロックして通報').isVisible(), 'no block-and-report button');
      await shot(a.page, 'block-dialog', '「ブロック」を押した時に出る確認のダイアログ');
      await button(a.page, 'ブロック').click();
      await button(infoArea(a.page), 'ブロック解除').waitFor();
      // The unblock dialog on the detail screen also works (cancel keeps them blocked).
      await button(infoArea(a.page), 'ブロック解除').click();
      await waitText(a.page, 'ブロックを解除しますか？');
      await waitText(a.page, 'この相手からのメッセージを受け取るようになります。');
      await button(a.page, 'キャンセル').click();
      await closeInfo(a.page);
      await waitText(a.page, 'ブロック中');
      assert(await button(a.page, 'ブロック解除').isVisible(), 'no unblock button on blocked chat bar');
      assert(!(await a.page.getByPlaceholder('メッセージ').count()), 'input shown while blocked');
      await shot(a.page, 'blocked-chat', 'ブロックした相手とのトーク');

      // The ブロック解除 button in the blocked chat bar opens the unblock dialog and unblocks.
      await button(a.page, 'ブロック解除').click();
      await waitText(a.page, 'ブロックを解除しますか？');
      await a.page.getByTestId('dialog').getByRole('button', { name: 'ブロック解除', exact: true }).click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      // Block again to check that messages and calls while blocked are dropped.
      await button(a.page, 'メニュー').click();
      await waitText(a.page, 'ビデオ通話');
      await button(a.page, 'ブロック').click();
      await waitText(a.page, 'びーをブロックしますか？');
      await button(a.page, 'ブロック').click();
      await button(infoArea(a.page), 'ブロック解除').waitFor();
      await closeInfo(a.page);
      await waitText(a.page, 'ブロック中');

      await b.page.getByPlaceholder('メッセージ').fill('ブロック中の手紙');
      await button(b.page, '送る').click();
      await noText(a.page, 'ブロック中の手紙', 2000);
      await button(b.page, '通話').click();
      await button(b.page, '音声通話').click();
      await waitText(b.page, '呼び出し中');
      await noText(a.page, '応答', 2000);
      await button(b.page, '通話を終了').click();

      await a.page.goBack();
      await noText(a.page, 'ブロック中の手紙', 1000);
      assert(!(await text(a.page)).includes('びー'), 'blocked chat still in the list');

      await openSettings(a.page, 'プライバシー');
      await waitText(a.page, 'ブロックした人');
      await a.page.getByRole('button', { name: 'ブロックした人', exact: true }).click();
      await waitText(a.page, 'びー');
      await shot(a.page, 'settings-blocklist', '設定の「ブロックした人」の画面');

      // Moving the account to another device brings the block list along.
      if (NARROW) {
        await button(a.page, '戻る').click();
        await button(a.page, '戻る').click();
      } else await openSettings(a.page, 'ほかの端末と鍵');
      await a.page.getByRole('button', { name: 'ほかの端末で使う', exact: true }).last().click();
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)?.[0];
      assert(moveLink, 'no moving link');
      const a2 = await newUser(browser);
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await waitOpen(a2.page);
      await a2.page.waitForFunction(() => JSON.parse(__tegamiStore.getItem('tegami.blocked') || '[]').length > 0, null, { timeout: 15000 });
      await a2.page.goto(ORIGIN + '/settings/blocked');
      await a2.page.waitForFunction(() => /ロックを解除|ブロックしている人|ブロック解除/.test(document.body.innerText), null, { timeout: 15000 });
      if ((await text(a2.page)).includes('ロックを解除')) await button(a2.page, 'ロックを解除').click();
      // Unlocking may land on the settings list: then open the page from it.
      await a2.page.waitForFunction(() => /ブロックしている人|ブロック解除|プライバシー/.test(document.body.innerText), null, { timeout: 15000 });
      if (!/びー|ブロックしている人/.test(await text(a2.page))) {
        await a2.page.getByRole('button', { name: 'プライバシー', exact: true }).last().click();
        await a2.page.getByRole('button', { name: 'ブロックした人', exact: true }).click();
      }
      assert(!(await text(a2.page)).includes('ブロックしている人はいません'), 'the block list did not move');
      await waitText(a2.page, 'びー');
      await a2.context.close();
      await a.page.getByText('閉じる').click().catch(() => {});

      if (NARROW) await button(a.page, '戻る').click();
      await a.page.getByRole('button', { name: 'プライバシー' + (NARROW ? '' : 'とブロック'), exact: true }).last().click();
      await a.page.getByRole('button', { name: 'ブロックした人', exact: true }).click();
      await button(a.page, 'ブロック解除').click();
      await waitText(a.page, 'ブロックしている人はいません');
      await shot(a.page, 'settings-blocklist-empty', 'ブロックを解除した後の設定の画面');

      // Back to the chat list without reloading (a reload would fetch the dropped envelopes again).
      if (NARROW) {
        await button(a.page, '戻る').click();
        await button(a.page, '戻る').click();
        await a.page.getByRole('button', { name: 'プライバシー', exact: true }).last().waitFor();
      }
      if (NARROW) await tabBtn(a.page, 'トーク').click();
      else await openChats(a.page);
      await waitText(a.page, 'びー');
      await b.page.getByPlaceholder('メッセージ').fill('解除後の手紙');
      await button(b.page, '送る').click();
      await waitText(a.page, '解除後の手紙');
      await a.page.getByText('びー').first().click();
      await waitText(a.page, '解除後の手紙');
      assert((await text(a.page)).includes('ブロック前の手紙'), 'old message lost');
      assert(!(await text(a.page)).includes('ブロック中の手紙'), 'message while blocked appeared');
      for (const u of [a, b]) await u.context.close();
    });

    await test("Report and caution: a stranger's money talk shows a caution; reporting reaches the relay with messages only when attached", async () => {
      const a = await person(browser, 'えー');
      const b = await person(browser, 'びー');
      // Only B adds A: B is a stranger to A.
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('この投資で必ず儲かります https://example.com');
      await button(b.page, '送る').click();
      await b.page.getByPlaceholder('メッセージ').fill('振込先はこちらの口座です');
      await button(b.page, '送る').click();
      await b.page.waitForFunction(() => !document.body.innerText.includes('未送信'), null, { timeout: 10000 });
      const cautionTitle = 'お金やリンクの話に注意してください';
      const cautionBody = 'この相手は友だちではありません。お金を振り込むことやリンクを開くよう求められたら、詐欺かもしれません。';
      assert(!(await text(b.page)).includes(cautionTitle), 'the caution shows under my own message');

      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await waitText(a.page, '知らない人から');
      await a.page.getByText('知らない人から').click();
      await a.page.getByText('振込先はこちらの口座です', { exact: false }).first().click();
      await waitText(a.page, cautionTitle);
      await waitText(a.page, cautionBody);
      assert((await a.page.getByTestId('caution-card').count()) === 1, 'caution card should show once per chat');
      await shot(a.page, 'caution', '知らない人から、お金やリンクの話が届いた時の注意カード');

      // Report: scam, without attaching messages.
      await button(a.page, '通報').click();
      await waitText(a.page, '通報する理由');
      await waitText(a.page, 'なりすまし');
      await waitText(a.page, 'メッセージを添える');
      await waitText(a.page, 'オンにすると、直近のメッセージ（2件）を送ります');
      await a.page.getByRole('switch', { name: 'メッセージを添える' }).click();
      await waitText(a.page, '直近のメッセージ（2件）を送ります');
      assert(!(await text(a.page)).includes('オンにすると、'), 'report line did not update when switch turned on');
      await a.page.getByRole('switch', { name: 'メッセージを添える' }).click();
      await waitText(a.page, 'オンにすると、直近のメッセージ（2件）を送ります');
      await waitText(a.page, '通報したことは相手に伝わりません。');
      await shot(a.page, 'report-panel', '「通報」を押した時に出る画面');
      await a.page.getByRole('radio', { name: '詐欺', exact: true }).click();
      await button(a.page, '同意して送信').click();
      await waitText(a.page, '通報しました');
      await shot(a.page, 'report-done', '通報を送った後の画面');
      const reports = await (await fetch(`http://localhost:${RELAY_PORT}/_reports`)).json();
      const about = reports.filter((r) => r.reported === b.hex);
      assert(about.length === 1, `reports about B: ${JSON.stringify(about)}`);
      assert(about[0].reason === 'scam' && about[0].reporter === a.hex, `report: ${JSON.stringify(about[0])}`);
      assert(!about[0].messages, `messages went along without being attached: ${JSON.stringify(about[0].messages)}`);
      // (A second report about B today is refused by the relay; relay/test/report.test.mjs covers it.)

      // Then block, from the same panel (opens the block confirmation dialog).
      await button(a.page, 'ブロックする').click();
      await waitText(a.page, 'をブロックしますか？');
      await button(a.page, 'ブロック').click();
      await waitText(a.page, 'ブロック中');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Avatar: set in settings, sent privately to friends only, shown in their list; removing it reaches them too', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      const c = await person(browser, 'ちえ');
      await befriend(b, a);
      await befriend(a, b);
      // C only added A (A did not add C).
      await befriend(c, a);
      await b.page.goto(ORIGIN + '/');
      await c.page.goto(ORIGIN + '/');
      await waitText(b.page, 'あゆみ');
      await waitText(c.page, 'あゆみ');
      assert(await b.page.getByTestId('avatar-initial').last().isVisible(), 'expected initial placeholder before avatar');
      // C's own envelopes to itself (its friend list for its other devices, lib/own-sync.ts) are
      // there already; nothing more may arrive for C.
      await c.page.waitForFunction(() => {
        const s = JSON.parse(__tegamiStore.getItem('tegami.syncSent') || 'null');
        return s && s.hash.includes(JSON.stringify(Object.keys(JSON.parse(__tegamiStore.getItem('tegami.sync'))).find((k) => k.startsWith('c:'))));
      }, null, { timeout: 15000 });
      const cOwn = await settledEnvelopes(c.hex);

      await a.page.goto(ORIGIN + '/settings/profile');
      await waitText(a.page, 'アイコンを変更');
      await shot(a.page, 'settings-avatar', '設定の画面のアイコン（まだ設定していない時）');
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const cv = document.createElement('canvas');
          cv.width = 400;
          cv.height = 300;
          const g = cv.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 400, 300);
          return cv.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'アイコンを変更').click();
      await (await chooser).setFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: png });
      await a.page.getByTestId('avatar-img').last().waitFor({ timeout: 15000 });
      await button(a.page, 'アイコンを削除').waitFor({ timeout: 5000 });
      await shot(a.page, 'settings-avatar-set', '設定の画面のアイコン（設定した後）');

      await b.page.getByTestId('avatar-img').first().waitFor({ timeout: 15000 });
      await b.page.waitForFunction(() => {
        const i = document.querySelector('[data-testid="avatar-img"]');
        return i && i.tagName === 'IMG' && i.complete && i.naturalWidth === 256 && i.naturalHeight === 256;
      }, null, { timeout: 15000 });
      await goList(b.page, '友だち');
      await waitText(b.page, '友だち（1）');
      await b.page.getByTestId('avatar-img').first().waitFor({ timeout: 15000 });
      await shot(b.page, 'friends-tab', '友だちタブの一覧（自分の行と友だちのアイコン）');
      await goList(b.page, 'トーク');
      await b.page.getByTestId('avatar-img').first().waitFor({ timeout: 15000 });

      const avatar = await b.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.contacts'))[0]?.avatar);
      assert(avatar && avatar.url, 'no avatar ref on contact');
      const stored = Buffer.from(await (await fetch(avatar.url)).arrayBuffer());
      const head = stored.subarray(0, 4).toString('hex');
      assert(stored.length > 0 && !head.startsWith('ffd8ff') && head !== '89504e47', 'the server holds an unencrypted avatar');

      // Stranger C never receives A's profile card and keeps the initial placeholder.
      await c.page.waitForTimeout(1000);
      assert((await c.page.getByTestId('avatar-img').count()) === 0, 'stranger C saw the avatar');
      assert(await c.page.getByTestId('avatar-initial').last().isVisible(), 'stranger C lost the initial placeholder');
      assert((await envelopesFor(c.hex)).length === cOwn, 'stranger C received a profile card');

      await button(a.page, 'アイコンを削除').click();
      await a.page.getByTestId('avatar-initial').last().waitFor({ timeout: 10000 });
      await b.page.getByTestId('avatar-initial').last().waitFor({ timeout: 15000 });
      assert((await b.page.getByTestId('avatar-img').count()) === 0, 'avatar still shown after removal');
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Photo viewer: a tapped photo opens full screen; Escape closes it', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 400;
          c.height = 300;
          const g = c.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 400, 300);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, '写真').click();
      await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
      const img = a.page.locator('img[alt="写真"]').first();
      await img.waitFor({ timeout: 15000 });
      await img.click();
      await button(a.page, '閉じる').waitFor({ timeout: 5000 });
      assert(!(await button(a.page, '保存').count()), 'save button shown before long press');
      await shot(a.page, 'photo-viewer', '写真を押した時の全画面');
      await a.page.getByTestId('viewer-photo').click({ button: 'right' });
      await button(a.page, '保存').waitFor({ timeout: 5000 });
      assert(await button(a.page, '閉じる').isVisible(), 'close button not visible in viewer menu');
      await a.page.keyboard.press('Escape');
      await button(a.page, '閉じる').waitFor({ state: 'detached', timeout: 5000 });
      assert(!(await button(a.page, '保存').count()), 'viewer still visible after Escape');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Invite QR: the add screen shows a QR code of the invite link', async () => {
      const u = await person(browser, 'あゆみ');
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await button(u.page, '友だち追加').click();
      await waitText(u.page, 'マイQRコード');
      const qr = u.page.getByTestId('invite-qr');
      await qr.waitFor({ timeout: 5000 });
      assert(await qr.isVisible(), 'invite QR not visible');
      await shot(u.page, 'my-qr', '友だち追加の画面の「マイQRコード」タブ');
      await button(u.page, 'QRコードスキャン').click();
      await waitText(u.page, 'QRコードを読み取ると、友だち追加の画面が開きます。');
      assert(await button(u.page, '画像から読み取る').isVisible(), 'no QR image picker button');
      await shot(u.page, 'qr-scan', '友だち追加の画面の「QRコードスキャン」タブ');
      if (NARROW) await button(u.page, '戻る').click();
      else await openChats(u.page);
      await waitOpen(u.page);
      await u.context.close();
    });

    await test('Copy and forward: a text and a photo go to another friend as my own messages', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      const c = await person(browser, 'ちえ');
      await a.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
      await befriend(b, a);
      await befriend(c, a);
      await befriend(a, c);
      await befriend(a, b);

      await b.page.getByPlaceholder('メッセージ').fill('転送するテキスト');
      await button(b.page, '送る').click();
      await waitText(a.page, '転送するテキスト');

      const msg = a.page.getByText('転送するテキスト', { exact: true });
      await msg.click({ button: 'right' });
      await shot(a.page, 'message-menu', 'メッセージにマウスを当てた時（スマホでは長押し）に出るボタン');
      await button(a.page, 'コピー').click();
      await waitText(a.page, 'コピーしました');
      await shot(a.page, 'copied', '「コピー」を押した後');
      assert((await a.page.evaluate(() => navigator.clipboard.readText())) === '転送するテキスト', 'clipboard text mismatch');
      await msg.click({ button: 'right' });
      await button(a.page, '転送').click();
      await waitText(a.page, '転送先を選ぶ');
      await shot(a.page, 'forward-pick', '「転送」を押した時に出る、送り先を選ぶ画面');
      await button(a.page, 'ちえ').click();
      await waitText(c.page, '転送するテキスト');
      assert(!(await text(c.page)).includes('ばんり'), 'forwarded message mentions original author');

      const png = Buffer.from(
        await b.page.evaluate(() => {
          const cv = document.createElement('canvas');
          cv.width = 400;
          cv.height = 300;
          const g = cv.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(0, 0, 400, 300);
          return cv.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = b.page.waitForEvent('filechooser');
      await button(b.page, '写真').click();
      await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });

      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      const aImg = a.page.locator('img[alt="写真"]').first();
      await aImg.waitFor({ timeout: 15000 });
      await aImg.click({ button: 'right' });
      await button(a.page, '転送').click();
      await waitText(a.page, '転送先を選ぶ');
      await button(a.page, 'ちえ').click();

      await c.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });
      await c.page.waitForFunction(() => {
        const i = document.querySelector('img[alt="写真"]');
        return i && i.complete && i.naturalWidth === 400;
      }, null, { timeout: 15000 });
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('Delete a chat and a friend: messages leave this device; the friend stays until deleted; a deleted friend writes again as a stranger', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);
      await b.page.getByPlaceholder('メッセージ').fill('消す前の手紙');
      await button(b.page, '送る').click();
      await waitText(a.page, '消す前の手紙');
      await a.page.getByPlaceholder('メッセージ').fill('こちらからも');
      await button(a.page, '送る').click();
      await waitText(b.page, 'こちらからも');

      await button(a.page, 'メニュー').click();
      await button(a.page, 'トークを削除').click();
      await waitText(a.page, 'ばんりとのトークをこの端末から削除しますか？相手の端末からは消えません。');
      await shot(a.page, 'delete-chat-confirm', '「トークを削除」を押した時に出る確認');
      await button(a.page, '削除').click();
      await waitOpen(a.page);
      await waitText(a.page, 'ばんり');
      assert(!(await text(a.page)).includes('消す前の手紙'), 'old preview still on chat list');
      await a.page.getByText('ばんり').first().click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      await noText(a.page, '消す前の手紙', 500);
      assert(!(await text(a.page)).includes('こちらからも'), 'own message still in chat');
      // Opening the app again receives the envelopes from the relay again: they stay deleted.
      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await a.page.getByText('ばんり').first().click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      await noText(a.page, '消す前の手紙', 2500);
      assert(!(await text(a.page)).includes('こちらからも'), 'own message came back after reopening');

      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await goList(a.page, '友だち');
      await waitText(a.page, '友だち（1）');
      await waitText(a.page, 'ばんり');
      await a.page.getByText('ばんり').first().click({ button: 'right' });
      await waitText(a.page, '音声通話');
      await button(a.page, '削除').click();
      await waitText(a.page, 'ばんりを友だちから削除しますか？');
      await button(a.page, '削除').click();
      await waitText(a.page, '友だち（0）');
      await noText(a.page, 'ばんり', 500);

      await goList(a.page, 'トーク');
      assert(!(await text(a.page)).includes('ばんり'), 'deleted friend still in chat list');
      await b.page.getByPlaceholder('メッセージ').fill('もう一度こんにちは');
      await button(b.page, '送る').click();
      await waitText(a.page, '知らない人から');
      await a.page.getByText('知らない人から').click();
      await waitText(a.page, 'もう一度こんにちは');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Friends tab: friends and groups listed with counts; long press 削除 asks and removes the friend; long press on a chat row deletes the chat', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      const c = await person(browser, 'ちえ');
      await befriend(a, b);
      await befriend(a, c);
      await befriend(b, a);
      await befriend(c, a);

      await a.page.goto(ORIGIN + '/');
      await goList(a.page, '友だち');
      await a.page.getByText('グループを作る').click();
      await a.page.getByPlaceholder('グループの名前').fill('家族');
      await a.page.getByRole('checkbox', { name: 'ばんり' }).click();
      await a.page.getByRole('checkbox', { name: 'ちえ' }).click();
      await button(a.page, '作る').click();
      await a.page.getByPlaceholder('メッセージ').fill('みんなへ');
      await button(a.page, '送る').click();

      await b.page.getByPlaceholder('メッセージ').fill('ばんりからの手紙');
      await button(b.page, '送る').click();

      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await waitText(a.page, 'ばんりからの手紙');

      await goList(a.page, '友だち');
      await waitText(a.page, '友だち（2）');
      await waitText(a.page, 'グループ（1）');
      const ft = await text(a.page);
      assert(ft.includes('あゆみ') && ft.includes('ばんり') && ft.includes('ちえ') && ft.includes('家族'), `friends tab: ${ft.slice(0, 200)}`);

      // Tapping my own row opens settings.
      await a.page.getByText('あゆみ', { exact: true }).first().click();
      await waitText(a.page, NARROW ? '名前とアイコン' : 'アイコンを変更');
      if (NARROW) await a.page.goBack();
      else await closeSettingsWindowIfOpen(a.page);
      await waitText(a.page, '友だち（2）');

      // Long press (right click) on a friend row opens the menu sheet; 削除 asks and removes the friend.
      await a.page.getByText('ちえ', { exact: true }).first().click({ button: 'right' });
      await waitText(a.page, '音声通話');
      await shot(a.page, 'friend-menu', '友だちの行を長押しした時に出るメニュー');
      await button(a.page, '削除').click();
      await waitText(a.page, 'ちえを友だちから削除しますか？');
      await shot(a.page, 'friend-delete-dialog', '友だちのメニューで「削除」を押した時に出る確認');
      await button(a.page, '削除').click();
      await waitText(a.page, '友だち（1）');
      await noText(a.page, 'ちえ', 500);

      // Long press (right click) on a chat row opens the chat menu sheet; 削除 asks and deletes the chat.
      await goList(a.page, 'トーク');
      await waitText(a.page, 'ばんりからの手紙');
      await a.page.getByText('ばんり').first().click({ button: 'right' });
      await button(a.page, '閉じる').waitFor({ timeout: 5000 });
      await shot(a.page, 'chat-menu', 'トーク一覧の行を長押しした時に出るメニュー');
      await button(a.page, '削除').click();
      await waitText(a.page, 'ばんりとのトークをこの端末から削除しますか？相手の端末からは消えません。');
      await shot(a.page, 'chat-delete-dialog', 'トーク一覧のメニューで「削除」を押した時に出る確認');
      await button(a.page, '削除').click();
      await noText(a.page, 'ばんりからの手紙', 500);
      assert((await text(a.page)).includes('ばんり'), 'friend row gone after deleting only the chat');
      for (const u of [a, b, c]) await u.context.close();
    });

    await test('QR scan: a QR of an invite link read by the camera opens the add form filled', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await a.page.goto(ORIGIN + '/add');
      await waitText(a.page, 'マイQRコード');

      const check = await a.page.evaluate((link) => {
        const qr = window.makeQr(0, 'M');
        qr.addData(link);
        qr.make();
        const count = qr.getModuleCount();
        const cell = 6;
        const margin = 12;
        const size = count * cell + margin * 2;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = '#000000';
        for (let r = 0; r < count; r++) {
          for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) ctx.fillRect(margin + c * cell, margin + r * cell, cell, cell);
          }
        }
        const img = ctx.getImageData(0, 0, size, size);
        const decoded = window.decodeQrImage(img);
        const valid = decoded ? window.inviteFromQr(decoded) : null;
        const shortHost = window.inviteFromQr(link.replace('https://app.tegami.chat', 'https://tegami.chat'));
        const invalid = window.inviteFromQr('https://example.com/other');
        // Feed the drawn QR canvas into the next scanner frame on the QRコードスキャン tab.
        delete window.BarcodeDetector;
        const origDraw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (src, ...rest) {
          if (src instanceof HTMLVideoElement) {
            this.canvas.width = size;
            this.canvas.height = size;
            return origDraw.call(this, canvas, 0, 0, size, size);
          }
          return origDraw.call(this, src, ...rest);
        };
        return { decoded, valid, shortHost, invalid };
      }, b.link);

      assert(check.decoded === b.link, `decoded: ${check.decoded}`);
      assert(check.valid === b.link, `inviteFromQr: ${check.valid}`);
      assert(check.shortHost === b.link.replace('https://app.tegami.chat', 'https://tegami.chat'), `shortHost: ${check.shortHost}`);
      assert(check.invalid === null, `invalid did not return null: ${check.invalid}`);

      await button(a.page, 'QRコードスキャン').click();
      await a.page.getByTestId('invite-qr').waitFor({ timeout: 10000 });
      assert((await a.page.getByPlaceholder('https://app.tegami.chat/i#npub…').inputValue()) === b.link, 'invite link not filled from QR');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Stamps: make one from a picture, send it, the friend sees it without a bubble and adds it to their own stamps', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b); // a is now in the chat with b

      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 400;
          c.height = 400;
          const g = c.getContext('2d');
          g.fillStyle = '#b5452f';
          g.fillRect(40, 40, 320, 320);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      await button(a.page, 'スタンプ').click();
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'スタンプを作る').click();
      await (await chooser).setFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: png });
      const aItem = a.page.getByTestId('stamp-item').first();
      await aItem.waitFor({ timeout: 15000 });
      await shot(a.page, 'stamp-panel', '「スタンプ」を押して、スタンプを1つ作った後');

      const saved = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps'))?.[0]);
      assert(saved && saved.dim === '320x320' && saved.type === 'image/png', `stamp not shrunk: ${JSON.stringify(saved)}`);
      const stored = Buffer.from(await (await fetch(saved.url)).arrayBuffer());
      const head = stored.subarray(0, 4).toString('hex');
      assert(stored.length > 0 && !head.startsWith('ffd8ff') && head !== '89504e47', 'the server holds an unencrypted stamp');

      await aItem.click();
      const bStamp = b.page.getByTestId('stamp-message').first();
      await bStamp.waitFor({ timeout: 15000 });
      const bg = await bStamp.evaluate((el) => getComputedStyle(el.parentElement.parentElement).backgroundColor);
      assert(bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent', `stamp has a bubble background: ${bg}`);

      await bStamp.click();
      await button(b.page, 'スタンプに追加').waitFor({ timeout: 5000 });
      await shot(b.page, 'stamp-add', '友達から届いたスタンプを押した時');
      await button(b.page, 'スタンプに追加').click();
      await button(b.page, 'スタンプ').click();
      const bItems = b.page.getByTestId('stamp-item');
      await bItems.first().waitFor({ timeout: 15000 });
      assert((await bItems.count()) === 1, `expected 1 stamp-item, got ${await bItems.count()}`);

      await bItems.first().click();
      await a.page.waitForFunction(() => document.querySelectorAll('[data-testid="stamp-message"]').length === 2, null, { timeout: 15000 });
      await shot(a.page, 'stamp-chat', 'スタンプのやり取りをしたトーク');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Stamps move: the link and the recovery code bring my stamps (old ones moved into the stamp storage); a gone image can be removed; a backup from before stamps still restores', async () => {
      const DAY = 24 * 60 * 60;
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      // A makes a stamp, then it is made to look 25 days old, and a stamp whose image the
      // file server no longer has is added (as if it had been deleted after 30 days).
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 200;
          c.height = 200;
          const g = c.getContext('2d');
          g.fillStyle = '#1d6b4b';
          g.fillRect(20, 20, 160, 160);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      await button(a.page, 'スタンプ').click();
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'スタンプを作る').click();
      await (await chooser).setFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: png });
      await a.page.getByTestId('stamp-item').first().waitFor({ timeout: 15000 });
      const made = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps'))[0]);
      const ghostSha = 'e'.repeat(64);
      const ghost = { ...made, url: made.url.replace(made.sha256, ghostSha), sha256: ghostSha, uploadedAt: Math.floor(Date.now() / 1000) };
      // A stamp from before the stamp storage: on the 30-day file server (gone there by now),
      // with this device's copy still kept.
      const old = { ...made, url: made.url.replace('/stamp/', '/'), uploadedAt: Math.floor(Date.now() / 1000) - 25 * DAY };
      await a.page.evaluate((list) => {
        __tegamiStore.setItem('tegami.stamps', JSON.stringify(list));
        return __tegamiStore.flush();
      }, [old, ghost]);

      // Opening the app moves the old stamp into the stamp storage, so the new device can fetch it.
      await a.page.goto(ORIGIN + '/settings/devices');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)[0];
      const aList = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps')));
      assert(aList.length === 2 && aList[0].url.endsWith(`/stamp/${made.sha256}`), `old stamp not moved into the stamp storage: ${JSON.stringify(aList)}`);
      assert(aList[1].sha256 === ghostSha, 'the gone stamp changed on the old device');

      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await waitText(a2.page, 'あゆみさんのアカウントを受け取りました');
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      const moved = await a2.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps') ?? '[]'));
      assert(moved.length === 2 && moved[0].sha256 === aList[0].sha256 && moved[1].sha256 === ghostSha, `stamps on the new device: ${JSON.stringify(moved)}`);
      await a2.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await a2.page.getByPlaceholder('メッセージ').waitFor();
      await button(a2.page, 'スタンプ').click();
      await a2.page.getByTestId('stamp-item').first().waitFor({ timeout: 15000 });
      const gone = a2.page.getByTestId('stamp-item-unavailable');
      await gone.waitFor({ timeout: 15000 });
      await shot(a2.page, 'stamp-moved', 'ほかの端末に移したスタンプ（右は置き場から消えたもの）');
      // The moved stamp is sent from the new device and reaches B.
      await a2.page.getByTestId('stamp-item').first().click();
      await b.page.getByTestId('stamp-message').first().waitFor({ timeout: 15000 });
      // The gone one is removed with a long press (right click on a computer).
      await button(a2.page, 'スタンプ').click();
      await gone.click({ button: 'right' });
      await button(a2.page, '削除').click();
      await a2.page.waitForFunction(() => JSON.parse(__tegamiStore.getItem('tegami.stamps')).length === 1, null, { timeout: 5000 });
      await a2.context.close();

      // The recovery code: the backup holds the stamps, and a restored device gets them.
      await a.page.goto(ORIGIN + '/settings/account');
      await button(a.page, '復旧コードを作る').click();
      await waitText(a.page, 'このコードを見られるのは今だけです');
      const code = (await a.page.getByTestId('recovery-code').innerText()).trim();
      await button(a.page, '保管しました').click();
      const r = await newUser(browser, { prf: false });
      await button(r.page, '復旧コードを入力').click();
      await r.page.getByPlaceholder('復旧コード').fill(code);
      await button(r.page, '復旧する').click();
      await waitText(r.page, 'あゆみさんのアカウントを受け取りました');
      await button(r.page, 'この端末で使う').click();
      await button(r.page, 'パスキーを使わずに始める').click();
      await waitOpen(r.page);
      const restored = await r.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps') ?? '[]'));
      // The gone stamp removed on the second device was removed here too (my devices share one list).
      assert(restored.length === 1 && restored[0].sha256 === aList[0].sha256, `stamps after restoring: ${JSON.stringify(restored)}`);
      await r.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await r.page.getByPlaceholder('メッセージ').waitFor();
      await button(r.page, 'スタンプ').click();
      await r.page.getByTestId('stamp-item').first().waitFor({ timeout: 15000 });
      await r.context.close();

      // A backup written before stamps existed (no "stamps", no "blocked") restores with no stamps.
      const SYMBOLS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
      const raw = [...crypto.getRandomValues(new Uint8Array(28))].map((x) => SYMBOLS[x & 31]).join('');
      const oldCode = raw.match(/.{4}/g).join('-');
      const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(raw), 'HKDF', false, ['deriveBits']);
      const bits = async (info) =>
        new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('tegami/recovery/v1'), info: new TextEncoder().encode(info) }, base, 256));
      const id = Buffer.from(await bits('backup id')).toString('hex');
      const signer = await bits('backup signer');
      const key = await crypto.subtle.importKey('raw', await bits('backup key'), 'AES-GCM', false, ['encrypt']);
      const json = JSON.stringify({ v: 1, secretHex: Buffer.from(generateSecretKey()).toString('hex'), myName: 'むかし', contacts: [{ pubkey: b.hex, name: 'ばんり' }], groups: [] });
      const padded = json + ' '.repeat(1024 - (Buffer.byteLength(json) % 1024));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) }, key, new TextEncoder().encode(padded));
      const body = JSON.stringify({ v: 1, iv: Buffer.from(iv).toString('base64url'), ct: Buffer.from(ct).toString('base64url') });
      const url = `http://localhost:${RELAY_PORT}/backup/${id}`;
      const payload = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))).toString('hex');
      const auth = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', 'PUT'], ['payload', payload]] }, signer);
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Nostr ${btoa(JSON.stringify(auth))}` }, body });
      assert(put.ok, `old backup upload: ${put.status}`);
      const o = await newUser(browser, { prf: false });
      await button(o.page, '復旧コードを入力').click();
      await o.page.getByPlaceholder('復旧コード').fill(oldCode);
      await button(o.page, '復旧する').click();
      await waitText(o.page, 'むかしさんのアカウントを受け取りました');
      await button(o.page, 'この端末で使う').click();
      await button(o.page, 'パスキーを使わずに始める').click();
      await waitOpen(o.page);
      await waitText(o.page, 'ばんり');
      const none = await o.page.evaluate(() => __tegamiStore.getItem('tegami.stamps'));
      assert(JSON.parse(none ?? '[]').length === 0, `stamps from an old backup: ${none}`);
      await o.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await o.page.getByPlaceholder('メッセージ').waitFor();
      await button(o.page, 'スタンプ').click();
      await button(o.page, 'スタンプを作る').waitFor({ timeout: 5000 });
      assert((await o.page.getByTestId('stamp-item').count()) === 0, 'stamps shown from an old backup');
      for (const u of [a, b, o]) await u.context.close();
    });

    await test('Stamps everywhere: kept until removed, the same list on all my devices, recently used first, moved to the front; a friend keeps their own copy', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);
      const relayStamps = async () => (await fetch(`http://localhost:${RELAY_PORT}/_stamps`)).json();
      const list = (page) => page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.stamps') ?? '[]').map((s) => s.sha256));
      const until = async (cond, what) => {
        for (let i = 0; i < 100; i++) {
          if (await cond()) return;
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(`timed out: ${what}`);
      };
      const picture = (color) =>
        a.page
          .evaluate((col) => {
            const c = document.createElement('canvas');
            c.width = 160;
            c.height = 160;
            const g = c.getContext('2d');
            g.fillStyle = col;
            g.fillRect(10, 10, 140, 140);
            return c.toDataURL('image/png').split(',')[1];
          }, color)
          .then((b64) => Buffer.from(b64, 'base64'));
      const make = async (u, color) => {
        const png = await picture(color);
        if (!(await u.page.getByText('スタンプを作る').isVisible())) await button(u.page, 'スタンプ').click();
        const chooser = u.page.waitForEvent('filechooser');
        await button(u.page, 'スタンプを作る').click();
        await (await chooser).setFiles({ name: 'stamp.png', mimeType: 'image/png', buffer: png });
      };

      // A second device for A, through the link.
      await a.page.goto(ORIGIN + '/settings/devices');
      await a.page.getByText('ほかの端末でも使う').click();
      await waitText(a.page, 'まで有効です');
      const moveLink = (await text(a.page)).match(/http:\/\/localhost:\d+\/link#k=[A-Za-z0-9_-]+/)[0];
      const a2 = await newUser(browser, { prf: false });
      await a2.page.goto(moveLink);
      await button(a2.page, 'この端末で使う').click();
      await button(a2.page, 'パスキーを使わずに始める').click();
      await waitOpen(a2.page);
      for (const u of [a, a2]) {
        await u.page.goto(`${ORIGIN}/chat/${b.hex}`);
        await u.page.getByPlaceholder('メッセージ').waitFor();
      }

      // A stamp made on the second device shows up on the first, and lives in the stamp storage.
      await make(a2, '#b5452f');
      await until(async () => (await list(a2.page)).length === 1, 'the stamp was not made');
      const [red] = await list(a2.page);
      await until(async () => (await list(a.page)).join() === red, 'the stamp did not reach my other device');
      const kept = await relayStamps();
      assert(kept.some((s) => s.sha === red && s.keepers.length === 1), `stamp storage: ${JSON.stringify(kept)}`);

      // A second one on the first device; the second device follows.
      await make(a, '#2f6db5');
      await until(async () => (await list(a.page)).length === 2, 'the second stamp was not made');
      const [, blue] = await list(a.page);
      await until(async () => (await list(a2.page)).join() === [red, blue].join(), 'the second stamp did not reach my other device');

      // Sending puts the stamp in the recently used row.
      if (!(await a.page.getByTestId('stamp-item').first().isVisible())) await button(a.page, 'スタンプ').click();
      assert((await a.page.getByTestId('stamp-recent').count()) === 0, 'a recently used row before any stamp was sent');
      await a.page.getByTestId('stamp-item').nth(1).click();
      await b.page.getByTestId('stamp-message').first().waitFor({ timeout: 15000 });
      await button(a.page, 'スタンプ').click();
      await a.page.getByTestId('stamp-recent').first().waitFor({ timeout: 5000 });
      assert((await a.page.getByTestId('stamp-recent').count()) === 1, 'the recently used row');

      // Long press: 先頭へ moves it to the front, on both devices.
      await a.page.getByTestId('stamp-item').nth(1).click({ button: 'right' });
      await shot(a.page, 'stamp-menu', 'スタンプを長押しした時（上の段は最近使ったスタンプ）');
      await button(a.page, '先頭へ').click();
      await until(async () => (await list(a.page)).join() === [blue, red].join(), 'not moved to the front');
      await until(async () => (await list(a2.page)).join() === [blue, red].join(), 'the order did not reach my other device');
      // The first one has no 先頭へ.
      await a.page.getByTestId('stamp-item').first().click({ button: 'right' });
      await button(a.page, '削除').waitFor({ timeout: 5000 });
      assert(!(await a.page.getByText('先頭へ').isVisible()), '先頭へ on the first stamp');

      // The friend adds my stamp: their copy is a different file (the relay cannot match them).
      const bStamp = b.page.getByTestId('stamp-message').first();
      await bStamp.click();
      await button(b.page, 'スタンプに追加').click();
      await until(async () => (await list(b.page)).length === 1, 'the friend did not add it');
      const [bBlue] = await list(b.page);
      assert(bBlue !== blue, 'the friend\'s copy is the same file as mine');
      await until(async () => (await relayStamps()).some((s) => s.sha === bBlue), 'the friend\'s copy is not in the stamp storage');

      // Removing on the second device: gone on the first device and from the stamp storage.
      if (!(await a2.page.getByText('スタンプを作る').isVisible())) await button(a2.page, 'スタンプ').click();
      await a2.page.getByTestId('stamp-item').nth(1).waitFor({ timeout: 15000 });
      await a2.page.getByTestId('stamp-item').nth(1).click({ button: 'right' });
      await button(a2.page, '削除').click();
      await until(async () => (await list(a.page)).join() === blue, 'the removal did not reach my other device');
      await until(async () => !(await relayStamps()).some((s) => s.sha === red), 'the removed stamp is still in the stamp storage');
      assert((await relayStamps()).some((s) => s.sha === bBlue), 'the friend\'s copy went with mine');

      // A device that was closed gets the newest list when it opens again.
      await a2.page.goto('about:blank');
      await make(a, '#d9a400');
      await until(async () => (await list(a.page)).length === 2, 'the third stamp was not made');
      const newest = await list(a.page);
      await a2.page.goto(`${ORIGIN}/`);
      await waitOpen(a2.page);
      await until(async () => (await list(a2.page)).join() === newest.join(), 'a reopened device did not get the newest list');
      for (const u of [a, a2, b]) await u.context.close();
    });

    await test('Video and file: sent encrypted, the friend can play the video and save the file with its name', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      const webm = Buffer.from(
        await a.page.evaluate(async () => {
          const c = document.createElement('canvas');
          c.width = 160;
          c.height = 120;
          const g = c.getContext('2d');
          g.fillStyle = '#2f6db5';
          g.fillRect(0, 0, 160, 120);
          const stream = c.captureStream(10);
          const rec = new MediaRecorder(stream, { mimeType: 'video/webm' });
          const chunks = [];
          rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
          rec.start();
          await new Promise((r) => setTimeout(r, 400));
          rec.stop();
          await new Promise((r) => (rec.onstop = r));
          stream.getTracks().forEach((t) => t.stop());
          const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
          let bin = '';
          for (const b of bytes) bin += String.fromCharCode(b);
          return btoa(bin);
        }),
        'base64',
      );
      const videoChooser = a.page.waitForEvent('filechooser');
      await button(a.page, '写真').click();
      await (await videoChooser).setFiles({ name: 'clip.webm', mimeType: 'video/webm', buffer: webm });
      await a.page.getByTestId('video-message').first().waitFor({ timeout: 15000 });
      const bVideo = b.page.getByTestId('video-message').first();
      await bVideo.waitFor({ timeout: 15000 });
      await b.page.waitForFunction(() => {
        const video = document.querySelector('[data-testid="video-message"]');
        return video instanceof HTMLVideoElement && video.muted && !video.paused;
      }, null, { timeout: 10000 });
      await shot(b.page, 'video-chat', '動画が届いたトーク');

      const plainText = '合計 120,000円\nよろしくお願いします。';
      await button(a.page, 'その他').click();
      await a.page.getByTestId('plus-panel').waitFor();
      await shot(a.page, 'plus-panel', '下の段の「＋」を押した時に出るパネル（ファイル）');
      const fileChooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'ファイル').click();
      await (await fileChooser).setFiles({ name: '見積書.txt', mimeType: 'text/plain', buffer: Buffer.from(plainText, 'utf8') });
      const bFile = b.page.getByTestId('file-message').first();
      await bFile.waitFor({ timeout: 15000 });
      const fileText = await bFile.innerText();
      assert(fileText.includes('見積書.txt'), `file message text: ${fileText}`);
      assert(fileText.includes('保存期間：'), `file message missing expiry: ${fileText}`);
      assert(fileText.includes('サイズ：'), `file message missing size: ${fileText}`);
      await shot(b.page, 'video-file', '動画とファイルが届いたトーク');

      const sentFiles = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages')).filter((m) => m.file).map((m) => m.file));
      assert(sentFiles.length === 2, `expected 2 sent files, got ${sentFiles.length}`);
      for (const f of sentFiles) {
        const stored = Buffer.from(await (await fetch(f.url)).arrayBuffer());
        assert(
          stored.length > 0 && !stored.includes(Buffer.from('合計 120,000円')) && stored.subarray(0, 4).toString('hex') !== '1a45dfa3',
          'the server holds unencrypted file content',
        );
      }

      const dlPromise = b.page.waitForEvent('download');
      await bFile.click();
      const dl = await dlPromise;
      assert(dl.suggestedFilename() === '見積書.txt', `filename: ${dl.suggestedFilename()}`);
      const downloaded = readFileSync(await dl.path(), 'utf8');
      assert(downloaded === plainText, `downloaded content: ${downloaded}`);
      for (const u of [a, b]) await u.context.close();
    });

    await test('Voice message: record, send, the friend gets an audio player', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      await button(a.page, '録音').click();
      await waitText(a.page, 'ボタンを押して録音してください');
      await button(a.page, '録音を開始').waitFor({ timeout: 5000 });
      await shot(a.page, 'record-panel', '「録音」を押した時に出るパネル（録音する前）');
      await button(a.page, '録音を開始').click();
      await button(a.page, '停止').waitFor({ timeout: 5000 });
      await button(a.page, '削除').waitFor({ timeout: 5000 });
      await a.page.waitForTimeout(1500);
      await shot(a.page, 'recording', '「録音を開始」を押して録音している時');
      await button(a.page, '送る').click();

      await a.page.getByTestId('voice-message').first().waitFor({ timeout: 15000 });
      const bVoice = b.page.getByTestId('voice-message').first();
      await bVoice.waitFor({ timeout: 15000 });
      const waveform = bVoice.getByTestId('voice-waveform');
      await waveform.waitFor({ timeout: 5000 });
      const barCount = await waveform.evaluate((el) => el.children.length);
      assert(barCount >= 20, `expected waveform bars, got ${barCount}`);
      await shot(b.page, 'voice', '音声メッセージが届いたトーク');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Too large: a file over 10 MB is not sent', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      const big = Buffer.alloc(11 * 1024 * 1024, 0x61);
      await button(a.page, 'その他').click();
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, 'ファイル').click();
      await (await chooser).setFiles({ name: 'huge.bin', mimeType: 'application/octet-stream', buffer: big });
      await waitText(a.page, '10MBを超えるファイルは送れません');
      await shot(a.page, 'too-large', '10MBを超えるファイルを選んだ時');
      const count = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages') ?? '[]').length);
      assert(count === 0, `expected 0 messages in chat, got ${count}`);
      for (const u of [a, b]) await u.context.close();
    });

    await test('Chat layout at phone width: the name and header buttons do not overlap, the input is at least 150 px wide', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'とても長い名前のともだちテスト用のアカウント');
      await a.page.setViewportSize({ width: 390, height: 760 });
      await befriend(b, a);
      await befriend(a, b);

      const title = a.page.getByTestId('chat-title');
      const callBtn = button(a.page, '通話');
      const menuBtn = button(a.page, 'メニュー');
      const input = a.page.getByPlaceholder('メッセージ');
      const photoBtn = button(a.page, '写真');
      const micBtn = button(a.page, '録音');

      await title.waitFor();
      await callBtn.waitFor();
      await menuBtn.waitFor();
      await input.waitFor();

      const titleBox = await title.boundingBox();
      const callBox = await callBtn.boundingBox();
      const menuBox = await menuBtn.boundingBox();
      const inputBox = await input.boundingBox();
      const photoBox = await photoBtn.boundingBox();
      const micBox = await micBtn.boundingBox();

      assert(titleBox && callBox && menuBox && inputBox && photoBox && micBox, 'missing bounding box');
      assert(titleBox.width > 0 && titleBox.x + titleBox.width <= callBox.x + 1, `title overlaps call button: ${JSON.stringify({ titleBox, callBox })}`);
      assert(callBox.x + callBox.width <= menuBox.x + 1, `call button overlaps menu button: ${JSON.stringify({ callBox, menuBox })}`);
      assert(menuBox.x + menuBox.width <= 390.5, `menu button overflows 390px viewport: ${JSON.stringify(menuBox)}`);
      assert(inputBox.width >= 150, `input width ${inputBox.width} < 150`);
      assert(photoBox.x + photoBox.width <= inputBox.x + 1, `photo button overlaps input: ${JSON.stringify({ photoBox, inputBox })}`);
      assert(inputBox.x + inputBox.width <= micBox.x + 1, `input overlaps mic button: ${JSON.stringify({ inputBox, micBox })}`);
      for (const u of [a, b]) await u.context.close();
    });

    await test('Message panel: long press shows コピー/リプライ/転送/削除/通報; 削除 removes the message on this device only and it stays removed after reopening', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      await b.page.getByPlaceholder('メッセージ').fill('長押しで消す手紙');
      await button(b.page, '送る').click();
      await b.page.getByPlaceholder('メッセージ').fill('残る手紙');
      await button(b.page, '送る').click();
      await a.page.getByPlaceholder('メッセージ').fill('自分の手紙');
      await button(a.page, '送る').click();
      await waitText(a.page, '長押しで消す手紙');
      await waitText(a.page, '残る手紙');
      await waitText(a.page, '自分の手紙');

      const longPress = async (locator) => {
        const box = await locator.boundingBox();
        assert(box, 'message not visible for long press');
        await a.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await a.page.mouse.down();
        await a.page.waitForTimeout(550);
        await a.page.mouse.up();
        // The tap that ends the press is ignored for a moment; a person cannot tap again faster.
        await a.page.waitForTimeout(350);
      };

      const target = a.page.getByText('長押しで消す手紙', { exact: true });
      await longPress(target);
      const panel = a.page.getByTestId('message-panel');
      await panel.waitFor();
      for (const label of ['コピー', 'リプライ', '転送', '削除', '通報']) {
        assert(await panel.getByRole('button', { name: label, exact: true }).isVisible(), `missing ${label} in message panel`);
      }
      await shot(a.page, 'message-panel', 'メッセージを長押しした時に出るパネル（コピー・リプライ・転送・削除・通報）');

      // Tapping outside closes the panel.
      await a.page.getByPlaceholder('メッセージ').click();
      await panel.waitFor({ state: 'detached' });

      // Own message shows コピー/リプライ/転送/削除, without 通報.
      const own = a.page.getByText('自分の手紙', { exact: true });
      await longPress(own);
      await panel.waitFor();
      assert((await panel.getByRole('button', { name: '通報', exact: true }).count()) === 0, '通報 shown on own message');
      await a.page.getByPlaceholder('メッセージ').click();
      await panel.waitFor({ state: 'detached' });

      // Report from the message panel attaches the selected message and surrounding messages when chosen.
      await longPress(target);
      await panel.waitFor();
      await panel.getByRole('button', { name: '通報', exact: true }).click();
      await waitText(a.page, 'オンにすると、選んだメッセージと前後のメッセージ（2件）を送ります');
      await a.page.getByRole('radio', { name: 'なりすまし', exact: true }).click();
      await a.page.getByRole('switch', { name: 'メッセージを添える' }).click();
      await waitText(a.page, '選んだメッセージと前後のメッセージ（2件）を送ります');
      assert(!(await text(a.page)).includes('オンにすると、'), 'report line still shows off prefix when switch is on');
      await button(a.page, '同意して送信').click();
      await waitText(a.page, '通報しました');
      await button(a.page, '閉じる').click();
      const reports = await (await fetch(`http://localhost:${RELAY_PORT}/_reports`)).json();
      const imp = reports.find((r) => r.reported === b.hex && r.reason === 'impersonation');
      assert(imp && Array.isArray(imp.messages) && imp.messages.length === 2, `impersonation report: ${JSON.stringify(imp)}`);

      // 削除 removes the message on this device only and it stays removed after reopening.
      await longPress(target);
      await panel.waitFor();
      await panel.getByRole('button', { name: '削除', exact: true }).click();
      await waitText(a.page, 'このメッセージはこの端末からだけ削除します。相手の端末からは消えません。');
      await shot(a.page, 'delete-message-dialog', 'メッセージのパネルで「削除」を押した時に出る確認のダイアログ');
      await button(a.page, 'この端末から削除').click();
      await noText(a.page, '長押しで消す手紙', 500);
      assert((await text(a.page)).includes('残る手紙'), 'other message disappeared');
      assert((await text(b.page)).includes('長押しで消す手紙'), "deleted message disappeared from friend's device");

      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await a.page.getByText('ばんり').first().click();
      await waitText(a.page, '残る手紙');
      await noText(a.page, '長押しで消す手紙', 2500);
      for (const u of [a, b]) await u.context.close();
    });

    await test('Swipe right starts a reply', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);

      await b.page.getByPlaceholder('メッセージ').fill('右スワイプする手紙');
      await button(b.page, '送る').click();
      await waitText(a.page, '右スワイプする手紙');

      const msg = a.page.getByText('右スワイプする手紙', { exact: true });
      const box = await msg.boundingBox();
      assert(box, 'message not visible for swipe');
      const startX = box.x + 20;
      const startY = box.y + box.height / 2;
      await a.page.mouse.move(startX, startY);
      await a.page.mouse.down();
      await a.page.mouse.move(startX + 80, startY, { steps: 8 });
      await a.page.getByTestId('swipe-reply-icon').waitFor();
      await shot(a.page, 'swipe-reply', 'メッセージを右にスワイプしてリプライを始める時');
      await a.page.mouse.up();

      const replying = a.page.getByTestId('replying');
      await replying.waitFor();
      assert((await replying.innerText()).replace(/\s+/g, ' ').includes('ばんり 右スワイプする手紙'), `reply bar: ${await replying.innerText()}`);
      await a.page.getByPlaceholder('メッセージ').fill('スワイプからの返信');
      await button(a.page, '送る').click();
      await waitText(b.page, 'スワイプからの返信');
      assert((await b.page.getByTestId('quote').innerText()).replace(/\s+/g, ' ').includes('ばんり 右スワイプする手紙'), 'quote not received');
      for (const u of [a, b]) await u.context.close();
    });
    await test('First screen as on tegami.chat; light and dark switch there and in settings, kept after reloading', async () => {
      const { context, page } = await newUser(browser);
      await waitText(page, 'あなたのもの。');
      await waitText(page, '持ち込み自由。');
      // Nothing below the buttons but the passkey stores: no cards, no feature list, no links band.
      assert(!(await text(page)).includes('いつもの機能はぜんぶあります'), 'the first screen shows the information sections');
      // The color of the first heading: dark text on light, light text on dark.
      const ink = () => page.getByRole('heading').first().evaluate((e) => getComputedStyle(e).color);
      await button(page, 'ダーク').click();
      assert((await ink()) === 'rgb(222, 228, 222)', `dark ink: ${await ink()}`);
      assert((await button(page, 'ダーク').getAttribute('aria-pressed')) === 'true', 'dark is shown as chosen');
      await page.reload();
      await waitText(page, 'あなたのもの。');
      assert((await ink()) === 'rgb(222, 228, 222)', 'dark kept after reloading');
      await button(page, 'ライト').click();
      assert((await ink()) === 'rgb(23, 29, 25)', `light ink: ${await ink()}`);
      // After starting, the same switch is in the settings.
      await button(page, 'アカウントを作成').click();
      await waitOpen(page);
      if (NARROW) await openSettings(page);
      else await openItem(page, '画面の色');
      await waitText(page, '画面の色');
      await button(page, 'ダーク').click();
      const bg = await page.evaluate(() => localStorage.getItem('tegami.theme'));
      assert(bg === 'dark', `stored: ${bg}`);
      await context.close();
    });

    if (!NARROW) await test('Desktop layout: rail, list and chat side by side; Alt+arrows, Ctrl+K, Esc, hover actions, Shift+Enter, dropping a file', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      const c = await person(browser, 'ちあき');
      await befriend(b, a);
      await befriend(c, a);
      await befriend(a, b);
      await befriend(a, c);
      await b.page.getByPlaceholder('メッセージ').fill('ばんりからの手紙');
      await button(b.page, '送る').click();
      await waitText(a.page, 'ばんりからの手紙');

      // The list stays beside the open chat, with the open chat marked.
      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      for (const name of ['あゆみ', 'アカウントを追加', 'アプリの設定']) assert(await button(a.page, name).first().isVisible(), `no ${name} on the rail`);
      assert((await button(a.page, 'このパソコンの友だちAI').count()) === 0, 'the friend AI button is still on the rail');
      for (const name of ['トーク', 'AI']) assert((await button(a.page, name).count()) === 0, `a ${name} button is still on the rail`);
      assert((await button(a.page, '友だち').count()) === 0, 'the rail has a 友だち button');
      for (const name of ['トーク', '友だち']) assert(await listBtn(a.page, name).isVisible(), `no ${name} in the switch of the list column`);
      assert((await listBtn(a.page, '友だちAI').count()) === 0, 'the list column still has a 友だちAI tab');
      assert(await button(a.page, '友だち追加').isVisible(), 'no 友だち追加 in the list column');
      await a.page.getByText('ばんり', { exact: true }).first().click();
      await a.page.getByPlaceholder('メッセージ').waitFor();
      const marked = a.page.locator('[aria-current="page"]', { hasText: 'ばんり' });
      assert(await marked.count(), 'the open chat is not marked in the list');
      const listBox = await a.page.getByRole('navigation').boundingBox();
      const inputBox = await a.page.getByPlaceholder('メッセージ').boundingBox();
      assert(listBox && inputBox && listBox.x + listBox.width <= inputBox.x, `list and chat overlap: ${JSON.stringify({ listBox, inputBox })}`);
      assert(!(await button(a.page, '戻る').count()), 'a back button in the desktop chat');

      // Alt+↑ and Alt+↓ move between chats; Ctrl+K goes to the search field.
      const titleNow = () => a.page.getByTestId('chat-title').innerText();
      const before = await titleNow();
      await a.page.keyboard.press('Alt+ArrowDown');
      await a.page.waitForFunction((t) => document.querySelector('[data-testid="chat-title"]')?.textContent !== t, before);
      const after = await titleNow();
      assert(['ばんり', 'ちあき'].includes(after) && after !== before, `Alt+↓ went to ${after}`);
      await a.page.keyboard.press('Alt+ArrowUp');
      await a.page.waitForFunction((t) => document.querySelector('[data-testid="chat-title"]')?.textContent === t, before);
      await a.page.keyboard.press('Control+k');
      assert(await a.page.getByRole('searchbox').evaluate((el) => el === document.activeElement), 'Ctrl+K did not focus the search field');

      // The details open beside the chat and Esc closes them.
      await button(a.page, 'メニュー').click();
      await infoArea(a.page).getByText('トークを削除').waitFor();
      assert(await a.page.getByPlaceholder('メッセージ').isVisible(), 'the chat is hidden by the details');
      await a.page.keyboard.press('Escape');
      await a.page.getByRole('complementary').waitFor({ state: 'detached', timeout: 5000 });

      // The mouse over a message shows its quick actions; リプライ starts a reply, Esc cancels it.
      await a.page.getByText('ばんりからの手紙', { exact: true }).hover();
      await a.page.getByTestId('hover-tools').waitFor();
      await a.page.getByTestId('hover-tools').getByRole('button', { name: 'リプライ' }).click();
      await a.page.getByTestId('replying').waitFor();
      await a.page.keyboard.press('Escape');
      await a.page.getByTestId('replying').waitFor({ state: 'detached', timeout: 5000 });

      // Enter sends, Shift+Enter starts a new line.
      const box = a.page.getByPlaceholder('メッセージ');
      await box.click();
      await a.page.keyboard.type('一行目');
      await a.page.keyboard.press('Shift+Enter');
      await a.page.keyboard.type('二行目');
      assert((await box.inputValue()) === '一行目\n二行目', `Shift+Enter: ${JSON.stringify(await box.inputValue())}`);
      await a.page.keyboard.press('Enter');
      await waitText(b.page, '二行目');

      // A file dropped on the chat asks first, then goes out as a file.
      await box.evaluate((el) => {
        const dt = new DataTransfer();
        dt.items.add(new File(['hello'], 'メモ.txt', { type: 'text/plain' }));
        for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      });
      await waitText(a.page, 'ばんりに送りますか？');
      await waitText(a.page, 'メモ.txt');
      await a.page.getByTestId('dialog').getByRole('button', { name: '送る', exact: true }).click();
      await waitText(b.page, 'メモ.txt');
      await shot(a.page, 'desktop', 'PC の広い画面');
      for (const u of [a, b, c]) await u.context.close();
    });

    if (!NARROW) await test('Settings screen: the gear opens the app settings and the account row opens the account settings, each covers everything right of the rail with its own bar on top, a screen inside has an arrow back, the close mark and Esc shut it, an address opens it on its page', async () => {
      const a = await person(browser, 'あゆみ');
      const b = await person(browser, 'ばんり');
      await befriend(b, a);
      await befriend(a, b);
      const p = a.page;
      const railShot = async (name) => {
        if (!process.env.RAIL_SHOTS) return;
        mkdirSync(process.env.RAIL_SHOTS, { recursive: true });
        await p.waitForTimeout(400);
        await p.screenshot({ path: join(process.env.RAIL_SHOTS, name) });
      };
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await p.getByText('ばんり', { exact: true }).first().click();
      await p.getByPlaceholder('メッセージ').waitFor();
      await railShot('20-設定を開く前.png');
      const chatUrl = p.url();
      const win = p.getByRole('region', { name: '設定' });
      const bar = win.getByRole('banner');
      // The account's settings: from the account row at the top of the list column. The bar says whose they are.
      await accountHead(p).click();
      await win.waitFor();
      await bar.getByRole('heading', { name: 'あゆみの設定', exact: true }).waitFor();
      assert(p.url() === chatUrl, 'opening the settings changed the address');
      for (const item of ['プロフィール', '通知', 'プライバシーとブロック', 'トーク', 'ほかの端末と鍵', '意見を送る']) await win.getByRole('button', { name: item, exact: true }).waitFor();
      // The app's items are not here, and the account's deep screens (the key, the devices) are not in the app's settings.
      for (const gone of ['画面の色', '利用規約とポリシー', 'アカウント']) assert((await win.getByRole('button', { name: gone, exact: true }).count()) === 0, `${gone} is in the account's settings`);
      // Everything right of the rail is the settings: the list and the chat are not on screen.
      assert(await p.evaluate(() => ['[data-testid="list-switch"]', '[placeholder="メッセージ"]'].every((q) => { const r = document.querySelector(q)?.getBoundingClientRect(); return !!r && !!document.elementFromPoint(r.x + 4, r.y + 4)?.closest('[aria-label="設定"]'); })), 'the list or the chat shows beside the settings');
      const box = await win.boundingBox();
      assert(box.x === 72 && box.x + box.width === (await p.evaluate(() => innerWidth)), `the settings do not fill the right of the rail: ${JSON.stringify(box)}`);
      // A screen inside opens on the right (the items stay), and the arrow goes back.
      await railShot('21-アカウントの設定.png');
      await win.getByRole('button', { name: 'プライバシーとブロック', exact: true }).click();
      await win.getByRole('button', { name: 'ブロックした人', exact: true }).click();
      await railShot('22-アカウントの設定の深い画面.png');
      await bar.getByRole('heading', { name: 'あゆみの設定', exact: true }).waitFor();
      await win.getByRole('button', { name: '戻る', exact: true }).click();
      await win.getByRole('button', { name: 'ブロックした人', exact: true }).waitFor();
      await win.getByRole('button', { name: 'ほかの端末と鍵', exact: true }).click();
      await win.getByRole('button', { name: 'ほかの端末で使う', exact: true }).waitFor();
      await win.getByRole('button', { name: 'ログイン中の端末と復旧', exact: true }).click();
      await waitText(p, '復旧');
      await railShot('23-ほかの端末と鍵の深い画面.png');
      assert((await win.getByRole('button', { name: 'ログアウト', exact: true }).count()) === 0, 'the account screen offers a logout (it is the app settings')
      await button(p, '設定を閉じる').click();
      await win.waitFor({ state: 'detached' });
      assert(p.url() === chatUrl && (await p.getByPlaceholder('メッセージ').isVisible()), 'the chat did not stay as it was');
      // The app's settings: from the gear. The bar says 設定, the items are the app's, and the account list is the first.
      await button(p, 'アプリの設定').click();
      await win.waitFor();
      await bar.getByRole('heading', { name: '設定', exact: true }).waitFor();
      for (const item of ['アカウント', '画面の色', '利用規約とポリシー']) await win.getByRole('button', { name: item, exact: true }).waitFor();
      for (const gone of ['プロフィール', '通知', 'ほかの端末と鍵']) assert((await win.getByRole('button', { name: gone, exact: true }).count()) === 0, `${gone} is in the app's settings`);
      await win.getByRole('button', { name: 'ログアウト（あゆみ）', exact: true }).waitFor();
      await win.getByRole('button', { name: 'アカウントを追加', exact: true }).waitFor();
      await railShot('24-アプリの設定.png');
      await p.keyboard.press('Escape');
      await win.waitFor({ state: 'detached' });
      assert(p.url() === chatUrl, 'Esc changed the address');
      // An address opens the account's settings on that page and leaves the chat list.
      await p.goto(ORIGIN + '/settings/talk');
      await win.getByText('未読数を表示').waitFor();
      await bar.getByRole('heading', { name: 'あゆみの設定', exact: true }).waitFor();
      await p.waitForFunction(() => location.pathname === '/');
      // A click on an account of the rail leaves the settings.
      await button(p, 'あゆみ').click();
      await win.waitFor({ state: 'detached' });
      for (const u of [a, b]) await u.context.close();
    });

    if (!NARROW) await test('Chat details column: the AI row opens inside the column, not over the chat, and the arrow goes back to the details', async () => {
      const a = await person(browser, 'あおい');
      const b = await person(browser, 'テストB');
      await befriend(b, a);
      await befriend(a, b);
      const p = a.page;
      await p.goto(ORIGIN + '/');
      await p.getByText('テストB').first().click();
      await button(p, 'メニュー').click();
      const info = p.getByRole('complementary');
      await info.getByText('通報').waitFor();
      const chatUrl = p.url();
      await info.getByRole('button', { name: 'AI', exact: true }).click();
      await info.getByText('AIに任せること').waitFor();
      assert(p.url() === chatUrl, 'the AI screen took the main column');
      assert(await p.getByPlaceholder('メッセージ').isVisible(), 'the chat is hidden by the AI screen');
      await info.getByRole('button', { name: '戻る', exact: true }).click();
      await info.getByText('通報').waitFor();
      for (const u of [a, b]) await u.context.close();
    });

    if (!NARROW) await test('Friend AI in the chat list: my AI is listed among the chats with a small AI tag, like a person', async () => {
      const a = await person(browser, 'あおい');
      const aiLink = `${ORIGIN}/i#${nip19.npubEncode(getPublicKey(generateSecretKey()))}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`;
      await befriendMyAi(a, aiLink);
      const p = a.page;
      await p.goto(ORIGIN + '/');
      await p.getByTestId('ai-tag-row').first().waitFor();
      assert((await p.getByTestId('desktop-ai-tag-row').count()) === 0 && (await p.getByTestId('phone-ai-tag-row').count()) === 0, 'an old tag is still shown');
      assert((await p.getByTestId('ai-tag-row').first().innerText()) === 'AI', 'the tag does not say AI');
      await a.context.close();
    });

    await test('Call button: the header offers voice and video, as LINE', async () => {
      const a = await person(browser, 'あん');
      const b = await person(browser, 'べん');
      await befriend(b, a);
      await befriend(a, b);
      await button(a.page, '通話').click();
      await a.page.getByTestId('call-menu').waitFor();
      assert(await button(a.page, '音声通話').isVisible(), 'no voice call in the menu');
      assert(await button(a.page, 'ビデオ通話').isVisible(), 'no video call in the menu');
      await shot(a.page, 'call-menu', 'トークの画面の電話のボタンを押した時（音声通話とビデオ通話を選ぶ）');
      await button(a.page, 'ビデオ通話').click();
      await waitText(b.page, 'ビデオ通話');
      await button(b.page, '拒否').click();
      await waitText(a.page, '応答がありません');
      for (const u of [a, b]) await u.context.close();
    });

    // RAIL_SHOTS=<folder> also saves screenshots of the rail, the 友だちAI tab, the API key AI's chat and its details.
    if (!NARROW) await test('Account rail: one button per account (the open one marked, the others with their unread count), ＋ adds one, the settings are one window, the API key AI is in the chats and has details like a chat', async () => {
      const railShot = async (page, name) => {
        if (!process.env.RAIL_SHOTS) return;
        mkdirSync(process.env.RAIL_SHOTS, { recursive: true });
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(process.env.RAIL_SHOTS, name) });
      };
      const a = await person(browser, 'テストA');
      const p = a.page;
      await p.route('https://api.anthropic.com/**', async (route) => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        const req = route.request();
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ content: [{ type: 'text', text: 'こんにちは。テストの答えです。' }] }) }).catch(() => {});
      });
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await waitAccount(p, 'テストA');
      // A second account through ＋ on the rail.
      assert(await button(p, 'テストA').isVisible(), 'no button for the open account');
      await button(p, 'アカウントを追加').click();
      await button(p, 'アカウントを作成').click();
      await button(p, 'パスキーを使わずに始める').click();
      await waitOpen(p);
      await p.goto(ORIGIN + '/add');
      await waitText(p, 'マイQRコード');
      await p.getByPlaceholder('自分の名前').fill('テストB');
      await p.goto(ORIGIN + '/');
      await waitAccount(p, 'テストB');
      await button(p, 'テストA').waitFor();
      assert(await button(p, 'テストB').getAttribute('aria-current') === 'true', 'the open account is not marked');
      assert((await button(p, 'テストA').getAttribute('aria-current')) === null, 'the other account is marked');
      await railShot(p, '01-アカウントの帯.png');
      // Another account's button switches to it.
      await button(p, 'テストA').click();
      await waitAccount(p, 'テストA');
      assert((await button(p, 'テストA').getAttribute('aria-current')) === 'true', 'the account did not switch');
      // Adding an account keeps the rail: the other accounts are one click away, and キャンセル goes back.
      await button(p, 'アカウントを追加').click();
      await button(p, 'アカウントを作成').waitFor();
      await button(p, 'パスキーでログイン').waitFor();
      // The rail is the way back: no キャンセル beside it, and no information sections below.
      assert((await button(p, 'キャンセル').count()) === 0, 'キャンセル shows beside the rail');
      assert(!(await text(p)).includes('いつもの機能はぜんぶあります'), 'the first screen shows the information sections');
      for (const name of ['テストA', 'テストB', 'アプリの設定']) assert(await button(p, name).first().isVisible(), `no ${name} on the rail while adding`);
      assert((await p.locator('[aria-current="true"]').count()) === 0, 'an account is marked while another is being added');
      assert((await button(p, 'テストB').getAttribute('title')) === 'テストB', 'the rail button has no tooltip');
      await railShot(p, '06-アカウントを追加.png');
      if (process.env.RAIL_SHOTS) await p.screenshot({ path: join(process.env.RAIL_SHOTS, '14-最初の画面.png') });
      await button(p, 'テストA').click();
      await waitAccount(p, 'テストA');
      await button(p, 'アカウントを追加').click();
      await button(p, 'テストB').click();
      await waitAccount(p, 'テストB');
      assert((await JSON.parse(await p.evaluate(() => localStorage.getItem('tegami.accounts'))).list.length) === 2, 'adding left an empty account in the list');
      await button(p, 'テストA').click();
      await waitAccount(p, 'テストA');
      // The open account's own button does nothing (the settings are on the account row and the gear): none opens.
      await button(p, 'テストA').click();
      await p.waitForTimeout(300);
      assert((await p.getByRole('region', { name: '設定' }).count()) === 0, 'the open account button opened the settings');
      // The app's settings (the gear): the items down the left, the accounts first.
      await button(p, 'アプリの設定').click();
      const win = p.getByRole('region', { name: '設定' });
      await win.waitFor();
      for (const item of ['アカウント', '画面の色', '利用規約とポリシー']) await win.getByRole('button', { name: item, exact: true }).first().waitFor();
      await win.getByRole('button', { name: '画面の色', exact: true }).click();
      await button(win, 'ダーク').waitFor();
      assert((await win.getByText('プロフィール').locator('visible=true').count()) === 0, 'account settings in the screen colors');
      await railShot(p, '07-画面の色.png');
      await win.getByRole('button', { name: 'アカウント', exact: true }).first().click();
      await button(win, 'ログアウト（テストA）').waitFor();
      assert((await button(win, 'ダーク').count()) === 0, 'the screen colors are still in the account item');
      await railShot(p, '08-アプリの設定のアカウント.png');
      // The account's settings (the account row, which the app settings cover: shut them first): its items, and the friend AIs of the account; adding one is on the add-a-friend screen, not here.
      await openSettingsWindow(p);
      await win.getByRole('button', { name: 'プロフィール', exact: true }).waitFor();
      assert((await button(win, 'ダーク').count()) === 0 && (await win.getByRole('button', { name: '画面の色', exact: true }).count()) === 0, 'the app items are in the account settings');
      await railShot(p, '08b-アカウントの設定.png');
      await win.getByRole('button', { name: '友だちAI', exact: true }).click();
      await waitText(p, 'すべての友だちAIの設定');
      assert((await text(p)).includes('友だちAIを追加') === false, 'the add row is still in the settings');
      await railShot(p, '02-友だちAIの設定.png');
      await p.keyboard.press('Escape');
      await win.waitFor({ state: 'detached' });
      assert((await listBtn(p, '友だちAI').count()) === 0, 'the list column has a 友だちAI tab');
      // 「デスクトップ版で追加」 outside the desktop app: says the desktop app is needed.
      await button(p, '友だち追加').click();
      await p.getByRole('button', { name: '友だちAI', exact: true }).click();
      await button(p, 'デスクトップ版で追加').click();
      await waitText(p, 'Windows か Mac に Tegami のデスクトップ版を入れると');
      await p.getByRole('main').getByRole('button', { name: 'デスクトップ版を入れる', exact: true }).waitFor();
      // The API key AI: in the chats as soon as its key is saved, with no messages, then its chat and its details.
      await p.goto(ORIGIN + '/ai/phone');
      await waitText(p, 'AnthropicのAPIキーを作る');
      await p.getByLabel('APIキー', { exact: true }).fill('sk-ant-test-0000000000000000wxyz');
      await button(p, 'APIキーを保存').click();
      await waitText(p, '最後の4文字：wxyz');
      await p.goto(ORIGIN + '/');
      await goList(p, 'トーク');
      await p.getByTestId('ai-tag-row').waitFor();
      await p.getByTestId('ai-tag-row').click();
      await p.getByPlaceholder('メッセージ').fill('こんにちは');
      await button(p, '送る').click();
      await button(p, '許可して送る').click();
      await waitText(p, 'こんにちは。テストの答えです。');
      assert((await button(p, 'トークを削除').count()) === 0, 'the delete link is still in the chat');
      await railShot(p, '03-APIキーのAIのトーク.png');
      await button(p, 'メニュー').click();
      await button(p, 'トークを削除').waitFor();
      await button(p, 'APIキーの設定').waitFor();
      await railShot(p, '04-APIキーのAIの詳細.png');
      await button(p, 'トークを削除').click();
      await waitText(p, 'この端末に残っているAIとのトークが消えます。戻せません。');
      await railShot(p, '05-トークを削除の確認.png');
      await button(p, '削除').click();
      await waitOpen(p);
      await goList(p, 'トーク');
      assert((await p.getByText('こんにちは。テストの答えです。').count()) === 0, 'the chat is still there after deleting');
      await a.context.close();
    });

    // RAIL_SHOTS=<folder> also saves 09-ロックの画面.png and 10-ロック中のアプリの設定.png.
    if (!NARROW) await test('Lock screen rail: the lock screen of a wide window has the account rail and the settings window with the app items only (no account needed)', async () => {
      const railShot = async (page, name) => {
        if (!process.env.RAIL_SHOTS) return;
        mkdirSync(process.env.RAIL_SHOTS, { recursive: true });
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(process.env.RAIL_SHOTS, name) });
      };
      const u = await newUser(browser);
      const p = u.page;
      const name = async (n) => {
        // A passkey account locks on a page load: unlock when the lock screen shows.
        await gotoOpen(p, '/add', 'マイQRコード');
        await p.getByPlaceholder('自分の名前').fill(n);
      };
      await button(p, 'アカウントを作成').click();
      await waitOpen(p);
      await name('テストA');
      await button(p, 'アカウントを追加').click();
      await button(p, 'アカウントを作成').click();
      await waitOpen(p);
      await name('テストB');
      await waitAccount(p, 'テストB');
      await p.goto(ORIGIN + '/');
      await button(p, 'ロックを解除').waitFor();
      for (const n of ['テストA', 'テストB', 'アプリの設定', 'アカウントを追加']) assert(await button(p, n).first().isVisible(), `no ${n} on the rail of the lock screen`);
      assert((await button(p, 'アカウントを切り替える').count()) === 0, 'アカウントを切り替える shows on the lock screen beside the rail');
      assert((await button(p, 'テストB').getAttribute('aria-current')) === 'true', 'the open account is not marked on the lock screen');
      assert(!(await text(p)).includes('いつもの機能はぜんぶあります'), 'the lock screen shows the information sections');
      await railShot(p, '09-ロックの画面.png');
      await button(p, 'アプリの設定').click();
      const win = p.getByRole('region', { name: '設定' });
      await win.getByRole('button', { name: '画面の色', exact: true }).waitFor();
      assert((await button(p, 'アプリの設定').getAttribute('aria-current')) === 'page', 'the gear is not marked');
      // The accounts are the app's own item (a locked one asks to log in); the account's items are not shown while it is locked; the terms and the policy open inside the window.
      await win.getByRole('button', { name: 'アカウント', exact: true }).first().waitFor();
      for (const gone of ['プロフィール', '通知']) assert((await win.getByRole('button', { name: gone, exact: true }).count()) === 0, `${gone} shows while locked`);
      await win.getByRole('button', { name: '利用規約とポリシー', exact: true }).click();
      await win.getByRole('button', { name: '利用規約', exact: true }).click();
      await win.getByRole('button', { name: '戻る', exact: true }).waitFor();
      await railShot(p, '10-ロック中の設定.png');
      await p.keyboard.press('Escape');
      await win.waitFor({ state: 'detached' });
      await button(p, 'ロックを解除').waitFor();
      // Another account's button switches to it (still locked).
      await button(p, 'テストA').click();
      await waitAccount(p, 'テストA');
      await button(p, 'ロックを解除').waitFor();
      await button(p, 'ロックを解除').click();
      await waitOpen(p);
      await u.context.close();
    });

    // Two plain (passkey-less) accounts: テストA is the first, テストB is open.
    const twoAccounts = async () => {
      const u = await newUser(browser, { prf: false });
      const p = u.page;
      await button(p, 'アカウントを作成').click();
      await button(p, 'パスキーを使わずに始める').click();
      await waitOpen(p);
      await p.goto(ORIGIN + '/add');
      await waitText(p, 'マイQRコード');
      await p.getByPlaceholder('自分の名前').fill('テストA');
      await p.goto(ORIGIN + '/');
      await waitAccount(p, 'テストA');
      await button(p, 'アカウントを追加').click();
      await button(p, 'アカウントを作成').click();
      await button(p, 'パスキーを使わずに始める').click();
      await waitOpen(p);
      await p.goto(ORIGIN + '/add');
      await waitText(p, 'マイQRコード');
      await p.getByPlaceholder('自分の名前').fill('テストB');
      await p.goto(ORIGIN + '/');
      await waitAccount(p, 'テストB');
      return u;
    };

    if (!NARROW) await test('Account rail: an account whose line is missing from the list (its key is still stored) is listed again at startup', async () => {
      const u = await twoAccounts();
      const p = u.page;
      // The line of the second account is lost from the list; its keys stay in storage.
      await p.evaluate(() => {
        const i = JSON.parse(localStorage.getItem('tegami.accounts'));
        localStorage.setItem('tegami.accounts', JSON.stringify({ ...i, current: 'main', list: i.list.filter((a) => a.id === 'main') }));
      });
      assert((await p.evaluate(() => Object.keys(localStorage).filter((k) => /^tegami@.+\.(vault|device|account)$/.test(k)).length)) > 0, 'the second account has no key in storage');
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await button(p, 'テストA').waitFor();
      assert((await p.evaluate(() => JSON.parse(localStorage.getItem('tegami.accounts')).list.length)) === 2, 'the account is not listed again');
      await button(p, '名前なし').click();
      await waitAccount(p, 'テストB');
      await button(p, 'テストA').waitFor();
      await button(p, 'テストB').waitFor();
      await u.context.close();
    });

    // RAIL_SHOTS=<folder> also saves 11-ロック中の印.png and 12-このパソコンの友だちAIのボタン.png.
    if (!NARROW) await test('Account rail in the desktop app: a locked account has a lock mark, and the settings window has the friend AIs of this computer (a red dot on the gear when one is in trouble)', async () => {
      const railShot = async (page, name) => {
        if (!process.env.RAIL_SHOTS) return;
        mkdirSync(process.env.RAIL_SHOTS, { recursive: true });
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(process.env.RAIL_SHOTS, name) });
      };
      const u = await twoAccounts();
      const p = u.page;
      assert((await p.getByRole('button', { name: /^このパソコンの友だちAI/ }).count()) === 0 && (await p.getByLabel('テストA ロック中').count()) === 0, 'desktop-only marks in a browser');
      // What the desktop app's preload (desktop/preload.js) offers: the first account is locked, one friend AI is in trouble.
      await u.context.addInitScript(() => {
        window.tegamiDesktop = {
          desktop: true,
          lockedByAccount: (cb) => { cb({ main: true }); return () => {}; },
          aiWarning: (cb) => { cb(true); return () => {}; },
          openAi: (w) => { window.__openAi = w; },
          placeAi: (r) => { window.__placed = r; (window.__placedLog = window.__placedLog || []).push(r); },
          reportLocked: () => {},
        };
      });
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await button(p, 'テストA ロック中').waitFor();
      assert((await button(p, 'テストB').count()) === 1, 'the unlocked account has a lock mark');
      await railShot(p, '11-ロック中の印.png');
      await p.getByLabel('問題があります').first().waitFor();
      assert((await button(p, 'このパソコンの友だちAI').count()) === 0, 'the friend AI button is still on the rail');
      // The app settings' item holds the desktop app's friend AI screen in its right side: the page tells where (below the bar, right of the items), and takes it away when the item is left.
      await openItem(p, 'このパソコンの友だちAI');
      const win = p.getByRole('region', { name: '設定' });
      await p.waitForFunction(() => !!window.__placed);
      const slot = await p.evaluate(() => window.__placed);
      const box = await win.boundingBox();
      assert(slot.x >= box.x + 240 && slot.y >= box.y + 56 && slot.x + slot.width <= box.x + box.width + 1 && slot.y + slot.height <= box.y + box.height + 1 && slot.width > 300 && slot.height > 300, `the place of the AI screen is wrong: ${JSON.stringify(slot)} in ${JSON.stringify(box)}`);
      await railShot(p, '12-このパソコンの友だちAIの行.png');
      assert((await p.evaluate(() => window.__openAi)) === undefined, 'the item went to the full-screen friend AI screen');
      assert(await win.isVisible() && (await win.getByRole('button', { name: '画面の色', exact: true }).isVisible()), 'the settings went away for the friend AI screen');
      // The window follows a new size.
      await p.setViewportSize({ width: 1100, height: 700 });
      await p.waitForFunction((w) => window.__placed.width !== w, slot.width);
      // Another item takes the screen away.
      await win.getByRole('button', { name: '画面の色', exact: true }).click();
      await p.waitForFunction(() => window.__placed === null);
      await u.context.close();
    });

    await test('Remove from this device: one of two accounts goes with its storage, the other stays; the last one leaves the first screen', async () => {
      const u = await person(browser, 'いち');
      const x = generateSecretKey();
      await befriend(u, `https://app.tegami.chat/i#${nip19.npubEncode(getPublicKey(x))}&n=${encodeURIComponent('えっくす')}`);
      await relaySend(x, wrapTo(x, u.hex, rumorTo(x, u.hex, 'いちさんへの手紙')));
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, 'いちさんへの手紙');
      // With one account, the list offers no removing (settings has "ログアウト").
      await openSettings(u.page, 'アカウント');
      await waitText(u.page, '使用中');
      // A phone's list offers removing only with more than one account (the account page has the logout); the desktop's app settings have it for every account.
      assert((await u.page.getByRole('button', { name: /^ログアウト（/ }).count()) === (NARROW ? 0 : 1), 'removing offered in the list with one account');
      await button(u.page, 'アカウントを追加').last().click();
      await button(u.page, 'アカウントを作成').click();
      await button(u.page, 'パスキーを使わずに始める').click();
      await waitOpen(u.page);
      await u.page.goto(ORIGIN + '/add');
      await waitText(u.page, 'マイQRコード');
      await u.page.getByPlaceholder('自分の名前').fill('に');
      if (NARROW) await u.page.goto(ORIGIN + '/settings/account');
      else await openAccountPage(u.page);
      await waitText(u.page, '使用中');
      await shot(u.page, 'account-list-remove', '設定のアカウントの一覧（2つある時は、それぞれに「ログアウト」）');
      const before = await storage(u.page);
      assert((await sealedNames(u.page)).includes('tegami.messages') && Object.keys(before).some((k) => k.startsWith('tegami@')), 'setup: both accounts keep storage');
      // Remove the first account (not the open one) from the list.
      await button(u.page, 'ログアウト（いち）').click();
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      await shot(u.page, 'account-remove-dialog', '一覧の「ログアウト」を押した時の確認');
      await u.page.getByTestId('dialog').getByRole('button', { name: 'キャンセル', exact: true }).click();
      assert((await sealedNames(u.page)).includes('tegami.messages'), 'cancel removed the account');
      await button(u.page, 'ログアウト（いち）').click();
      await u.page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
      for (let i = 0; i < 50 && (await sealedNames(u.page)).some((n) => n.startsWith('tegami.')); i++) await new Promise((r) => setTimeout(r, 100));
      assert(!(await sealedNames(u.page)).some((n) => n.startsWith('tegami.')), 'the removed account kept its messages');
      let s = await storage(u.page);
      const left = Object.keys(s).filter((k) => k.startsWith('tegami.') && !['tegami.accounts', 'tegami.theme', 'tegami.crashReports', 'tegami.filesSealed'].includes(k));
      assert(left.length === 0, `the first account left storage behind: ${left}`);
      assert(JSON.parse(s['tegami.accounts']).list.length === 1, `account list: ${s['tegami.accounts']}`);
      assert(Object.keys(s).some((k) => k.startsWith('tegami@') && k.endsWith('.device')), 'the open account lost its key');
      await waitText(u.page, '使用中');
      assert(!(await text(u.page)).includes('いち'), 'the removed account is still listed');
      // The one left is removed from settings: the first screen, with nothing kept.
      // This one has no passkey to log back in with: the code is shown first, and 保管しました logs out.
      await startLogout(u.page);
      await waitText(u.page, 'この端末から、このアカウントとトーク履歴が消えます。ログインし直すと、30日以内のトークは戻ります。復旧コードかパスキーが無いと、このアカウントに戻れません。');
      await shot(u.page, 'remove-here-dialog', '設定の「ログアウト」を押した時の確認。どの端末でも同じ');
      await button(u.page, '復旧コードを表示').click();
      await waitText(u.page, 'パスワード管理アプリか紙に保管してください');
      await button(u.page, '保管しました').click();
      await button(u.page, 'アカウントを作成').waitFor({ timeout: 10000 });
      s = await storage(u.page);
      assert(!Object.keys(s).some((k) => k.endsWith('.device') || k.endsWith('.messages') || k.endsWith('.contacts')), `storage left: ${Object.keys(s)}`);
      assert((await sealedNames(u.page)).length === 0, `encrypted records left: ${await sealedNames(u.page)}`);
      assert(JSON.parse(s['tegami.accounts']).list.length === 1, 'the new empty account is not alone');
      // The account itself is still on the relay (only this device forgot it).
      const members = await (await fetch(`http://localhost:${RELAY_PORT}/_members`)).json();
      assert(members.some((m) => m.pubkey === u.hex), 'removing from this device deleted the account on the relay');
      await u.context.close();
    });

    await test('Devices: my devices list each other; 「ログアウト」 asks another one to remove the account; the asked device does', async () => {
      const sk = generateSecretKey();
      const device = async () => {
        const u = await newUser(browser, { authenticator: false });
        await u.page.evaluate((h) => localStorage.setItem('tegami.account', JSON.stringify({ secretHex: h })), Buffer.from(sk).toString('hex'));
        await u.page.reload();
        await waitOpen(u.page);
        return u;
      };
      const a = await device();
      const a2 = await device();
      await gotoOpen(a.page, '/settings/account', 'ログイン中の端末');
      // Each lists the other (a record goes out a moment after opening and arrives through the relay).
      await a.page.getByTestId('device-this').waitFor();
      await a.page.waitForFunction(() => document.querySelectorAll('[data-testid^="device-"]').length >= 2, null, { timeout: 20000 });
      const row = await a.page.getByTestId('device-this').innerText();
      assert(row.includes('この端末') && row.includes('最後に使った日時'), `this device's row: ${row}`);
      await shot(a.page, 'devices-list', '設定のアカウントの「ログイン中の端末」。この端末とほかの端末が並ぶ');
      await gotoOpen(a2.page, '/settings/account', 'ログイン中の端末');
      await a2.page.waitForFunction(() => document.querySelectorAll('[data-testid^="device-"]').length >= 2, null, { timeout: 20000 });
      // Ask the other one to log out.
      await a.page.getByRole('button', { name: /からログアウト$/ }).click();
      await waitText(a.page, 'は、次にTegamiを開いた時にログアウトします。');
      await shot(a.page, 'devices-logout-dialog', '他の端末の「ログアウト」を押した時の確認');
      await a.page.getByTestId('dialog').getByRole('button', { name: 'ログアウト', exact: true }).click();
      await waitText(a.page, '次に開いた時にログアウト');
      // The asked device removes the account from itself the next time it hears (it is open, so at once).
      await button(a2.page, 'アカウントを作成').waitFor({ timeout: 20000 });
      assert((await sealedNames(a2.page)).length === 0, 'the asked device kept its records');
      // The device that asked is still logged in.
      assert(!(await text(a.page)).includes('アカウントを作成'), 'the device that asked was logged out');
      for (const u of [a, a2]) await u.context.close();
    });

    await test('Move to a new key: the old key is stopped on the relay, the friend is told but keeps the old key until they press 切り替える, then the chat carries on under the new key', async () => {
      const a = await person(browser, 'ひっこし');
      const b = await person(browser, 'ともだち');
      await befriend(a, b);
      await befriend(b, a);
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await a.page.getByPlaceholder('メッセージ').fill('ひっこし前の手紙');
      await a.page.keyboard.press('Enter');
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, 'ひっこし前の手紙');
      await a.page.goto(ORIGIN + '/settings/account');
      await button(a.page, '新しいアカウントに引っ越す').click();
      await waitText(a.page, '新しいアカウントに引っ越しますか？');
      await shot(a.page, 'move-dialog', '設定の「新しいアカウントに引っ越す」を押した時の確認（元に戻せない）');
      await a.page.getByTestId('dialog').getByRole('button', { name: '引っ越す', exact: true }).click();
      await waitText(a.page, '新しいアカウントに引っ越します');
      await button(a.page, 'この端末で使う').click();
      await button(a.page, 'パスキーを使わずに始める').click();
      await waitOpen(a.page);
      const newHex = JSON.parse((await storage(a.page))['tegami.accounts']).list.map((x) => x.pubkey).filter(Boolean).find((x) => x !== a.hex);
      assert(newHex && newHex !== a.hex, 'the new account has no key of its own');
      // The old key is stopped on the relay and forgotten here.
      let gone = false;
      for (let i = 0; i < 100 && !gone; i++) {
        gone = (await (await fetch(`http://localhost:${RELAY_PORT}/_deleted`)).json()).includes(a.hex);
        if (!gone) await new Promise((r) => setTimeout(r, 200));
      }
      assert(gone, 'the old key was not deleted on the relay');
      // The app forgets the old account here only once the relay's answer is back, a moment after the relay has it.
      await a.page.waitForFunction(() => JSON.parse(localStorage.getItem('tegami.accounts')).list.length === 1, null, { timeout: 10000 }).catch(() => {});
      const list = JSON.parse((await storage(a.page))['tegami.accounts']).list;
      assert(list.length === 1 && list[0].pubkey !== a.hex, `accounts after the move: ${JSON.stringify(list)}`);
      // My side: the friend and the old messages came along.
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(a.page, 'ひっこし前の手紙');
      // The friend is told, and nothing changes for them yet.
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await b.page.getByTestId('move-notice').waitFor({ timeout: 20000 });
      assert((await b.page.getByTestId('move-notice').innerText()).includes('新しいアカウントに引っ越したと知らせています'), 'the notice does not say it');
      await shot(b.page, 'move-notice', '友だちの画面。引っ越した知らせと、「切り替える」');
      const contacts = async () => JSON.parse(await b.page.evaluate(() => __tegamiStore.getItem('tegami.contacts') || '[]')).map((c) => c.pubkey);
      assert((await contacts()).includes(a.hex) && !(await contacts()).includes(newHex), 'the contact changed before 切り替える');
      await button(b.page, '切り替える').click();
      await b.page.waitForURL(new RegExp(newHex));
      assert((await contacts()).includes(newHex) && !(await contacts()).includes(a.hex), 'the contact did not change to the new key');
      await waitText(b.page, 'ひっこし前の手紙');
      for (const u of [a, b]) await u.context.close();
    });

    await test('Delete account: the relay forgets the key, its backup and its mailbox; another device of it is told; messages to it are not kept', async () => {
      const sk = generateSecretKey();
      const hex = getPublicKey(sk);
      const device = async () => {
        const u = await newUser(browser, { authenticator: false });
        await u.page.evaluate((h) => localStorage.setItem('tegami.account', JSON.stringify({ secretHex: h })), Buffer.from(sk).toString('hex'));
        await u.page.reload();
        await waitOpen(u.page);
        return u;
      };
      const a = await device();
      const a2 = await device();
      const b = await person(browser, 'ともだち');
      await befriend(b, `https://app.tegami.chat/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent('けすひと')}`);
      await b.page.getByPlaceholder('メッセージ').fill('まだ読んでいない手紙');
      await b.page.keyboard.press('Enter');
      for (let i = 0; i < 50 && !(await envelopesFor(hex)).length; i++) await new Promise((r) => setTimeout(r, 100));
      assert((await envelopesFor(hex)).length > 0, 'setup: no envelope waiting');
      // A recovery code (its backup is signed with a key from the code, not the account key).
      await a.page.goto(ORIGIN + '/settings/account');
      await button(a.page, '復旧コードを作る').click();
      await button(a.page, '保管しました').click();
      const backups = async () => (await (await fetch(`http://localhost:${RELAY_PORT}/_backups`)).json()).length;
      const backupsBefore = await backups();
      assert(backupsBefore >= 1, 'setup: no backup');
      await toSettingsList(a.page);
      await a.page.getByRole('button', { name: 'プロフィール', exact: true }).last().click();
      await a.page.getByPlaceholder('名前', { exact: true }).fill('けすひと');
      if (NARROW) {
        await button(a.page, '戻る').click();
        await a.page.getByRole('button', { name: 'アカウント', exact: true }).last().click();
      } else {
        await a.page.getByRole('button', { name: 'ほかの端末と鍵', exact: true }).click();
        await a.page.getByRole('button', { name: 'ログイン中の端末と復旧', exact: true }).click();
      }
      await button(a.page, 'アカウントを削除').click();
      await waitText(a.page, 'けすひとのアカウントを削除しますか？');
      await shot(a.page, 'delete-account-dialog', '設定の「アカウントを削除」を押した時の確認（元に戻せない）');
      await a.page.getByTestId('dialog').getByRole('button', { name: '削除', exact: true }).click();
      await button(a.page, 'アカウントを作成').waitFor({ timeout: 15000 });
      const deleted = await (await fetch(`http://localhost:${RELAY_PORT}/_deleted`)).json();
      assert(deleted.includes(hex), 'the relay did not delete the account');
      const members = await (await fetch(`http://localhost:${RELAY_PORT}/_members`)).json();
      assert(!members.some((m) => m.pubkey === hex), 'still registered');
      assert((await envelopesFor(hex)).length === 0, 'envelopes for the deleted account are still kept');
      assert((await backups()) === backupsBefore - 1, 'the recovery backup is still on the relay');
      const s = await storage(a.page);
      assert(!Object.keys(s).some((k) => k.endsWith('.device') || k.endsWith('.messages') || k.endsWith('.recovery')), `storage left: ${Object.keys(s)}`);
      assert((await sealedNames(a.page)).length === 0, `encrypted records left: ${await sealedNames(a.page)}`);
      // A message sent now is not kept for it.
      await b.page.getByPlaceholder('メッセージ').fill('もう届かない手紙');
      await b.page.keyboard.press('Enter');
      await new Promise((r) => setTimeout(r, 800));
      assert((await envelopesFor(hex)).length === 0, 'a message to a deleted account was kept');
      // The other device learns it when it asks the relay, and can remove it there.
      await a2.page.reload();
      await waitText(a2.page, 'このアカウントは削除済みです。');
      await shot(a2.page, 'deleted-elsewhere', 'ほかの端末でアカウントが削除された時');
      await button(a2.page, 'ログアウト').click();
      await button(a2.page, 'アカウントを作成').waitFor({ timeout: 10000 });
      for (const u of [a, a2, b]) await u.context.close();
    });

    await test('Feedback: Tegamiへの意見 in settings opens a chat with the official account; listed only once opened; the operator reads it and replies', async () => {
      const u = await person(browser, 'いけん');
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      assert(!(await text(u.page)).includes('Tegamiへの意見'), 'listed before it was opened');
      await openSettings(u.page);
      await button(u.page, '意見を送る').click();
      await u.page.getByPlaceholder('メッセージ').waitFor();
      assert((await u.page.getByTestId('chat-title').last().innerText()) === 'Tegamiへの意見', 'the chat title is not Tegamiへの意見');
      assert(!(await text(u.page)).includes('友だちに追加'), 'the official account is offered as a friend to add');
      await u.page.getByPlaceholder('メッセージ').fill('通知の音を選べるようにしてほしいです');
      await u.page.keyboard.press('Enter');
      const got = await inboxOf(FEEDBACK_SK, (ms) => ms.some((m) => m.content === '通知の音を選べるようにしてほしいです'));
      assert(got.some((m) => m.pubkey === u.hex), 'the message did not come from the account');
      await shot(u.page, 'feedback-chat', '設定の「Tegamiへの意見」から開いたトーク');
      // The operator answers with the official key: it shows in the same chat, not with strangers.
      await relaySend(FEEDBACK_SK, wrapTo(FEEDBACK_SK, u.hex, rumorTo(FEEDBACK_SK, u.hex, 'ご意見ありがとうございます')));
      await waitText(u.page, 'ご意見ありがとうございます');
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, 'Tegamiへの意見');
      assert(!(await text(u.page)).includes('知らない人から'), 'the official account went to strangers');
      await shot(u.page, 'feedback-in-list', 'トーク一覧（開いた後に「Tegamiへの意見」が並ぶ）');
      // Another account that never opened it does not list it.
      const v = await person(browser, 'ほか');
      await v.page.goto(ORIGIN + '/');
      await waitOpen(v.page);
      assert(!(await text(v.page)).includes('Tegamiへの意見'), 'listed for an account that never opened it');
      for (const w of [u, v]) await w.context.close();
    });


    // ---------- what the device keeps is encrypted (src/lib/at-rest.ts) ----------

    /** The keys of one IndexedDB store, read straight from the page. */
    const idbKeys = (page, db, store) =>
      page.evaluate(
        ([db, store]) =>
          new Promise((ok, fail) => {
            const r = indexedDB.open(db, 1);
            r.onupgradeneeded = () => r.result.createObjectStore(store);
            r.onerror = () => fail(r.error);
            r.onsuccess = () => {
              const g = r.result.transaction(store).objectStore(store).getAllKeys();
              g.onsuccess = () => {
                r.result.close();
                ok(g.result);
              };
              g.onerror = () => fail(g.error);
            };
          }),
        [db, store],
      );
    const SEALED_IN_LS = /^tegami(@[0-9a-f]+)?\.(messages|contacts|groups|outbox|blocked|deleted|readAt|cleared|sync|syncSent|stamps|stampsUsed|avatar|historyPending|noaiChats|ai\.(log|proposals|peerNames|groups|ownerCards|sent))$/;
    const savedHas = (page, name, part) =>
      page.waitForFunction(([n, p]) => (__tegamiStore.getItem(n) ?? '').includes(p), [name, part], { timeout: 15000 });

    await test('At rest: messages and friends are kept encrypted, come back after a reload, and plain data from the earlier version is moved in', async () => {
      const u = await person(browser, 'ほぞん');
      const x = generateSecretKey();
      await relaySend(x, wrapTo(x, u.hex, rumorTo(x, u.hex, 'ひみつの手紙A')));
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, '知らない人から');
      await savedHas(u.page, 'tegami.messages', 'ひみつの手紙A');
      // A friend, and a message from me.
      const b = await person(browser, 'ほぞんの友');
      await befriend(u, b);
      await u.page.getByPlaceholder('メッセージ').fill('おくった手紙B');
      await u.page.keyboard.press('Enter');
      await savedHas(u.page, 'tegami.messages', 'おくった手紙B');
      await savedHas(u.page, 'tegami.contacts', 'ほぞんの友');
      await u.page.evaluate(() => __tegamiStore.flush());
      // Nothing of it is plain text: not in localStorage, not in the raw bytes of the store.
      for (const w of ['ひみつの手紙A', 'おくった手紙B', 'ほぞんの友']) {
        const found = await leaks(u.page, w);
        assert(!found.length, `${w} is kept as plain text: ${found}`);
      }
      const ls = await storage(u.page);
      assert(!Object.keys(ls).some((k) => SEALED_IN_LS.test(k)), `names kept in localStorage: ${Object.keys(ls).filter((k) => SEALED_IN_LS.test(k))}`);
      const names = await sealedNames(u.page);
      assert(names.includes('tegami.messages') && names.includes('tegami.contacts'), `records: ${names}`);
      // The key is not kept: nothing of it in localStorage or the store (it is made again from the secret key).
      assert(!Object.entries(ls).some(([k, v]) => /at-rest|hkdf/i.test(k + v)), 'a key was kept in localStorage');

      // A reload: opened again, everything is back.
      await u.page.reload();
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await savedHas(u.page, 'tegami.messages', 'おくった手紙B');
      await savedHas(u.page, 'tegami.messages', 'ひみつの手紙A');
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, '知らない人から');
      await u.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(u.page, 'おくった手紙B');

      // The earlier version kept these as plain JSON in localStorage: put them back that way. What is stored
      // is changed from a file of the same address, where the app does not run: the open app holds its list
      // and writes it again (the first look at the outbox, a new message), at whatever moment that comes.
      const leaveApp = () => u.page.goto(ORIGIN + '/icon-192.png');
      const saved = await u.page.evaluate(() => Object.fromEntries(['messages', 'contacts'].map((n) => [n, __tegamiStore.getItem(`tegami.${n}`)])));
      await leaveApp();
      await u.page.evaluate(
        (saved) =>
          new Promise((ok, fail) => {
            const r = indexedDB.open('tegami-store', 1);
            r.onsuccess = () => {
              const tx = r.result.transaction('records', 'readwrite');
              for (const n of Object.keys(saved)) tx.objectStore('records').delete(`tegami.${n}`);
              tx.oncomplete = () => {
                r.result.close();
                for (const [n, v] of Object.entries(saved)) localStorage.setItem(`tegami.${n}`, v);
                ok();
              };
              tx.onerror = () => fail(tx.error);
            };
            r.onerror = () => fail(r.error);
          }),
        saved,
      );
      assert(JSON.parse((await storage(u.page))['tegami.messages']).length >= 2, 'setup: no plain messages');
      assert(!(await sealedNames(u.page)).includes('tegami.messages'), 'setup: the encrypted record is still there');
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await savedHas(u.page, 'tegami.messages', 'おくった手紙B');
      await u.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(u.page, 'おくった手紙B');
      await u.page.evaluate(() => __tegamiStore.flush());
      const after = await storage(u.page);
      assert(!Object.keys(after).some((k) => SEALED_IN_LS.test(k)), `plain copies left: ${Object.keys(after).filter((k) => SEALED_IN_LS.test(k))}`);
      assert((await sealedNames(u.page)).includes('tegami.messages'), 'the messages were not moved into the encrypted store');
      for (const w of ['ひみつの手紙A', 'おくった手紙B']) assert(!(await leaks(u.page, w)).length, `${w} is plain after the move`);

      // A record moved to another name (or another account) cannot be read; the app starts without it and does not break.
      await leaveApp();
      await u.page.evaluate(
        () =>
          new Promise((ok, fail) => {
            const r = indexedDB.open('tegami-store', 1);
            r.onsuccess = () => {
              const tx = r.result.transaction('records', 'readwrite');
              const s = tx.objectStore('records');
              const g = s.get('tegami.messages');
              g.onsuccess = () => s.put(g.result, 'tegami.contacts');
              tx.oncomplete = () => {
                r.result.close();
                ok();
              };
              tx.onerror = () => fail(tx.error);
            };
            r.onerror = () => fail(r.error);
          }),
      );
      await u.page.goto(ORIGIN + '/');
      await waitOpen(u.page);
      await savedHas(u.page, 'tegami.messages', 'ひみつの手紙A');
      assert((await u.page.evaluate(() => __tegamiStore.getItem('tegami.contacts'))) === null, 'a record under another name was read');
      await u.page.goto(ORIGIN + '/');
      await waitText(u.page, '知らない人から');
      for (const w of [u, b]) await w.context.close();
    });

    await test('At rest: with a passkey nothing is read before the passkey opens the account, and a save made before then does not erase it', async () => {
      const u = await newUser(browser);
      await button(u.page, 'アカウントを作成').click();
      await waitOpen(u.page);
      await button(u.page, '友だち追加').click();
      await waitText(u.page, 'マイQRコード');
      const hex = nip19.decode((await text(u.page)).match(/https:\/\/app\.tegami\.chat\/i#\S+/)[0].match(/npub1[0-9a-z]+/)[0]).data;
      const x = generateSecretKey();
      await relaySend(x, wrapTo(x, hex, rumorTo(x, hex, '鍵の前の手紙')));
      await u.page.goBack();
      await waitText(u.page, '知らない人から');
      await savedHas(u.page, 'tegami.messages', '鍵の前の手紙');
      await u.page.evaluate(() => __tegamiStore.flush());
      await u.page.reload();
      await button(u.page, 'ロックを解除').waitFor();
      // Locked: nothing can be read here, and a save is dropped (the screen has not loaded).
      assert((await u.page.evaluate(() => __tegamiStore.open())) === false, 'open before the passkey');
      assert((await u.page.evaluate(() => __tegamiStore.getItem('tegami.messages'))) === null, 'messages read before the passkey');
      await u.page.evaluate(() => {
        __tegamiStore.setItem('tegami.messages', '[]');
        __tegamiStore.setItem('tegami.contacts', '[]');
        return __tegamiStore.flush();
      });
      assert((await sealedNames(u.page)).includes('tegami.messages'), 'a save before the passkey erased the record');
      assert(!(await leaks(u.page, '鍵の前の手紙')).length, 'the message is plain text');
      await button(u.page, 'ロックを解除').click();
      await waitOpen(u.page);
      await savedHas(u.page, 'tegami.messages', '鍵の前の手紙');
      await waitText(u.page, '知らない人から');
      await u.context.close();
    });

    await test('At rest: kept photos are encrypted, an account keeps its own, and plain ones from before are moved in', async () => {
      const a = await person(browser, 'しゃしん');
      const b = await person(browser, 'しゃしんの友');
      await befriend(b, a);
      await befriend(a, b);
      const png = Buffer.from(
        await a.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 800;
          c.height = 600;
          const g = c.getContext('2d');
          g.fillStyle = '#2f6fb5';
          g.fillRect(0, 0, 800, 600);
          g.fillStyle = '#ffffff';
          g.fillRect(100, 100, 300, 200);
          return c.toDataURL('image/png').split(',')[1];
        }),
        'base64',
      );
      const chooser = a.page.waitForEvent('filechooser');
      await button(a.page, '写真').click();
      await (await chooser).setFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
      await a.page.locator('img[alt="写真"]').first().waitFor({ timeout: 15000 });
      await a.page.waitForFunction(() => (__tegamiStore.getItem('tegami.messages') ?? '').includes('"file"'), null, { timeout: 15000 });
      const id = await a.page.evaluate(() => JSON.parse(__tegamiStore.getItem('tegami.messages')).find((m) => m.file).id);
      await a.page.evaluate(() => __tegamiStore.flush());
      const kept = await idbKeys(a.page, 'tegami-files', 'files');
      assert(kept.includes(`main|${id}`), `the kept photo is not under the account's name: ${kept}`);
      assert(!kept.includes(id), 'a plain copy is kept too');
      // The saved image is JPEG or PNG; neither signature may appear in what is stored.
      for (const sig of ['IHDR', 'JFIF', 'Exif']) assert(!(await leaks(a.page, sig)).length, `an image is kept as it is (${sig}): ${await leaks(a.page, sig)}`);
      // It still shows after a reload (decrypted from the kept copy).
      await a.page.reload();
      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await a.page.waitForFunction(() => {
        const i = document.querySelector('img[alt="写真"]');
        return i && i.complete && i.naturalWidth > 0;
      }, null, { timeout: 15000 });

      // A plain copy from before the encryption (a Blob under the message id, and the list of accounts done not yet written).
      await a.page.evaluate(
        ([id]) =>
          new Promise((ok, fail) => {
            localStorage.removeItem('tegami.filesSealed');
            const r = indexedDB.open('tegami-files', 1);
            r.onsuccess = () => {
              const tx = r.result.transaction('files', 'readwrite');
              const s = tx.objectStore('files');
              const g = s.get(`main|${id}`);
              g.onsuccess = () => {
                // The plain copy is the real image: taken from the page's own picture.
                const c = document.createElement('canvas');
                c.width = 20;
                c.height = 20;
                c.toBlob((blob) => {
                  const tx2 = r.result.transaction('files', 'readwrite');
                  tx2.objectStore('files').delete(`main|${id}`);
                  tx2.objectStore('files').put(blob, id);
                  tx2.objectStore('files').put(new Blob(['not mine'], { type: 'image/png' }), 'someone-elses-file');
                  tx2.oncomplete = () => {
                    r.result.close();
                    ok();
                  };
                  tx2.onerror = () => fail(tx2.error);
                }, 'image/png');
              };
              tx.onerror = () => fail(tx.error);
            };
            r.onerror = () => fail(r.error);
          }),
        [id],
      );
      assert((await idbKeys(a.page, 'tegami-files', 'files')).includes(id), 'setup: no plain copy');
      await a.page.reload();
      await a.page.goto(ORIGIN + '/');
      await waitOpen(a.page);
      let keys = [];
      for (let i = 0; i < 50; i++) {
        keys = await idbKeys(a.page, 'tegami-files', 'files');
        if (keys.includes(`main|${id}`) && !keys.includes(id)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(keys.includes(`main|${id}`), `the plain copy was not encrypted: ${keys}`);
      assert(!keys.includes(id) && !keys.includes('someone-elses-file'), `plain copies left: ${keys}`);
      await a.page.goto(`${ORIGIN}/chat/${b.hex}`);
      await a.page.waitForFunction(() => {
        const i = document.querySelector('img[alt="写真"]');
        return i && i.complete && i.naturalWidth > 0;
      }, null, { timeout: 15000 });
      for (const w of [a, b]) await w.context.close();
    });


    await test('Phone AI: key, own chat, reply draft in the composer (unsent), stop', async () => {
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const p = a.page;
      const asked = [];
      const askedOpenAi = [];
      await p.route('https://api.openai.com/**', async (route) => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        const req = route.request();
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        askedOpenAi.push({ url: req.url(), auth: req.headers()['authorization'], body: JSON.parse(req.postData() || '{}') });
        return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OpenAIの答えです。' } }] }) });
      });
      await p.route('https://api.anthropic.com/**', async (route) => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        const req = route.request();
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        const body = JSON.parse(req.postData() || '{}');
        asked.push({ key: req.headers()['x-api-key'], body });
        const answer = String(body.system).includes('返事の下書き') ? '水曜なら空いています。' : 'こんにちは。テストの答えです。';
        // A slow reply, so the stop button can be pressed while it is being written.
        if (body.messages?.at(-1)?.content === 'ゆっくり答えて') await new Promise((r) => setTimeout(r, 8000));
        return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ content: [{ type: 'text', text: answer }] }) }).catch(() => {});
      });
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('来週どこかで会える？');
      await button(b.page, '送る').click();
      await befriend(a, b);
      await waitText(p, '来週どこかで会える？');

      // No key yet: no ask button in the chat, and the screens say so.
      await button(p, 'その他').click();
      await p.getByTestId('plus-panel').waitFor();
      assert((await button(p, 'AIで返事の下書きを作る').count()) === 0, 'the ask button shows without a key');
      await button(p, 'その他').click();
      await p.goto(ORIGIN + '/ai');
      await waitText(p, NARROW ? '友だちAIを追加' : 'すべての友だちAIの設定');
      assert((await p.getByTestId('ai-tab-phone-row').count()) === 0, 'the API key AI shows as a row without a key');
      if (NARROW) {
        await button(p, '友だちAIを追加').click();
      } else {
        // A desktop layout adds a friend AI from the add-a-friend screen (its 友だちAI choice).
        await p.goto(ORIGIN + '/add');
        await button(p, '友だちAI').click();
      }
      await waitText(p, 'デスクトップ版で追加');
      await shot(p, 'phone-ai-settings-row', 'AIの画面。「友だちAIを追加」を押すと、APIキーで追加とデスクトップ版で追加の2つが出る');
      await button(p, 'APIキーで追加').click();
      await waitText(p, 'AnthropicのAPIキーを作る');
      await p.goto(ORIGIN + '/ai');
      await p.goto(ORIGIN + '/ai/phone');
      await waitText(p, 'AnthropicのAPIキーを作る');
      await p.getByTestId('phone-provider').click();
      for (const id of ['anthropic', 'openai', 'google']) await p.getByTestId(`phone-provider-${id}`).waitFor();
      await p.getByTestId('phone-provider').click();
      assert((await p.getByText('Claudeと話す').count()) === 0, 'the old Claudeと話す row is still there');
      await shot(p, 'phone-ai-no-key', 'APIキーを入れる前の画面');
      assert((await p.getByTestId('phone-ai-row').count()) === 0, 'the AI row shows in the chat list without a key');
      await p.goto(ORIGIN + '/ai/phone-chat');
      await waitText(p, '「AI」のタブの「友だちAIを追加」から、APIキーを入れてください');
      await shot(p, 'phone-chat-no-key', 'APIキーが無い時の話す画面');

      // Save a (fake) key: only the last four characters are shown.
      await p.goto(ORIGIN + '/ai/phone');
      await waitText(p, 'AnthropicのAPIキーを作る');
      const KEY = 'sk-ant-test-0000000000000000wxyz';
      await p.getByLabel('APIキー', { exact: true }).fill(KEY);
      await button(p, 'APIキーを保存').click();
      await waitText(p, '最後の4文字：wxyz');
      assert(!(await text(p)).includes(KEY), 'the whole key is on screen');
      await shot(p, 'phone-ai-key-saved', 'APIキーを保存した後。最後の4文字だけ出る');
      assert(!(await leaks(p, KEY)).length, 'the key was stored in the clear');
      await button(p, 'APIキーを削除').click();
      await waitText(p, 'APIキーを削除しますか？');
      await shot(p, 'phone-ai-remove-key', '「APIキーを削除」を押した時の確認');
      await button(p, 'キャンセル').click();
      await p.goto(ORIGIN + '/ai');
      await p.getByTestId('ai-tab-phone-row').waitFor();
      const tabRow = await p.getByTestId('ai-tab-phone-row').innerText();
      assert(tabRow === 'APIキー' && (await button(p, 'Claude').count()) === 1, `the row does not show the name and APIキー: ${tabRow}`);
      await shot(p, 'phone-ai-settings-row-with-key', 'APIキーを入れた後のAIの画面。「友だちAI」の中に「Claude」と「APIキー」の行が出る');

      // The friend list now has the AI as a row like the other AI friends, named by the company, with 「APIキー」 beside it; it opens the own chat.
      // Nothing is said yet, but the saved key puts it in the chat list already (after the chats that have messages).
      await p.goto(ORIGIN + '/');
      await goList(p, 'トーク');
      await p.getByTestId(NARROW ? 'phone-ai-tag-row' : 'ai-tag-row').waitFor();
      await goList(p, '友だち');
      await p.getByTestId('phone-ai-row').waitFor();
      const row = await p.getByTestId('phone-ai-row').innerText();
      assert(row.includes('Claude') && row.includes(NARROW ? 'APIキー' : 'AI'), `the friend row does not say the company and its tag: ${row}`);
      await shot(p, 'phone-ai-row-in-list', 'APIキーを入れた後の友だちの一覧。会社の名前と「APIキー」の行が出る');

      // Own chat: one round trip.
      await p.getByTestId('phone-ai-row').click();
      await p.getByPlaceholder('メッセージ').waitFor();
      await p.getByPlaceholder('メッセージ').fill('こんにちは');
      await button(p, '送る').click();
      // The first message to a company asks for permission by its name; キャンセル sends nothing.
      await waitText(p, 'Anthropicにメッセージを送りますか？');
      await shot(p, 'phone-chat-consent', '最初の1回だけ出る確認。送り先の会社の名前が出る');
      await button(p, 'キャンセル').click();
      assert(asked.length === 0, 'something went to the AI after キャンセル');
      await button(p, '送る').click();
      await button(p, '許可して送る').click();
      await waitText(p, 'こんにちは。テストの答えです。');
      await shot(p, 'phone-chat-answer', '1往復した後の話す画面');
      assert((await button(p, 'トークを削除').count()) === 0, 'the delete link is still in the AI chat');
      await button(p, 'メニュー').click();
      await button(p, 'トークを削除').waitFor();
      await shot(p, 'phone-info', 'APIキーのAIの詳細の画面。名前、APIキーの設定、トークを削除');
      await button(p, 'トークを削除').click();
      await waitText(p, 'この端末に残っているAIとのトークが消えます。戻せません。');
      await shot(p, 'phone-info-delete-confirm', '「トークを削除」を押した時の確認');
      await button(p, 'キャンセル').click();
      // The details are a column beside the chat on a desktop; only a phone has a screen to go back from.
      if (NARROW) await button(p, '戻る').first().click();
      await waitText(p, 'テストの答えです');
      assert(asked.length === 1 && asked[0].key === KEY, 'the key did not go to the AI company');
      // After the talk the chat list has the row with the last line and the time, like any chat.
      await p.goto(ORIGIN + '/');
      await goList(p, 'トーク');
      await p.getByTestId(NARROW ? 'phone-ai-tag-row' : 'ai-tag-row').waitFor();
      const chatRow = await p.getByText('こんにちは。テストの答えです。').first().innerText();
      assert(chatRow.includes('テストの答え'), 'the chat list row does not show the last line');
      await shot(p, 'phone-ai-row-in-chats', '話した後のトークの一覧。ほかのトークと同じ形で並ぶ');
      await p.getByText('こんにちは。テストの答えです。').first().click();
      await p.getByPlaceholder('メッセージ').waitFor();
      assert(asked[0].body.messages.at(-1).content === 'こんにちは', 'the ask carried other words');
      assert(asked[0].body.model === 'claude-sonnet-5-5', 'the default model was not Sonnet');
      // The system that actually goes out tells the AI what it is and where it runs.
      for (const w of ['AIの種類：Claude', 'モデル：Claude Sonnet 5.5', '作った会社：Anthropic', 'iPhone', 'APIキー', '把握していない', 'Markdown'])
        assert(String(asked[0].body.system).includes(w), `the system sent does not say ${w}: ${asked[0].body.system}`);

      // Pick another model from the header: the next ask uses it.
      assert((await p.getByTestId('phone-model').innerText()).includes('Sonnet 5.5'), 'the header does not show Sonnet 5.5');
      assert((await p.getByTestId('phone-model').innerText()).includes('Claude Sonnet 5.5'), 'the header does not show the whole name');
      await p.getByTestId('phone-model').click();
      await p.getByTestId('phone-model-claude-opus-5-5').waitFor();
      await shot(p, 'phone-chat-model-menu', 'ヘッダーのモデルを押した時。4つ並ぶ');
      await p.getByTestId('phone-model-claude-opus-5-5').click();
      await p.waitForFunction(() => document.querySelector('[data-testid="phone-model"]')?.textContent?.includes('Opus 5.5'), null, { timeout: 5000 });
      await p.getByPlaceholder('メッセージ').fill('もう一度');
      await button(p, '送る').click();
      await p.waitForFunction(() => document.body.innerText.split('こんにちは。テストの答えです。').length > 2, null, { timeout: 15000 });
      assert(asked.length === 2 && asked[1].body.model === 'claude-opus-5-5', 'the chosen model did not go to the AI company');
      assert(String(asked[1].body.system).includes('モデル：Claude Opus 5.5'), 'the system sent does not follow the chosen model');
      await p.goto(ORIGIN + '/ai/phone-chat');
      await p.waitForFunction(() => document.querySelector('[data-testid="phone-model"]')?.textContent?.includes('Opus 5.5'), null, { timeout: 5000 });

      // Another company: choose OpenAI, save its key, choose a model; the ask goes to its chat/completions with Bearer.
      await p.goto(ORIGIN + '/ai/phone');
      await p.getByTestId('phone-provider').click();
      await p.getByTestId('phone-provider-openai').click();
      await waitText(p, 'OpenAIのAPIキーを作る');
      assert(!(await text(p)).includes('最後の4文字'), 'the Anthropic key is shown for OpenAI');
      await p.getByTestId('phone-model-select').click();
      await p.getByTestId('phone-model-row-gpt-6.2-sol').waitFor();
      assert((await p.getByTestId('phone-model-row-claude-opus-5-5').count()) === 0, 'Claude models are listed for OpenAI');
      const OKEY = 'sk-openai-test-000000000000abcd';
      await p.getByLabel('APIキー', { exact: true }).fill(OKEY);
      await button(p, 'APIキーを保存').click();
      await waitText(p, '最後の4文字：abcd');
      await p.getByTestId('phone-model-row-gpt-6-luna').click();
      await p.getByTestId('phone-model-select').waitFor();
      await shot(p, 'phone-ai-openai', 'OpenAIを選んだ設定の画面。キーとモデルはOpenAIのもの');
      await p.goto(ORIGIN + '/');
      await goList(p, '友だち');
      assert((await p.getByTestId('phone-ai-row').innerText()).includes('ChatGPT'), 'the friend row is not named after OpenAI');
      await p.getByTestId('phone-ai-row').click();
      await p.getByPlaceholder('メッセージ').fill('OpenAIで話す');
      await button(p, '送る').click();
      // Permission given for Anthropic does not cover another company.
      await waitText(p, 'OpenAIにメッセージを送りますか？');
      assert(askedOpenAi.length === 0, 'the message went to OpenAI before permission');
      await button(p, '許可して送る').click();
      await waitText(p, 'OpenAIの答えです。');
      assert(askedOpenAi.length === 1, 'not exactly one ask to OpenAI');
      assert(askedOpenAi[0].url === 'https://api.openai.com/v1/chat/completions', `wrong URL: ${askedOpenAi[0].url}`);
      assert(askedOpenAi[0].auth === `Bearer ${OKEY}`, 'the key did not go as a Bearer token');
      assert(askedOpenAi[0].body.model === 'gpt-6-luna' && askedOpenAi[0].body.messages[0].role === 'system', 'wrong model or no system message');
      for (const w of ['AIの種類：ChatGPT', 'モデル：GPT-6 Luna', '作った会社：OpenAI'])
        assert(askedOpenAi[0].body.messages[0].content.includes(w), `the system sent to OpenAI does not say ${w}`);
      assert(asked.length === 2, 'an OpenAI ask went to Anthropic');
      // Back to Anthropic: its key and its model are still there.
      await p.goto(ORIGIN + '/ai/phone');
      await p.getByTestId('phone-provider').click();
      await p.getByTestId('phone-provider-anthropic').click();
      await waitText(p, '最後の4文字：wxyz');
      await p.goto(ORIGIN + '/ai/phone-chat');
      await p.waitForFunction(() => document.querySelector('[data-testid="phone-model"]')?.textContent?.includes('Sonnet 5.5'), null, { timeout: 5000 });

      // The whole account lets AI draft replies: a chat that picked nothing follows it.
      await p.goto(ORIGIN + '/ai/level?layer=all');
      await p.getByRole('radio', { name: '返事の下書きを作る', exact: true }).click();
      await picked(p.getByRole('radio', { name: '返事の下書きを作る', exact: true }));

      // In a chat: the ask button, the first-time notice, the draft in the composer and not sent.
      await p.goto(ORIGIN + `/chat/${b.hex}`);
      await waitText(p, '来週どこかで会える？');
      await button(p, 'その他').click();
      await p.getByTestId('plus-panel').waitFor();
      await shot(p, 'phone-draft-plus', '＋を押した時。キーがあると「AIで返事の下書きを作る」が出る');
      await button(p, 'AIで返事の下書きを作る').click();
      await waitText(p, 'Anthropicにトークを送りますか？');
      await shot(p, 'phone-draft-notice', '最初の1回だけ出る確認');
      await button(p, 'キャンセル').click();
      assert(asked.length === 2, 'something went to the AI after キャンセル');
      await button(p, 'その他').click();
      await button(p, 'AIで返事の下書きを作る').click();
      await button(p, '許可して送る').click();
      await p.waitForFunction(() => document.querySelector('textarea[placeholder="メッセージ"]')?.value === '水曜なら空いています。', null, { timeout: 15000 });
      await shot(p, 'phone-draft-in-composer', '案が入力欄に入った。まだ送られていない');
      assert(asked.length === 3, 'not exactly one more ask');
      assert(asked[2].body.messages[0].content.includes('来週どこかで会える？'), 'the chat was not in the ask');
      await b.page.waitForTimeout(1500);
      assert(!(await text(b.page)).includes('水曜なら空いています。'), 'the draft was sent without pressing send');

      // The chat is set to 「このトークでは使わない」: the ask is refused before anything leaves the phone.
      await p.getByPlaceholder('メッセージ').fill('');
      await p.goto(ORIGIN + `/ai/level?layer=friend&id=${b.hex}`);
      await p.getByRole('radio', { name: 'このトークでは使わない', exact: true }).click();
      await picked(p.getByRole('radio', { name: 'このトークでは使わない', exact: true }));
      await p.goto(ORIGIN + `/chat/${b.hex}`);
      await waitText(p, '来週どこかで会える？');
      await button(p, 'その他').click();
      await button(p, 'AIで返事の下書きを作る').click();
      await waitText(p, 'このトークでは、AIに何もさせない設定になっています');
      assert(asked.length === 3, 'an ask left the phone although the chat is set to not use AI');
      await p.goto(ORIGIN + `/ai/level?layer=friend&id=${b.hex}`);
      await p.getByRole('radio', { name: /^全体と同じ/ }).click();
      await picked(p.getByRole('radio', { name: /^全体と同じ/ }));
      await p.goto(ORIGIN + `/chat/${b.hex}`);
      await waitText(p, '来週どこかで会える？');
      await p.getByPlaceholder('メッセージ').fill('');

      // The stop button is there only while a reply is being written, and stops only that reply.
      await p.goto(ORIGIN + '/ai/phone-chat');
      await waitText(p, 'こんにちは。テストの答えです。');
      assert((await p.getByTestId('phone-stop-reply').count()) === 0, 'the stop button shows with no reply being written');
      await p.getByPlaceholder('メッセージ').fill('ゆっくり答えて');
      await button(p, '送る').click();
      await p.getByTestId('phone-stop-reply').waitFor();
      await waitText(p, '考えています');
      await shot(p, 'phone-chat-writing', '返事を書いている間。送るボタンが止めるボタンになる');
      await p.getByTestId('phone-stop-reply').click();
      await p.waitForFunction(() => document.querySelector('textarea[placeholder="メッセージ"]')?.value === 'ゆっくり答えて', null, { timeout: 5000 });
      assert((await p.getByTestId('phone-stop-reply').count()) === 0, 'the stop button stays after the stop');
      assert(!(await text(p)).includes('AIを止めています'), 'stopping one reply stopped every AI');
      assert(!(await text(p)).includes('考えています'), '考えています stays after the stop');
      assert(asked.length === 4, 'the slow ask did not go out');
      await shot(p, 'phone-chat-reply-stopped', '返事を止めた後。質問は入力欄に戻り、AIは止まっていない');
      await p.getByPlaceholder('メッセージ').fill('');

      // Stopping every AI is in the AI settings: the own chat refuses, and so does the chat.
      await p.goto(ORIGIN + '/ai');
      await button(p, 'すべての友だちAIを止める').click();
      await p.goto(ORIGIN + '/ai/phone-chat');
      await waitText(p, 'AIを止めています');
      await shot(p, 'phone-chat-stopped', '設定の「すべての友だちAIを止める」の後の話す画面');
      await p.goto(ORIGIN + `/chat/${b.hex}`);
      await waitText(p, '来週どこかで会える？');
      await button(p, 'その他').click();
      await button(p, 'AIで返事の下書きを作る').click();
      await waitText(p, 'AIを止めています');
      await shot(p, 'phone-draft-stopped', '止めた後に「AIで返事の下書きを作る」を押した時の表示');
      assert(asked.length === 4, 'something went to the AI after stop');
      for (const w of [a, b]) await w.context.close();
    });

    await test('AI hold: my AI reply waits for me, 送る sends it marked as AI, 送らない drops it', async () => {
      const aiKey = generateSecretKey();
      const aiHex = getPublicKey(aiKey);
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const p = a.page;
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('明日の予定はどう？');
      await button(b.page, '送る').click();
      await befriend(a, b);
      await waitText(p, '明日の予定はどう？');
      await befriendMyAi(a, `${ORIGIN}/i#${nip19.npubEncode(aiHex)}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`);
      const ask = async (data) => {
        const now = Math.floor(Date.now() / 1000);
        const id = [...generateSecretKey()].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
        const rumor = nip59.createRumor({ kind: 25071, content: JSON.stringify({ v: 1, id, ...data }), tags: [['p', a.hex]], created_at: now }, aiKey);
        const seal = nip59.createSeal(rumor, aiKey, a.hex);
        const k = generateSecretKey();
        await relaySend(
          aiKey,
          finalizeEvent(
            { kind: 1059, created_at: now, tags: [['p', a.hex], ['expiration', String(now + 86400)]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, a.hex)) },
            k,
          ),
        );
        return id;
      };
      const hold = p.getByTestId('ai-hold');

      // CHECK: sent in my name with the AI mark.
      await ask({ to: b.hex, toName: 'テストB', text: '明日なら午後が空いています。', reason: 'CHECK', detail: '返事の中に日時の約束が入っています' });
      await hold.waitFor({ timeout: 15000 });
      await waitText(p, '安全の確認で止めた返事');
      assert((await hold.getByTestId('ai-mark-preview').count()) === 1, 'the sample in the window shows no AI mark');
      await shot(p, 'ai-hold-check', '安全の確認で止めた返事。「送る」「送らない」が出る');
      await button(p, '送る').click();
      await hold.waitFor({ state: 'detached', timeout: 10000 });
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '明日なら午後が空いています。');
      await b.page.getByTestId('ai-written').first().waitFor({ timeout: 10000 });
      await shot(b.page, 'ai-hold-received-mark', '相手の画面。AIマークが出る');

      // MONEY: 送らない drops it and nothing reaches the other person.
      await ask({ to: b.hex, toName: 'テストB', text: '3,000円を振り込みます。', reason: 'MONEY' });
      await hold.waitFor({ timeout: 15000 });
      await waitText(p, 'お金の話が入った返事');
      await shot(p, 'ai-hold-money', 'お金の話が入った返事');
      await button(p, '送らない').click();
      await hold.waitFor({ state: 'detached', timeout: 10000 });
      await b.page.waitForTimeout(1500);
      assert(!(await text(b.page)).includes('3,000円を振り込みます。'), 'a declined reply reached the other person');

      // FIRST: to someone who is not a friend yet (no さん after the key).
      const stranger = getPublicKey(generateSecretKey());
      await ask({ to: stranger, text: 'はじめまして。', reason: 'FIRST' });
      await hold.waitFor({ timeout: 15000 });
      await waitText(p, '初めての相手への返事');
      await shot(p, 'ai-hold-first', '初めての相手への返事。友だちではない相手は鍵の短い形で出る');
      await button(p, '送らない').click();
      await hold.waitFor({ state: 'detached', timeout: 10000 });
      for (const w of [a, b]) await w.context.close();
    });

    await test('AI mark off: my AI reply is sent without the mark; the friend sees none, I still see it', async () => {
      const aiKey = generateSecretKey();
      const aiHex = getPublicKey(aiKey);
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const p = a.page;
      await befriend(b, a);
      await b.page.getByPlaceholder('メッセージ').fill('今日はどう？');
      await button(b.page, '送る').click();
      await befriend(a, b);
      await waitText(p, '今日はどう？');
      await befriendMyAi(a, `${ORIGIN}/i#${nip19.npubEncode(aiHex)}&n=${encodeURIComponent('クロード')}&m=${encodeURIComponent('Anthropic Claude')}`);
      const ask = async (data) => {
        const now = Math.floor(Date.now() / 1000);
        const id = [...generateSecretKey()].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
        const rumor = nip59.createRumor({ kind: 25071, content: JSON.stringify({ v: 1, id, ...data }), tags: [['p', a.hex]], created_at: now }, aiKey);
        const seal = nip59.createSeal(rumor, aiKey, a.hex);
        const k = generateSecretKey();
        await relaySend(
          aiKey,
          finalizeEvent(
            { kind: 1059, created_at: now, tags: [['p', a.hex], ['expiration', String(now + 86400)]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(k, a.hex)) },
            k,
          ),
        );
        return id;
      };
      const hold = p.getByTestId('ai-hold');

      // The default is to mark: the friend sees it, and no line about it is in the window.
      await ask({ to: b.hex, toName: 'テストB', text: '午前なら空いています。', reason: 'CHECK' });
      await hold.waitFor({ timeout: 15000 });
      assert((await p.getByTestId('ai-mark-off').count()) === 0, 'a line about the mark showed while marking');
      assert((await hold.getByTestId('ai-mark-preview').count()) === 1, 'the sample shows no AI mark while marking');
      await button(p, '送る').click();
      await hold.waitFor({ state: 'detached', timeout: 10000 });
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '午前なら空いています。');
      await b.page.getByTestId('ai-written').first().waitFor({ timeout: 10000 });
      await shot(b.page, 'ai-mark-friend-sees', 'AIマークを表示にした時に相手の画面に出る印');

      // All off: the window says so, the friend sees no mark, and I still do.
      await p.goto(ORIGIN + '/ai');
      await p.getByRole('switch', { name: 'AIが書いたと表示する' }).click();
      await shot(p, 'ai-mark-all-off', '「AIマーク」を非表示にした画面');
      await ask({ to: b.hex, toName: 'テストB', text: '午後なら空いています。', reason: 'CHECK' });
      await hold.waitFor({ timeout: 15000 });
      await waitText(p, '相手の画面にはAIマークが出ません。');
      assert((await hold.getByTestId('ai-mark-preview').count()) === 0, 'the sample shows an AI mark while the mark is off');
      await shot(p, 'ai-mark-off-hold', 'AIマークを非表示にした設定の承認の窓。小さく1行出る');
      await button(p, '送る').click();
      await hold.waitFor({ state: 'detached', timeout: 10000 });
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '午後なら空いています。');
      assert((await b.page.getByRole('button', { name: /^AIマーク/ }).count()) === 1, 'the friend sees a mark on the unmarked message');
      await p.goto(`${ORIGIN}/chat/${b.hex}`);
      await waitText(p, '午後なら空いています。');
      assert((await p.getByRole('button', { name: /^AIマーク/ }).count()) === 2, 'my own screen lost the mark');
      // Pressing the mark on the friend's screen shows the model's name, and pressing again hides it.
      await b.page.goto(`${ORIGIN}/chat/${a.hex}`);
      await waitText(b.page, '午後なら空いています。');
      const badge = b.page.getByTestId('ai-written').first();
      assert((await text(b.page)).includes('Anthropic Claude') === false, 'the model showed before the mark was pressed');
      await badge.click();
      await waitText(b.page, 'Anthropic Claude');
      await shot(b.page, 'ai-mark-pressed', 'AIマークを押すとモデルの名前が出る');
      await badge.click();
      assert((await text(b.page)).includes('Anthropic Claude') === false, 'the model stayed after the second press');
      await shot(p, 'ai-mark-my-screen', '送った本人の画面。印を付けずに送った分にも印が出る');
      await p.goto(`${ORIGIN}/ai/mark?layer=ai&id=${aiHex}`);
      await waitText(p, 'AIが書いたと表示する');
      await shot(p, 'ai-mark-ai-layer', 'AI友だち1人のAIマークの画面');
      await p.goto(`${ORIGIN}/ai/mark?layer=friend&id=${b.hex}`);
      await waitText(p, 'AIが書いたと表示する');
      await shot(p, 'ai-mark-friend-layer', '友だち1人のAIマークの画面');
      for (const w of [a, b]) await w.context.close();
    });

    await test('In-app banner: a message from another chat shows at the top while the app is open; not for the chat on screen, the chat list, notifications off, or the desktop layout', async () => {
      const u = await newUser(browser, { prf: false });
      const p = u.page;
      // The banner is the phone layout's (the last step widens the window).
      await p.setViewportSize({ width: 390, height: 760 });
      await u.context.grantPermissions(['notifications'], { origin: ORIGIN });
      await p.addInitScript(() => {
        PushManager.prototype.subscribe = async () => ({
          endpoint: 'https://fcm.googleapis.com/fcm/send/banner-device',
          toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/banner-device', keys: { p256dh: 'BTESTp256dh', auth: 'TESTauth' } }),
          unsubscribe: async () => true,
        });
        PushManager.prototype.getSubscription = async () => null;
      });
      await p.reload();
      await button(p, 'アカウントを作成').click();
      await button(p, 'パスキーを使わずに始める').click();
      await waitOpen(p);
      await p.goto(ORIGIN + '/add');
      await waitText(p, 'マイQRコード');
      const me = nip19.decode((await text(p)).match(/npub1[0-9a-z]+/)[0]).data;
      const friend = async (name) => {
        const secret = generateSecretKey();
        const hex = getPublicKey(secret);
        await befriend(u, `https://app.tegami.chat/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent(name)}`);
        return { secret, hex };
      };
      const aoi = await friend('あおい');
      const budo = await friend('ぶどう');
      const send = (from, words) => relaySend(from.secret, wrapTo(from.secret, me, rumorTo(from.secret, me, words)));
      const banner = p.getByTestId('in-app-banner');
      // Loads a page and lets the relay answer first: only what comes after that is news.
      const at = async (path) => {
        await p.goto(ORIGIN + path);
        await p.waitForTimeout(2000);
      };
      const shows = async (words) => {
        await banner.filter({ hasText: words }).waitFor({ timeout: 10000 });
      };
      // The message has arrived (it is in the store) and no banner came with it.
      const quiet = async (words, why) => {
        await p.waitForFunction((w) => (__tegamiStore.getItem('tegami.messages') || '').includes(w), words, { timeout: 10000 });
        await p.waitForTimeout(700);
        assert((await banner.count()) === 0, `a banner ${why}`);
      };
      const path = () => new URL(p.url()).pathname;

      // Notifications off: nothing.
      await at(`/chat/${budo.hex}`);
      await send(aoi, 'つうちがオフ');
      await quiet('つうちがオフ', 'with notifications off');

      await at('/settings');
      const sw = p.getByRole('switch', { name: '通知', exact: true });
      await sw.click();
      await p.waitForFunction(() => document.querySelector('[role="switch"][aria-label="通知"]')?.checked !== false);
      await p.waitForTimeout(500);
      assert(await sw.isChecked(), 'notifications did not turn on');

      // On another chat: shown, and a tap opens the chat; 戻る leads back.
      await at(`/chat/${budo.hex}`);
      await send(aoi, 'べつのひとから');
      await shows('べつのひとから');
      assert((await banner.innerText()).includes('あおい'), 'the banner does not name the sender');
      await banner.click();
      await p.waitForURL(`**/chat/${aoi.hex}`);
      await banner.waitFor({ state: 'detached' });
      // While it is shown, going to that chat by oneself takes it away.
      await send(budo, 'もどるとわかる');
      await shows('もどるとわかる');
      await p.goBack();
      await p.waitForURL(`**/chat/${budo.hex}`);
      await banner.waitFor({ state: 'detached', timeout: 2000 });

      // The chat on screen: nothing.
      await send(budo, 'みているあいて');
      await quiet('みているあいて', 'for the chat on screen');

      // It goes by itself after a few seconds, and an upward swipe takes it away sooner.
      await send(aoi, 'よんびょう');
      await shows('よんびょう');
      const from = Date.now();
      await banner.waitFor({ state: 'detached', timeout: 8000 });
      assert(Date.now() - from > 2500, 'the banner went too soon');
      await send(aoi, 'うえへはらう');
      await shows('うえへはらう');
      await p.waitForTimeout(400);
      const box = await banner.boundingBox();
      const swiped = Date.now();
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.down();
      await p.mouse.move(box.x + box.width / 2, box.y - 60, { steps: 6 });
      await p.mouse.up();
      await banner.waitFor({ state: 'detached', timeout: 2000 });
      assert(Date.now() - swiped < 2000 && path() === `/chat/${budo.hex}`, 'the swipe opened the chat');

      // The chat's details: a tap goes back to the chat under them.
      await at('/');
      await p.getByText('あおい').click();
      await p.waitForURL(`**/chat/${aoi.hex}`);
      await button(p, 'メニュー').click();
      await p.waitForURL('**/info');
      await send(aoi, 'じょうほうのがめん');
      await shows('じょうほうのがめん');
      await banner.click();
      await p.waitForURL((url) => url.pathname === `/chat/${aoi.hex}`);
      // 戻る from there leads to the list: the chat is not on the stack twice, nor the details.
      await p.goBack();
      await p.waitForURL((url) => url.pathname === '/');

      // The chat list: nothing. The friends list in the same tab hides the chats: shown.
      await at('/');
      await send(aoi, 'いちらん');
      await quiet('いちらん', 'over the chat list');
      await listBtn(p, '友だち').click();
      await send(aoi, 'ともだちいちらん');
      await shows('ともだちいちらん');

      // A stranger: neither the name nor the words, and a tap opens 知らない人から.
      await at(`/chat/${budo.hex}`);
      await send({ secret: generateSecretKey() }, 'ないしょのなかみ');
      await shows('知らない人から');
      const shown = await banner.innerText();
      assert(shown.includes('新しいメッセージがあります') && !shown.includes('ないしょ') && !shown.includes('npub'), `a stranger's banner says: ${shown}`);
      await banner.click();
      await p.waitForURL('**/strangers');

      // The desktop layout: the list is always there, so nothing.
      await p.setViewportSize({ width: 1280, height: 800 });
      await at(`/chat/${budo.hex}`);
      await send(aoi, 'ひろいがめん');
      await quiet('ひろいがめん', 'in the desktop layout');
      await u.context.close();
    });

    // On a phone each chat covers the list, so every extra tap used to put one more screen on top.
    if (NARROW) await test('Tapping a chat again and again opens it once: one step back is the list, and the next chat opens at once', async () => {
      const a = await person(browser, 'テストA');
      const b = await person(browser, 'テストB');
      const c = await person(browser, 'テストC');
      await befriend(a, b);
      await befriend(a, c);
      for (const u of [b, c]) {
        await befriend(u, a);
        await u.page.getByPlaceholder('メッセージ').fill(`${u === b ? 'びー' : 'しー'}から`);
        await button(u.page, '送る').click();
      }
      const p = a.page;
      const list = async () => {
        await p.waitForFunction(() => location.pathname === '/', null, { timeout: 5000 });
        await p.waitForFunction(() => ['びーから', 'しーから'].every((w) => document.body.innerText.includes(w)), null, { timeout: 10000 });
      };
      await p.goto(ORIGIN + '/');
      await waitOpen(p);
      await list();
      // Taps that were held up arrive together; impatient ones come 100 ms apart.
      const tap = (word, times, gap) =>
        p.evaluate(
          async ({ word, times, gap }) => {
            const row = [...document.querySelectorAll('[role="button"], [tabindex="0"]')].filter((e) => e.innerText?.includes(word)).at(-1);
            for (let i = 0; i < times; i++) {
              row.click();
              if (gap) await new Promise((r) => setTimeout(r, gap));
            }
          },
          { word, times, gap },
        );
      const at = (hex) => p.waitForFunction((h) => location.pathname === `/chat/${h}`, hex, { timeout: 5000 });
      const depth = () => p.evaluate(() => history.length);
      const before = await depth();
      for (const [word, hex, gap] of [['びーから', b.hex, 0], ['しーから', c.hex, 0], ['びーから', b.hex, 100]]) {
        await tap(word, 6, gap);
        await at(hex);
        await p.waitForTimeout(500);
        assert((await depth()) === before + 1, `${(await depth()) - before} screens were opened, not 1`);
        await p.goBack();
        await list();
      }
      // Opened again after a restart, with the envelopes it has already read: nothing is lost, and a new message comes in.
      await p.reload();
      await waitOpen(p);
      await list();
      await b.page.getByPlaceholder('メッセージ').fill('起動の後');
      await button(b.page, '送る').click();
      await waitText(p, '起動の後');
      for (const u of [a, b, c]) await u.context.close();
    });

  } finally {
    await browser?.close();
    server?.close();
    relay?.kill();
  }

  if (LIST) return void console.log(JSON.stringify(listed));
  if (SHOTS) writeFileSync(join(SHOTS, 'shots.json'), JSON.stringify(shotList, null, 2));
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

// The dev relay goes away with this process, however it ends.
process.on('exit', () => relay?.kill());
process.once('SIGTERM', () => process.exit(1));

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
