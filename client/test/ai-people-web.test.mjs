// The screens that show whom a friend AI may answer, in a browser, at a phone width and a computer width.
//
//   node test/ai-people-web.test.mjs <dist>
//
// Needs a web build against the dev relay on RELAY_PORT (default 7582), made with
//   EXPO_PUBLIC_TEGAMI_RELAYS=ws://localhost:7582 EXPO_PUBLIC_TEGAMI_FILES=http://localhost:7582
//   EXPO_PUBLIC_TEGAMI_TEST_HOOKS=1 EXPO_PUBLIC_TEGAMI_AI_STAGE=3 EXPO_PUBLIC_TEGAMI_AI_FEATURES=1
//   npx expo export --platform web --output-dir <dist>

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { chromium } from 'playwright-core';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = resolve(process.argv[2] || join(ROOT, 'dist-test'));
const RELAY_PORT = Number(process.env.RELAY_PORT || 7582);
const WEB_PORT = Number(process.env.WEB_PORT || 7583);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const NARROW = { width: 390, height: 760 };
const WIDE = { width: 1440, height: 900 };
const MAY_ROW = 'AIが返事の下書きを作る相手';
const NOW = 'うちのAIがすぐ返事をする相手';
const MAY = 'うちのAIが返事の下書きを作る相手';
const NOT = 'うちのAIが返事をしない相手';
const OTHERS = '友だちではない人';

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
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' });

// ---------- helpers (the same ways as test/web.test.mjs) ----------
const text = (p) => p.evaluate(() => document.body.innerText);
const button = (p, name) => p.getByRole('button', { name, exact: true });
async function waitText(p, s) {
  try {
    await p.waitForFunction((s) => document.body.innerText.includes(s), s, { timeout: 15000 });
  } catch {
    throw new Error(`text not shown: ${s} (page: ${(await text(p)).replace(/\s+/g, ' ').slice(0, 200)})`);
  }
}
async function person(name) {
  const context = await browser.newContext({ viewport: NARROW, colorScheme: 'light' });
  await context.addInitScript(() => localStorage.setItem('tegami.nameAsked', 'true'));
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('page error:', e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: false },
  });
  await page.goto(ORIGIN + '/');
  await button(page, 'アカウントを作成').click();
  await button(page, 'パスキーを使わずに始める').click();
  const kept = button(page, '保管しました');
  const open = page.locator('[aria-label="友だち追加"], [role="tab"]').first();
  await kept.or(open).first().waitFor({ timeout: 15000 });
  if (await kept.isVisible()) await kept.click();
  await open.waitFor({ timeout: 15000 });
  await page.goto(ORIGIN + '/add');
  await waitText(page, 'マイQRコード');
  await page.getByPlaceholder('自分の名前').fill(name);
  await page.waitForTimeout(1500);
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
async function befriendMyAi(u, name, hex) {
  await befriend(u, `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent(name)}&m=${encodeURIComponent('Anthropic Claude')}`);
  await u.page.goto(`${ORIGIN}/chat/${hex}`);
  await button(u.page, 'メニュー').click();
  await u.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
  await waitText(u.page, 'を自分の友だちAIにしますか？');
  await button(u.page, '自分の友だちAIにする').click();
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), hex, { timeout: 10000 });
}
/** The newest "people the AI may answer" list (kind 25075) the dev relay holds for the AI, once it is `want`. */
async function waitSent(secret, want) {
  const me = getPublicKey(secret);
  const expected = JSON.stringify([...want].sort());
  let last;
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
    const lists = wraps.flatMap((w) => {
      try {
        const r = nip59.unwrapEvent(w, secret);
        return r.kind === 25075 ? [JSON.parse(r.content)] : [];
      } catch {
        return [];
      }
    });
    // Lists are dated to the second, so two sent within one have no order: any of the newest ones counts.
    const newest = Math.max(0, ...lists.map((l) => l.at));
    last = lists.filter((l) => l.at === newest);
    if (last.some((l) => JSON.stringify([...l.people].sort()) === expected)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`the AI was not sent ${expected} (newest: ${JSON.stringify(last?.map((l) => l.people))})`);
}
/** The names under one heading of the list screen, or null when the heading is not there. */
async function side(page, heading) {
  const h = page.getByRole('heading', { name: heading, exact: true }).filter({ visible: true });
  if (!(await h.count())) return null;
  const lines = await h.first().evaluate((el) => el.nextElementSibling.innerText.split('\n'));
  // A picture without a photo is drawn as the name's first letter, and icons as private-use characters.
  return lines.map((l) => l.trim()).filter((l) => l === '自分' || l === 'なし' || l === OTHERS || /^テスト[BCD]$/.test(l));
}
async function expectSides(page, now, may, not) {
  const read = async () => [await side(page, NOW), await side(page, MAY), await side(page, NOT)];
  for (let i = 0; i < 50; i++) {
    if (JSON.stringify(await read()) === JSON.stringify([now, may, not])) return;
    await page.waitForTimeout(200);
  }
  assert.deepEqual(await read(), [now, may, not]);
}
/** Opens a friend's row in the list, picks a step, and comes back with the screen's own back button. */
async function setFriend(page, name, step) {
  await button(page, name).filter({ visible: true }).click();
  await page.getByTestId(`level-${step}`).filter({ visible: true }).click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /戻る|back/i }).filter({ visible: true }).last().click();
}

let n = 0;
const ok = (name) => console.log(`ok ${++n} ${name}`);

try {
  const a = await person('テストA');
  const f = {};
  for (const name of ['テストB', 'テストC', 'テストD']) {
    const u = await person(name);
    f[name[3]] = u.hex;
    await befriend(a, u.link);
    await u.context.close();
  }
  const secret = generateSecretKey();
  const ai = getPublicKey(secret);
  await befriendMyAi(a, 'うちのAI', ai);
  const { page } = a;
  const on = { contacts: true, read: true, draft: true, send: false };
  const off = { contacts: false, read: false, draft: false, send: false };
  const reset = () =>
    page.evaluate((v) => {
      __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
      return __tegamiStore.flush();
    }, { all: on, ais: {}, friends: { [f.B]: on, [f.C]: off, [f.D]: off }, peerAis: {} });

  for (const [size, viewport] of [['narrow', NARROW], ['wide', WIDE]]) {
    await page.setViewportSize(viewport);
    await reset();
    await page.goto(`${ORIGIN}/ai/mine/${ai}`);
    await page.getByTestId('ai-may-row').filter({ visible: true }).waitFor();
    assert.equal(await page.getByTestId('ai-now-row').filter({ visible: true }).innerText(), '自分');
    assert.equal(await page.getByTestId('ai-may-row').filter({ visible: true }).innerText(), 'テストB');
    assert.equal(await page.getByTestId('ai-not-row').filter({ visible: true }).innerText(), '友だち2人');
    await button(page, MAY_ROW).filter({ visible: true }).click();
    await expectSides(page, ['自分'], ['テストB'], ['テストC', 'テストD', OTHERS]);
    await waitSent(secret, [f.B]);
    ok(`${size}: the row opens the list, and the list is what the AI was sent`);

    await setFriend(page, 'テストC', 'draft');
    await expectSides(page, ['自分'], ['テストB', 'テストC'], ['テストD', OTHERS]);
    await waitSent(secret, [f.B, f.C]);
    await setFriend(page, 'テストB', 'none');
    await expectSides(page, ['自分'], ['テストC'], ['テストB', 'テストD', OTHERS]);
    await waitSent(secret, [f.C]);
    ok(`${size}: changing a friend's step moves the friend, on screen and in the list sent`);
  }

  // Everyone on the "may" side: what is left on the other is people who are not friends.
  await page.setViewportSize(NARROW);
  await page.evaluate((v) => {
    __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
    return __tegamiStore.flush();
  }, { all: on, ais: {}, friends: {}, peerAis: {} });
  await page.goto(`${ORIGIN}/ai/mine/${ai}`);
  await page.getByTestId('ai-not-row').filter({ visible: true }).waitFor();
  assert.equal(await page.getByTestId('ai-not-row').filter({ visible: true }).innerText(), OTHERS);
  ok('with every friend on the may side, the other row names strangers');

  // Every AI stopped: nobody is on the "may" side, which says so.
  await page.setViewportSize(NARROW);
  await reset();
  await page.goto(`${ORIGIN}/ai`);
  await waitSent(secret, [f.B]);
  // The lists are dated to the second: the empty one must not share its second with the one before.
  await page.waitForTimeout(1500);
  await button(page, 'すべての友だちAIを止める').click();
  await waitText(page, 'すべての友だちAIを再開する');
  for (const [size, viewport] of [['narrow', NARROW], ['wide', WIDE]]) {
    await page.setViewportSize(viewport);
    await page.goto(`${ORIGIN}/ai/people?id=${ai}`);
    await expectSides(page, ['なし'], ['なし'], ['自分', 'テストB', 'テストC', 'テストD', OTHERS]);
    await page.goto(`${ORIGIN}/ai/mine/${ai}`);
    await page.getByTestId('ai-may-row').filter({ visible: true }).waitFor();
    assert.equal(await page.getByTestId('ai-now-row').filter({ visible: true }).innerText(), 'なし');
    assert.equal(await page.getByTestId('ai-may-row').filter({ visible: true }).innerText(), 'なし');
    assert.equal(await page.getByTestId('ai-not-row').filter({ visible: true }).innerText(), '自分と友だち3人');
    ok(`${size}: while every AI is stopped there is no one to answer`);
  }
  await waitSent(secret, []);
  ok('the AI was sent an empty list');
} finally {
  await browser.close();
  server.close();
  relay.kill();
}
