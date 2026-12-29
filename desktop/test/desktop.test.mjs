// Tests for the desktop shell: start the dev relay on this PC, open the real Electron window with a
// test build of the web app as the bundled web app (TEGAMI_WEB_DIR: the shell answers
// https://app.tegami.chat from that folder, nothing is fetched from that server), and check what the shell adds.
// Needs a test build first (in ../client; move.test.mjs needs the TEST_HOOKS one):
//   EXPO_PUBLIC_TEGAMI_RELAYS=ws://localhost:7465 EXPO_PUBLIC_TEGAMI_FILES=http://localhost:7465 \
//   EXPO_PUBLIC_TURNSTILE_SITEKEY= EXPO_PUBLIC_TEGAMI_TEST_HOOKS=1 npx expo export --platform web --output-dir dist-test --clear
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
// No AI friend of this PC is read or started: the folder of the AI friends is a temporary one, too.
const AGENTS = mkdtempSync(join(tmpdir(), 'tegami-test-agents-'));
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
    console.log(`FAIL ${name}\n     ${process.env.STACK ? e.stack : e.message}`);
  }
}

async function main() {
  assert(existsSync(join(DIST, 'index.html')), 'No test build in client/dist-test (see the top of this file).');
  const relay = spawn(process.execPath, ['dev/relay.mjs'], { cwd: CLIENT, env: { ...process.env, PORT: String(RELAY_PORT) }, stdio: 'ignore' });
  await until(async () => (await fetch(`http://localhost:${RELAY_PORT}/`).catch(() => null))?.ok, 'relay did not start', 10000);
  const app = await _electron.launch({
    executablePath: electronPath,

    args: [ROOT, `--user-data-dir=${USER_DATA}`],
    env: { ...process.env, TEGAMI_WEB_DIR: DIST, TEGAMI_TEST: '1', TEGAMI_AGENTS_ROOT: AGENTS, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` },
  });
  try {
    await app.firstWindow();
    let page = null;
    await until(() => (page = app.windows().find((w) => w.url().startsWith(ORIGIN))), 'the web app did not open', 20000);
    const pageOf = (re) => app.windows().find((w) => re.test(w.url()));
    await until(() => pageOf(/ai[/]index[.]html$/), 'the AI screen did not open', 20000);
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

    await test('there is no outer rail; the web app opens the AI screen through the shell and the AI screen has a way back; neither view is reloaded', async () => {
      assert(!pageOf(/rail[/]index[.]html$/), 'a rail view is still there');
      const ai = pageOf(/ai[/]index[.]html$/);
      const visible = () => app.evaluate(() => Object.fromEntries(Object.entries(globalThis.__tegami.views()).map(([k, v]) => [k, v.getVisible()])));
      assert((await visible()).web && !(await visible()).ai, 'web view not the only one shown');
      await page.evaluate(() => (window.__keep = 'web'));
      await ai.evaluate(() => (window.__keep = 'ai'));
      const win = (w, h) => app.evaluate(({ BaseWindow }, [a, b]) => BaseWindow.getAllWindows()[0].setContentSize(a, b), [w, h]);
      const aiBounds = () => app.evaluate(() => globalThis.__tegami.views().ai.getBounds());
      // A wide window: the account view stays under the AI screen, which starts right of the rail (72 CSS px at zoom 1).
      await win(1200, 700);
      await page.evaluate(() => window.tegamiDesktop.openAi('home'));
      await until(async () => (await visible()).ai, 'openAi did not show the AI screen');
      assert((await visible()).web, 'the account view went away under the AI screen on a wide window');
      assert(await app.evaluate(() => globalThis.__tegami.railVisible()), 'the rail is not counted visible at 1200');
      await until(async () => (await aiBounds()).x === 72, 'the AI screen does not start at the rail width');
      const b = await aiBounds();
      assert(b.width === 1200 - 72 && b.y === 0 && b.height === 700, JSON.stringify(b));
      await until(async () => (await ai.locator('#backBtn').isHidden()), 'the back button shows beside the rail');
      await page.evaluate(() => (window.__shown = undefined));
      await page.evaluate(() => void window.tegamiDesktop.aiShown((v) => (window.__shown = v)));
      await until(async () => (await page.evaluate(() => window.__shown)) === true, 'the rail was not told the AI screen shows');
      // The rail's account button (showAccount) hides the AI screen.
      await page.evaluate(() => window.tegamiDesktop.showAccount('main'));
      await until(async () => !(await visible()).ai && (await visible()).web, 'showAccount did not hide the AI screen');
      await until(async () => (await page.evaluate(() => window.__shown)) === false, 'the rail was not told the AI screen closed');
      // A narrow window: the AI screen covers everything and has its own way back.
      await win(600, 700);
      await page.evaluate(() => window.tegamiDesktop.openAi('home'));
      await until(async () => (await visible()).ai, 'openAi did not show the AI screen');
      assert(!(await visible()).web, 'both shown on a narrow window');
      assert((await aiBounds()).x === 0, 'the AI screen does not cover a narrow window');
      assert((await ai.locator('#backBtn').innerText()) === 'トークに戻る', 'no back button');
      await ai.locator('#backBtn').click();
      await until(async () => (await visible()).web && !(await visible()).ai, 'the back button did not return to the chats');
      assert((await page.evaluate(() => window.__keep)) === 'web' && (await ai.evaluate(() => window.__keep)) === 'ai', 'a view was reloaded');
      await win(1200, 800);
      await shot('01b_AI画面から戻る');
    });

    await test('the settings screen holds the AI screen in its own place: placeAi sizes the AI view to the page rect (scaled by zoom), the rail is told it is not shown beside the rail, and null or showAccount takes it away', async () => {
      const visible = () => app.evaluate(() => Object.fromEntries(Object.entries(globalThis.__tegami.views()).map(([k, v]) => [k, v.getVisible()])));
      const aiBounds = () => app.evaluate(() => globalThis.__tegami.views().ai.getBounds());
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].setContentSize(1200, 700));
      await page.evaluate(() => { window.__shown = undefined; void window.tegamiDesktop.aiShown((v) => (window.__shown = v)); });
      await until(async () => (await page.evaluate(() => window.__shown)) === false, 'the rail was not told the AI screen is hidden');
      await page.evaluate(() => window.tegamiDesktop.placeAi({ x: 332, y: 56, width: 700, height: 500 }));
      await until(async () => (await visible()).ai && (await visible()).web, 'placeAi did not show the AI screen over the account view');
      await until(async () => { const b = await aiBounds(); return b.x === 332 && b.y === 56 && b.width === 700 && b.height === 500; }, `the AI view is not in the place: ${JSON.stringify(await aiBounds())}`);
      assert((await page.evaluate(() => window.__shown)) === false, 'the rail was told the AI screen shows beside it');
      // A new place moves it; a place outside the window is cut to the window.
      await page.evaluate(() => window.tegamiDesktop.placeAi({ x: 332, y: 56, width: 5000, height: 5000 }));
      await until(async () => { const b = await aiBounds(); return b.x === 332 && b.width === 1200 - 332 && b.height === 700 - 56; }, `the place was not cut: ${JSON.stringify(await aiBounds())}`);
      // null takes it away.
      await page.evaluate(() => window.tegamiDesktop.placeAi(null));
      await until(async () => !(await visible()).ai && (await visible()).web, 'null did not take the AI screen away');
      // A bad place is refused.
      assert((await page.evaluate(() => window.tegamiDesktop.placeAi({ x: 'a' }).then(() => 'ok'))) === 'ok', 'placeAi threw in the page');
      assert(!(await visible()).ai, 'a bad place showed the AI screen');
      // showAccount (the rail's account button) also takes it away, and the place is forgotten (openAi covers the right of the rail again).
      await page.evaluate(() => window.tegamiDesktop.placeAi({ x: 332, y: 56, width: 700, height: 500 }));
      await until(async () => (await visible()).ai, 'placeAi did not show the AI screen again');
      await page.evaluate(() => window.tegamiDesktop.showAccount('main'));
      await until(async () => !(await visible()).ai, 'showAccount did not take the AI screen away');
      await page.evaluate(() => window.tegamiDesktop.openAi('home'));
      await until(async () => { const b = await aiBounds(); return (await visible()).ai && b.x === 72 && b.width === 1200 - 72 && b.y === 0; }, `openAi forgot the rail after a placed screen: ${JSON.stringify(await aiBounds())}`);
      await page.evaluate(() => window.tegamiDesktop.showAccount('main'));
      await until(async () => !(await visible()).ai, 'the AI screen stayed');
    });

    await test('the views follow the window size and fill the window', async () => {
      const bounds = () => app.evaluate(({ BaseWindow }) => {
        const w = BaseWindow.getAllWindows()[0];
        return { content: w.getContentBounds(), views: Object.values(globalThis.__tegami.views()).map((x) => x.getBounds()) };
      });
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].setContentSize(900, 600));
      await until(async () => {
        const b = await bounds();
        return b.views.every((v) => v.height === 600 && v.width === 900 && v.x === 0);
      }, 'the views did not follow the size');
    });

    await test('the web view cannot reach the AI side; the AI screen cannot use the web app calls', async () => {
      assert((await page.evaluate(() => typeof window.tegamiAi)) === 'undefined' && (await page.evaluate(() => typeof window.tegamiRail)) === 'undefined', 'the web page has the AI or rail api');
      const r = await app.evaluate(async ({ ipcMain }) => {
        const call = (ch, sender, url, arg) => Promise.resolve().then(() => ipcMain._invokeHandlers.get(ch)({ sender, senderFrame: { url } }, arg)).then(() => 'allowed', (e) => e.message);
        const v = globalThis.__tegami.views();
        return {
          back: await call('ai:back', v.web.webContents, 'https://app.tegami.chat/'),
          backOk: await call('ai:back', v.ai.webContents, 'file:///x/ai/index.html'),
          showFromAi: await call('desktop:show', v.ai.webContents, 'file:///x/ai/index.html', 'main'),
          lockedFromAi: await call('desktop:locked', v.ai.webContents, 'file:///x/ai/index.html', true),
          showFromOutside: await call('desktop:show', v.web.webContents, 'https://example.com/', 'main'),
        };
      });
      assert(/refused/.test(r.back) && r.backOk === 'allowed' && /refused/.test(r.showFromAi) && /refused/.test(r.lockedFromAi) && /refused/.test(r.showFromOutside), JSON.stringify(r));
    });

    await test('the window is marked as the desktop app, so the web app shows its AI screens (the public browser version hides them)', async () => {
      assert((await page.evaluate(() => window.tegamiDesktop?.desktop)) === true, 'preload did not mark the page');
      // The test build is made without AI_FEATURES, as the public one is: only the mark shows AI.
      assert((await page.evaluate(() => document.body.innerText)).includes('持ち込み自由。'), 'the first screen does not offer AI');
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

    // The way to the friend AIs (the settings window's 友だちAI item, then このパソコンの友だちAI), pressed for real in an unlocked and a
    // locked account: the AI screen must show right of the rail, with bounds and on top (account views are added after the AI screen and fill the window, so the AI
    // screen has to be raised above them), and again after another account's button closed it.
    for (const kind of ['unlocked', 'locked']) {
      await test(`the app settings' friend AI item holds the AI screen inside the settings screen in a ${kind} account, again after an account button closed it`, async () => {
        const win = (w, h) => app.evaluate(({ BaseWindow }, [a, b]) => BaseWindow.getAllWindows()[0].setContentSize(a, b), [w, h]);
        await win(1200, 700);
        await page.evaluate((kind) => {
          localStorage.clear();
          if (kind === 'unlocked') localStorage.setItem('tegami.account', JSON.stringify({ secretHex: '11'.repeat(32) }));
          // A passkey vault nobody can open: the account shows its lock screen.
          else localStorage.setItem('tegami.vault', JSON.stringify({ v: 1, credentialId: 'AAAA', iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAA' }));
        }, kind);
        await page.reload();
        const gear = page.getByRole('button', { name: 'アプリの設定', exact: true });
        await gear.waitFor({ timeout: 20000 });
        // A new account is asked for a name first.
        if (kind === 'unlocked') {
          await page.getByPlaceholder('名前', { exact: true }).fill('テスト');
          await page.getByRole('button', { name: '次へ', exact: true }).click();
          await page.getByRole('heading', { name: 'プロフィールを設定' }).waitFor({ state: 'detached', timeout: 10000 });
        }
        // A second account has its own view, made after the AI screen: it stacks above the AI screen unless that is raised.
        await page.evaluate(() => window.tegamiDesktop.reportAccounts({ current: 'main', ids: ['main', 'b2c3d4e5'] }));
        await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).length)) === 2, 'the second view was not made');
        const state = () => app.evaluate(({ BaseWindow }) => {
          const t = globalThis.__tegami;
          const ai = t.views().ai;
          const top = BaseWindow.getAllWindows()[0].contentView.children.at(-1) === ai;
          return { shown: ai.getVisible(), bounds: ai.getBounds(), onTop: top };
        });
        const open = async (round) => {
          await gear.click();
          const area = page.getByRole('region', { name: '設定' });
          await area.getByRole('button', { name: 'このパソコンの友だちAI', exact: true }).click();
          await until(async () => (await state()).shown, `round ${round}: the button did not show the AI screen`);
          const st = await state();
          assert(st.onTop, `round ${round}: the AI screen is under an account view`);
          // Inside the settings screen: right of the rail and the items (72 + 260), below the bar (56), to the window's edge.
          assert(Math.abs(st.bounds.x - 332) <= 2 && Math.abs(st.bounds.y - 56) <= 2 && st.bounds.x + st.bounds.width === 1200 && st.bounds.y + st.bounds.height === 700, `round ${round}: bounds ${JSON.stringify(st.bounds)}`);
        };
        await open(1);
        // Another account's button (the open one here) closes it and shows the account.
        await page.locator('[aria-current="true"], [role="button"][aria-label]:not([aria-label="アプリの設定"]):not([aria-label="アカウントを追加"])').first().click();
        await until(async () => !(await state()).shown, 'an account button did not close the AI screen');
        await open(2);
        await page.evaluate(() => window.tegamiDesktop.showAccount('main'));
        await until(async () => !(await state()).shown, 'showAccount did not close the AI screen');
        await page.evaluate(() => window.tegamiDesktop.accountRemoved('b2c3d4e5'));
        await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).length)) === 1, 'the second view was not closed');
      });
    }
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByText('アカウントを作成', { exact: true }).waitFor({ timeout: 20000 });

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
      const second = spawn(electronPath, [ROOT, `--user-data-dir=${USER_DATA}`], { env: { ...process.env, TEGAMI_WEB_DIR: DIST, TEGAMI_TEST: '1', TEGAMI_AGENTS_ROOT: AGENTS, TEGAMI_RELAYS: `ws://localhost:${RELAY_PORT}` }, stdio: 'ignore' });
      const code = await new Promise((r) => second.on('exit', r));
      assert(code === 0, `second exited ${code}`);
      await until(async () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].isVisible()), 'window not shown');
    });

    await test('two accounts make two views; only the shown one is visible; each view keeps its own unread count; each view tells whether its account is locked and every view learns it', async () => {
      await page.evaluate(() => window.tegamiDesktop.reportAccounts({ current: 'main', ids: ['main', 'b2c3d4e5'] }));
      await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).sort().join(','))) === 'b2c3d4e5,main', 'the second view was not made');
      const second = () => app.windows().find((w) => w.url().includes('view=b2c3d4e5') || (w !== page && w.url().startsWith(ORIGIN)));
      await until(() => second(), 'the second view did not load', 20000);
      const vis = () => app.evaluate(() => Object.fromEntries(Object.entries(globalThis.__tegami.accountViews()).map(([k, v]) => [k, v.getVisible()])));
      assert((await vis()).main && !(await vis()).b2c3d4e5, JSON.stringify(await vis()));
      // Only the shown view's account is visible after a switch; the other stays alive.
      await page.evaluate(() => (window.__keep = 'first'));
      await page.evaluate(() => window.tegamiDesktop.showAccount('b2c3d4e5'));
      await until(async () => (await vis()).b2c3d4e5 && !(await vis()).main, 'showAccount did not switch');
      assert((await page.evaluate(() => window.__keep)) === 'first', 'the first view was reloaded');
      // Unread counts are read per view and sent to every view by account.
      const w2 = second();
      await page.evaluate(() => void window.tegamiDesktop.unreadByAccount((m) => (window.__unread = m)));
      await w2.evaluate(() => (document.title = '(4) Tegami'));
      await until(async () => (await page.evaluate(() => window.__unread?.b2c3d4e5)) === 4, 'unread by account not delivered', 3000);
      await page.evaluate(() => (document.title = '(1) Tegami'));
      await until(async () => (await app.evaluate(() => globalThis.__tegami.badge)) === 5, 'the badge is not the sum of both views');
      await w2.evaluate(() => (document.title = 'Tegami'));
      await page.evaluate(() => (document.title = 'Tegami'));
      // Locked state: each view reports its own account; every view gets the map, by account id.
      await w2.evaluate(async () => { await window.tegamiDesktop.reportAccounts({ current: 'b2c3d4e5', ids: ['b2c3d4e5'] }); await window.tegamiDesktop.reportLocked(true); });
      await page.evaluate(() => void window.tegamiDesktop.lockedByAccount((m) => (window.__locked = m)));
      await until(async () => (await page.evaluate(() => window.__locked?.b2c3d4e5)) === true, 'the locked state of the second account was not delivered', 3000);
      assert((await page.evaluate(() => window.__locked?.main)) !== true, 'the first account is marked locked');
      assert((await app.evaluate(() => globalThis.__tegami.locked().b2c3d4e5)) === true, 'the shell does not hold the locked state');
      await w2.evaluate(() => window.tegamiDesktop.reportLocked(false));
      await until(async () => (await page.evaluate(() => window.__locked?.b2c3d4e5)) === false, 'the unlock was not delivered', 3000);
      // Removing the account closes its view.
      await w2.evaluate(() => window.tegamiDesktop.accountRemoved('b2c3d4e5')).catch(() => {}); // the view closes while it asks
      await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).join(','))) === 'main', 'the view was not closed');
      assert(!('b2c3d4e5' in (await app.evaluate(() => globalThis.__tegami.locked()))), 'the locked state stayed');
      assert((await app.evaluate(() => globalThis.__tegami.shown())) === 'main', 'did not go back to the first account');
      // The sealed copy of every key that an earlier version kept is removed at startup.
      await page.evaluate(() => localStorage.setItem('tegami.desktopBundle', 'x'));
      await page.evaluate(() => setTimeout(() => location.reload(), 0)).catch(() => {});
      await until(async () => (await page.evaluate(() => localStorage.getItem('tegami.desktopBundle')).catch(() => 'x')) === null, 'the old bundle stayed', 10000);
    });

    await test('the user agent is a plain Chrome (no Electron or app token, for Turnstile), and an account being added is closed again by cancelling', async () => {
      const ua = await app.evaluate(() => globalThis.__tegami.userAgent);
      assert(/Chrome\/\d/.test(ua) && !/Electron|tegami/i.test(ua), `user agent: ${ua}`);
      assert((await page.evaluate(() => navigator.userAgent)) === ua, 'the page sees another user agent');
      // showAccount for an id nobody knows makes its view (the account being added); cancelling shows the other one and removes that view.
      await page.evaluate(() => window.tegamiDesktop.showAccount('c3d4e5f6'));
      await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).sort().join(','))) === 'c3d4e5f6,main', 'the view of the account being added was not made');
      assert((await app.evaluate(() => globalThis.__tegami.shown())) === 'c3d4e5f6', 'the new view is not shown');
      const adding = () => app.windows().find((w) => w.url().includes('view=c3d4e5f6') || (w !== page && w.url().startsWith(ORIGIN)));
      await until(() => adding(), 'the adding view did not load', 20000);
      await adding().evaluate(async () => { await window.tegamiDesktop.showAccount('main'); await window.tegamiDesktop.accountRemoved('c3d4e5f6'); });
      await until(async () => (await app.evaluate(() => Object.keys(globalThis.__tegami.accountViews()).join(','))) === 'main', 'cancelling did not close the adding view');
      assert((await app.evaluate(() => globalThis.__tegami.shown())) === 'main', 'did not go back to the first account');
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
  rmSync(AGENTS, { recursive: true, force: true });
  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
