// Photographs the screens that show whom a friend AI may answer, at a phone width and a computer width.
//
//   node test/ai-people-shots.mjs <folder> <dist> [--after | --long]
//
// Needs a web build against the dev relay on RELAY_PORT (default 7580), made with
//   EXPO_PUBLIC_TEGAMI_RELAYS=ws://localhost:7580 EXPO_PUBLIC_TEGAMI_FILES=http://localhost:7580
//   EXPO_PUBLIC_TEGAMI_TEST_HOOKS=1 EXPO_PUBLIC_TEGAMI_AI_STAGE=3 EXPO_PUBLIC_TEGAMI_AI_FEATURES=1
//   npx expo export --platform web --output-dir <dist>
// --after also takes the list screen and the AI's screen while every AI is stopped.
// Also takes, at the phone width, the window in which I send or drop a reply my AI wrote for テストB.
// --long takes, at the phone width only, 20-letter names, two AIs of mine and a blocked friend.
// Everything on screen is made up: テストA (me), テストB, テストC, テストD and the AI うちのAI.

import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { chromium } from 'playwright-core';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(process.argv[2] || 'ai-people-shots');
const DIST = resolve(process.argv[3] || join(ROOT, 'dist-test'));
const AFTER = process.argv.includes('--after');
const LONG = process.argv.includes('--long');
const long = (s) => (LONG ? s : '');
const RELAY_PORT = Number(process.env.RELAY_PORT || 7580);
const WEB_PORT = Number(process.env.WEB_PORT || 7581);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const NARROW = { width: 390, height: 760 };
const WIDE = { width: 1440, height: 900 };
mkdirSync(OUT, { recursive: true });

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
  const context = await browser.newContext({ viewport: NARROW, deviceScaleFactor: 2, colorScheme: 'light' });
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
async function befriendMyAi(u, name, secret = generateSecretKey()) {
  const hex = getPublicKey(secret);
  await befriend(u, `${ORIGIN}/i#${nip19.npubEncode(hex)}&n=${encodeURIComponent(name)}&m=${encodeURIComponent('Anthropic Claude')}`);
  await u.page.goto(`${ORIGIN}/chat/${hex}`);
  await button(u.page, 'メニュー').click();
  await u.page.getByRole('switch', { name: '自分の友だちAI', exact: true }).click();
  await waitText(u.page, 'を自分の友だちAIにしますか？');
  await button(u.page, '自分の友だちAIにする').click();
  await u.page.waitForFunction((h) => JSON.parse(__tegamiStore.getItem('tegami.contacts') || '[]').some((c) => c.pubkey === h && c.mine), hex, { timeout: 10000 });
  return hex;
}
/** Publishes one event to the dev relay as `secret` (registers it as invited, then logs in with NIP-42). */
async function relaySend(secret, event) {
  await fetch(`http://localhost:${RELAY_PORT}/_trust`, { method: 'POST', body: JSON.stringify({ pubkey: getPublicKey(secret) }) });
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
/** The AI asks its owner to send an ordinary reply it wrote (kind 25071, why 'DRAFT'), as agent/lib.mjs does. */
async function askToSend(secret, owner, data) {
  const now = Math.floor(Date.now() / 1000);
  const id = 'a'.repeat(32);
  const rumor = nip59.createRumor({ kind: 25071, content: JSON.stringify({ v: 1, id, ...data }), tags: [['p', owner]], created_at: now }, secret);
  const key = generateSecretKey();
  const content = nip44.encrypt(JSON.stringify(nip59.createSeal(rumor, secret, owner)), nip44.getConversationKey(key, owner));
  await relaySend(secret, finalizeEvent({ kind: 1059, created_at: now, tags: [['p', owner], ['expiration', String(now + 86400)]], content }, key));
}
const setPerms = (page, value) =>
  page.evaluate((v) => {
    __tegamiStore.setItem('tegami.ai.permissions', JSON.stringify(v));
    return __tegamiStore.flush();
  }, value);

try {
  const a = await person('テストA');
  const friends = {};
  for (const name of ['テストB', 'テストC', 'テストD']) {
    const u = await person(name + long('とても長い名前の友だちのなまえで'));
    friends[name] = u.hex;
    await befriend(a, u.link);
    await u.context.close();
  }
  const aiSecret = generateSecretKey();
  const ai = await befriendMyAi(a, LONG ? 'とても長い名前をつけた自分の友だちAI一' : 'うちのAI', aiSecret);
  if (LONG) await befriendMyAi(a, 'とても長い名前をつけた自分の友だちAI二');
  const on = { contacts: true, read: true, draft: true, send: false };
  const off = { contacts: false, read: false, draft: false, send: false };
  await setPerms(a.page, { all: on, ais: {}, friends: { [friends['テストB']]: on, [friends['テストC']]: off, [friends['テストD']]: off }, peerAis: {} });

  const shoot = async (path, expect, file) => {
    for (const [size, viewport] of LONG ? [['narrow', NARROW]] : [['narrow', NARROW], ['wide', WIDE]]) {
      await a.page.setViewportSize(viewport);
      await a.page.goto(ORIGIN + path);
      // A computer width shows a chat's AI screen in the details column: opened from there.
      if (size === 'wide' && path.startsWith('/ai/chat')) {
        await a.page.waitForTimeout(2000);
        if (!(await text(a.page)).includes(expect)) await button(a.page, 'AI').last().click();
      }
      await waitText(a.page, expect);
      await a.page.waitForTimeout(1500);
      await a.page.screenshot({ path: join(OUT, `${file}-${size}.png`) });
      console.log('shot', join(OUT, `${file}-${size}.png`));
    }
  };
  if (LONG) {
    await shoot(`/ai/mine/${ai}`, 'この友だちAIの設定', '1-ai');
    await shoot(`/ai/people?id=${ai}`, '友だちではない人', '2-people');
    await shoot(`/ai/chat?id=${friends['テストB']}`, '相手のAIに読ませない', '3-chat-B');
    await a.page.evaluate((key) => {
      __tegamiStore.setItem('tegami.blocked', JSON.stringify([key]));
      return __tegamiStore.flush();
    }, friends['テストD']);
    await shoot(`/ai/people?id=${ai}`, 'ブロック中', '4-people-blocked');
  } else {
    await shoot(`/ai/mine/${ai}`, 'この友だちAIの設定', '1-ai');
    await shoot(`/ai/chat?id=${friends['テストB']}`, '相手のAIに読ませない', '2-chat-B');
    await shoot(`/ai/chat?id=${friends['テストC']}`, '相手のAIに読ませない', '3-chat-C');
    await a.page.setViewportSize(NARROW);
    await a.page.goto(ORIGIN + '/');
    await askToSend(aiSecret, a.hex, { to: friends['テストB'], toName: 'テストB', text: '土曜の十時で大丈夫です。駅前で待っています。', reason: 'CHECK', why: 'DRAFT' });
    const held = a.page.getByTestId('ai-hold');
    await held.waitFor({ timeout: 15000 });
    await waitText(a.page, 'AIが作った下書き');
    await a.page.waitForTimeout(800);
    await a.page.screenshot({ path: join(OUT, '7-reply-to-send-narrow.png') });
    console.log('shot', join(OUT, '7-reply-to-send-narrow.png'));
    await held.getByRole('button', { name: '送らない', exact: true }).click();
    await held.waitFor({ state: 'detached' });
    if (AFTER) {
      await shoot(`/ai/people?id=${ai}`, '友だちではない人', '4-people');
      await a.page.setViewportSize(NARROW);
      await a.page.goto(`${ORIGIN}/ai`);
      await button(a.page, 'すべての友だちAIを止める').click();
      await waitText(a.page, 'すべての友だちAIを再開する');
      await a.page.waitForTimeout(1000);
      await shoot(`/ai/mine/${ai}`, 'この友だちAIの設定', '5-ai-stopped');
      await shoot(`/ai/people?id=${ai}`, '友だちではない人', '6-people-stopped');
    }
  }
} finally {
  await browser.close();
  server.close();
  relay.kill();
}
