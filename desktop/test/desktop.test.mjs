// Tests for the desktop shell: start the dev relay on this PC, open the real Electron window with a
// test build of the web app as the bundled web app (TEGAMI_WEB_DIR: the shell answers
// https://app.tegami.chat from that folder, nothing is fetched from that server), and check what the shell adds.
// Needs a test build first (in ../client):
//   EXPO_PUBLIC_TEGAMI_RELAYS=ws://localhost:7465 EXPO_PUBLIC_TEGAMI_FILES=http://localhost:7465 \
//   EXPO_PUBLIC_TURNSTILE_SITEKEY= npx expo export --platform web --output-dir dist-test --clear
// Run: npm test   (SHOTS=<folder> also saves pictures of the window; PASSKEY=1 also opens Windows Hello)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLIENT = join(ROOT, '..', 'client');
// client's npm run test:web also builds the public browser version into dist-test/messaging-only (no AI_FEATURES); use it when it is there.
const NOAI_DIST = join(CLIENT, 'dist-test', 'messaging-only');
const DIST = existsSync(join(NOAI_DIST, 'index.html')) ? NOAI_DIST : join(CLIENT, 'dist-test');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7465);
const ORIGIN = 'https://app.tegami.chat';
const SHOTS = process.env.SHOTS;
// A separate profile of its own: this runs while an installed Tegami is open (it holds the single-instance lock).
const USER_DATA = process.env.USER_DATA || mkdtempSync(join(tmpdir(), 'tegami-test-'));
const electronPath = createRequire(import.meta.url)('electron');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, msg, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await wait(100);
  }
  throw new Error(msg);
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}

async function main() {
  assert(existsSync(join(DIST, 'index.html')), 'No test build in client/dist-test (see the top of this file).');
  const relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: CLIENT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
  await until(async () => (await fetch(`http://localhost:${RELAY_PORT}/`).catch(() => null))?.ok, 'relay did not start', 10000);
  const app = await _electron.launch({
    executablePath: electronPath,

    args: [ROOT, `--user-data-dir=${USER_DATA}`],
    env: { ...process.env, TEGAMI_WEB_DIR: DIST, TEGAMI_TEST: '1' },
  });
  try {
    await app.firstWindow();
    let page = null;
    await until(() => (page = app.windows().find((w) => w.url().startsWith(ORIGIN))), 'the web app did not open', 20000);
    const pageOf = (re) => app.windows().find((w) => re.test(w.url()));
    await until(() => pageOf(/ai[/]index[.]html$/) && pageOf(/rail[/]index[.]html$/), 'the rail or the AI screen did not open', 20000);
    const windowsAtStart = app.windows().length;
    // Links to other sites must not open the real browser during the test.
    await app.evaluate(({ shell }) => {
      globalThis.__opened = [];
      shell.openExternal = async (u) => void globalThis.__opened.push(u);
    });
    const shot = async (name) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };

    await test('the first screen of the web app opens in the window', async () => {
      await page.getByText('アカウントを作成', { exact: true }).waitFor({ timeout: 20000 });
      assert(page.url().startsWith(ORIGIN), `url ${page.url()}`);
      const title = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].getTitle());
      assert(title === 'Tegami', `window title ${title}`);
      await shot('01_最初の画面');
    });

    await test('the page is served as https://app.tegami.chat from the bundled folder: its origin is that address, no request for that host reached the network', async () => {
      assert((await page.evaluate(() => location.origin)) === ORIGIN, 'origin');
      assert(await page.evaluate(() => window.isSecureContext), 'not a secure context');
      // Load again and count what the session saw for the host.
      await app.evaluate(({ session }) => {
        globalThis.__reqs = [];
        session.fromPartition('persist:tegami').webRequest.onCompleted({ urls: ['https://app.tegami.chat/*'] }, (d) => globalThis.__reqs.push({ url: d.url, ip: d.ip ?? '', status: d.statusCode }));
      });
      await page.reload();
      await page.getByText('アカウントを作成', { exact: true }).waitFor({ timeout: 20000 });
      const reqs = await app.evaluate(() => globalThis.__reqs);
      assert(reqs.length > 0, 'no request seen');
      assert(reqs.every((r) => !r.ip), `a request reached an address: ${JSON.stringify(reqs.find((r) => r.ip))}`);
      const seen = await app.evaluate(() => globalThis.__tegami.web);
      assert(seen.local > 0 && seen.other === 0, JSON.stringify(seen));
      // The web app's own policy is kept (the header file of the build): another site cannot be fetched.
      const policy = await page.evaluate(() => fetch('/').then((r) => r.headers.get('content-security-policy')));
      assert(/connect-src/.test(policy ?? ''), `policy ${policy}`);
      assert((await page.evaluate(() => fetch('https://example.com/').then(() => 'reached', () => 'blocked'))) === 'blocked', 'fetch of another site');
      assert((await page.evaluate(() => fetch('/', { method: 'POST' }).then((r) => r.status))) === 405, 'POST to the app host');
    });

    await test('the rail shows "トーク" and "AIの友だち"; the rail switches the two views without reloading either', async () => {
      const rail = pageOf(/rail[/]index[.]html$/);
      const ai = pageOf(/ai[/]index[.]html$/);
      assert((await rail.locator('.label').allInnerTexts()).join('|') === 'トーク|AIの友だち', await rail.locator('.label').allInnerTexts());
      const pressed = () => rail.locator('[aria-pressed=true]').getAttribute('data-item');
      assert((await pressed()) === 'chats', 'chats is not selected at the start');
      const visible = () => app.evaluate(() => Object.fromEntries(Object.entries(globalThis.__tegami.views()).map(([k, v]) => [k, v.getVisible()])));
      assert((await visible()).web && !(await visible()).ai, 'web view not the only one shown');
      await page.evaluate(() => (window.__keep = 'web'));
      await ai.evaluate(() => (window.__keep = 'ai'));
      await rail.locator('[data-item=ai]').click();
      await until(async () => (await pressed()) === 'ai', 'the rail did not select AI');
      const v1 = await visible();
      assert(v1.ai && !v1.web, JSON.stringify(v1));
      await rail.locator('[data-item=chats]').click();
      await until(async () => (await pressed()) === 'chats', 'the rail did not select chats');
      const v2 = await visible();
      assert(v2.web && !v2.ai, JSON.stringify(v2));
      assert((await page.evaluate(() => window.__keep)) === 'web' && (await ai.evaluate(() => window.__keep)) === 'ai', 'a view was reloaded');
      await shot('01b_レール');
    });

    await test('the views follow the window size; the rail keeps its width', async () => {
      const bounds = () => app.evaluate(({ BaseWindow }) => {
        const w = BaseWindow.getAllWindows()[0];
        const v = Object.values(globalThis.__tegami.views()).map((x) => x.getBounds());
        return { content: w.getContentBounds(), views: v };
      });
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].setContentSize(900, 600));
      await until(async () => {
        const b = await bounds();
        return b.views.every((v) => v.height === 600) && b.views[0].width === 900 - b.views[2].width;
      }, 'the views did not follow the size');
      const b = await bounds();
      assert(b.views[2].width > 60 && b.views[2].width < 100, `rail width ${b.views[2].width}`);
    });

    await test('the web view cannot reach the AI side or the rail', async () => {
      assert((await page.evaluate(() => typeof window.tegamiAi)) === 'undefined' && (await page.evaluate(() => typeof window.tegamiRail)) === 'undefined', 'the web page has the AI or rail api');
      const r = await app.evaluate(async ({ ipcMain }) => {
        const call = (ch, sender, url) => Promise.resolve().then(() => ipcMain._invokeHandlers.get(ch)({ sender, senderFrame: { url } }, 'ai')).then(() => 'allowed', (e) => e.message);
        const v = globalThis.__tegami.views();
        return { select: await call('rail:select', v.web.webContents, 'https://app.tegami.chat/'), state: await call('rail:state', v.web.webContents, 'https://app.tegami.chat/'), railOk: await call('rail:state', v.rail.webContents, 'file:///x/rail/index.html') };
      });
      assert(/refused/.test(r.select) && /refused/.test(r.state) && r.railOk === 'allowed', JSON.stringify(r));
    });

    await test('the window is marked as the desktop app, so the web app shows its AI screens (the public browser version hides them)', async () => {
      assert((await page.evaluate(() => window.tegamiDesktop?.desktop)) === true, 'preload did not mark the page');
      // The test build is made without AI_FEATURES, as the public one is: only the mark shows AI.
      assert((await page.evaluate(() => document.body.innerText)).includes('AIを自由に使う'), 'the first screen does not offer AI');
    });

    await test('passkeys: WebAuthn, a platform authenticator and the PRF extension are offered', async () => {
      const caps = await page.evaluate(async () => ({
        pkc: typeof PublicKeyCredential === 'function',
        platform: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
        caps: PublicKeyCredential.getClientCapabilities ? await PublicKeyCredential.getClientCapabilities() : null,
      }));
      console.log(`     ${JSON.stringify(caps)}`);
      assert(caps.pkc && caps.platform, 'no platform authenticator');
      assert(!caps.caps || caps.caps['extension:prf'] !== false, 'PRF reported as unsupported');
    });

    await test('notifications are allowed for Tegami without a prompt', async () => {
      const p = await page.evaluate(() => Notification.requestPermission());
      assert(p === 'granted', `permission ${p}`);
    });

    await test('camera and microphone are allowed for calls', async () => {
      const r = await page.evaluate(async () => {
        const out = {};
        for (const kind of ['audio', 'video']) {
          try {
            const s = await navigator.mediaDevices.getUserMedia({ [kind]: true });
            s.getTracks().forEach((t) => t.stop());
            out[kind] = 'ok';
          } catch (e) {
            out[kind] = e.name;
          }
        }
        return out;
      });
      console.log(`     ${JSON.stringify(r)}`);
      // NotFoundError only means this PC has no such device; NotAllowedError would be the shell.
      for (const k of ['audio', 'video']) assert(r[k] === 'ok' || r[k] === 'NotFoundError', `${k}: ${r[k]}`);
    });

    await test('Web Push is not available in Electron (the shell notifies instead)', async () => {
      const r = await page.evaluate(async () => {
        if (!('PushManager' in window)) return 'no PushManager';
        const reg = await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        try {
          const key = new Uint8Array(65);
          key[0] = 4;
          await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
          return 'subscribed';
        } catch (e) {
          return `${e.name}: ${e.message}`;
        }
      });
      console.log(`     ${r}`);
      assert(r !== 'subscribed', 'push subscribed: the shell could use Web Push after all');
    });

    await test('links to other sites open in the browser, not in the window', async () => {
      await page.evaluate(() => window.open('https://example.com/a'));
      await page.evaluate(() => {
        const a = document.createElement('a');
        a.href = 'https://example.com/b';
        document.body.append(a);
        a.click();
      });
      await until(async () => (await app.evaluate(() => globalThis.__opened.length)) === 2, 'not handed to the browser');
      assert(page.url().startsWith(ORIGIN), `window left Tegami: ${page.url()}`);
      assert(app.windows().length === windowsAtStart, 'a second window opened');
    });

    await test('closing the window keeps Tegami running in the tray', async () => {
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].close());
      await wait(300);
      const r = await app.evaluate(({ BaseWindow }) => ({ n: BaseWindow.getAllWindows().length, visible: BaseWindow.getAllWindows()[0]?.isVisible() }));
      assert(r.n === 1 && r.visible === false, JSON.stringify(r));
    });

    await test('unread messages while hidden: one notification and a badge, cleared at 0', async () => {
      await page.evaluate(() => (document.title = '(3) Tegami'));
      await until(async () => (await app.evaluate(() => globalThis.__tegami.badge)) === 3, 'badge not 3');
      assert((await app.evaluate(() => globalThis.__tegami.notes)) === 1, 'no notification');
      await page.evaluate(() => (document.title = '(2) Tegami')); // read one elsewhere: no new notification
      await until(async () => (await app.evaluate(() => globalThis.__tegami.badge)) === 2, 'badge not 2');
      assert((await app.evaluate(() => globalThis.__tegami.notes)) === 1, 'notified when the count went down');
      await page.evaluate(() => (document.title = '(99+) Tegami'));
      await until(async () => (await app.evaluate(() => globalThis.__tegami.notes)) === 2, 'no notification for 99+');
      await page.evaluate(() => (document.title = 'Tegami'));
      await until(async () => (await app.evaluate(() => globalThis.__tegami.badge)) === 0, 'badge not cleared');
      const title = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].getTitle());
      assert(title === 'Tegami', `window title ${title}`);
    });

    await test('a second launch brings the running window back instead of starting again', async () => {
      const second = spawn(electronPath, [ROOT, `--user-data-dir=${USER_DATA}`], { env: { ...process.env, TEGAMI_WEB_DIR: DIST, TEGAMI_TEST: '1' }, stdio: 'ignore' });
      const code = await new Promise((r) => second.on('exit', r));
      assert(code === 0, `second exited ${code}`);
      await until(async () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].isVisible()), 'window not shown');
    });

    // Opt-in (PASSKEY=1): it opens the real Windows Hello window, which a person has to cancel.
    // Electron cannot close that window itself, and quitting while it is open hangs until it closes.
    if (process.env.PASSKEY) await test('the passkey prompt opens from "アカウントを作成" (a person cancels the Windows Hello window)', async () => {
      // Clicking starts navigator.credentials.create with PRF. Windows shows its own
      // Windows Hello window, outside the page; the test only checks the page is waiting.
      await page.reload(); // the blocked link above leaves Playwright waiting for a navigation
      await page.getByText('アカウントを作成', { exact: true }).click();
      await wait(Number(process.env.PASSKEY_WAIT || 2500)); // PASSKEY_WAIT=60000 leaves time to look at the Windows Hello window
      await shot('02_はじめるを押した後');
    });
  } finally {
    await app.close().catch(() => {});
    relay.kill();
  }
  if (!process.env.USER_DATA) rmSync(USER_DATA, { recursive: true, force: true });
  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
