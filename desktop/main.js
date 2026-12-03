// Tegami for Windows and Mac: a small Electron shell around the web app.
//
// The web app ships inside the app (web/, built from ../client) and is shown at the address
// https://app.tegami.chat: the shell answers every request to that host from those files, so
// nothing is fetched from that server (web-serve.js). The address stays because passkeys are tied to
// the page's origin (the WebAuthn RP ID) and the data stored for that origin keeps working.
// The web app talks to relay.tegami.chat only, and that goes through unchanged.
//
// One window: a narrow rail on the left ("Chats", "AI friends") and, on the right, two views that
// both stay alive: the web app and the AI friends screen (ai/). Only one is visible.
//
// Electron has no Web Push (Chromium's push service is a Google service that Electron does not
// ship), so the shell keeps the page running in the tray and turns the unread count the page
// already puts in its title, "(3) Tegami", into a desktop notification and a taskbar badge.

const { app, BaseWindow, Menu, Notification, Tray, WebContentsView, dialog, ipcMain, nativeImage, net, session, shell, utilityProcess } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Gateways } = require('./gateways');
const { setupAi, makeAiView } = require('./ai-main');
const { makeWebHandler, readHeaders } = require('./web-serve');
const { makeOldTasks, realRun } = require('./old-tasks');
const { startUpdates } = require('./updater');

const APP_URL = new URL('https://app.tegami.chat/');
const ORIGIN = APP_URL.origin;
const JA = () => app.getLocale().startsWith('ja');
const T = {
  open: () => (JA() ? 'Tegamiを開く' : 'Open Tegami'),
  login: () => (JA() ? 'ログイン時に起動' : 'Open at login'),
  quit: () => (JA() ? '終了' : 'Quit'),
  aiScreen: () => (JA() ? 'AIの友だち…' : 'AI friends…'),
  stopAi: () => (JA() ? '止める' : 'Stop'),
  startAi: () => (JA() ? '動かす' : 'Start'),
  status: (s) =>
    ({
      running: JA() ? '動いている' : 'running',
      waiting: JA() ? '起動し直すところ' : 'starting again',
      trouble: JA() ? '起動に失敗し続けている' : 'keeps failing to start',
      stopped: JA() ? '止まっている' : 'stopped',
      other: JA() ? '別の場所で動いている' : 'running somewhere else',
    })[s] ?? s,
  newMessage: () => (JA() ? '新しいメッセージがあります' : 'You have a new message'),
  troubleTitle: (name) => (JA() ? `「${name}」のAIが起動できません` : `The AI "${name}" cannot start`),
  troubleBody: () => (JA() ? '「AIの友だち」の画面を開いて、確かめてください。' : 'Open the AI friends screen to see why.'),
  restartToUpdate: () => (JA() ? '再起動して新しい版にする' : 'Restart to update'),
  updateReady: (v) => (JA() ? `新しい版（${v}）を入れる準備ができました` : `Tegami ${v} is ready`),
  updateBody: () => (JA() ? 'Tegamiを終了した時に入れ替わります。' : 'It is installed when Tegami quits.'),
};

let updates = null;
let updateReady = false;

/** Permissions the web app uses: camera and microphone for calls, notifications, copy. */
const ALLOWED = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);

const RAIL_WIDTH = 76;
let win = null;
let web = null; // the view of the web app
let aiView = null; // the view of the AI friends screen
let rail = null; // the view of the left rail
let selected = 'chats'; // which of the two right views shows: 'chats' or 'ai'
let railInfo = { running: 0, trouble: false };
let tray = null;
let quitting = false;
let unread = 0;
let gateways = null;
let aiApi = null; // the AI screen's side (ai-main.js)
let agentNow = null; // the agent's modules once loaded
let quitStopped = false;
/** The pairing code of the link this shell opened itself (a one-time code of the AI friend's own gateway), for 10 minutes. */
let ownPair = null;
const troubled = new Set(); // AI friends that already told about their trouble (once per episode)

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => show());
  app.whenReady().then(start);
}

app.setAppUserModelId('chat.tegami.desktop'); // Windows: notifications are shown under "Tegami".

function sameOrigin(url) {
  try {
    return new URL(url).origin === ORIGIN;
  } catch {
    return false;
  }
}

function openOutside(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') shell.openExternal(u.href);
  } catch {}
}

function start() {
  // macOS: Electron offers no platform passkeys until configureWebAuthn is called.
  // Touch ID needs a keychain access group from the signed app (Team ID), so an unsigned build
  // has no passkeys and people use "start without a passkey", as in a browser without passkeys.
  // Not platformPasskeys (iCloud Keychain): Electron's docs say it ignores the PRF extension,
  // and Tegami unlocks the key with PRF. Whether the Touch ID authenticator returns PRF is untested.
  if (process.platform === 'darwin' && typeof app.configureWebAuthn === 'function' && process.env.TEGAMI_KEYCHAIN_GROUP) {
    app.configureWebAuthn({ touchID: { keychainAccessGroup: process.env.TEGAMI_KEYCHAIN_GROUP } });
  }

  const ses = session.fromPartition('persist:tegami');
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(ALLOWED.has(permission) && sameOrigin(details.requestingUrl || wc.getURL()));
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => ALLOWED.has(permission) && requestingOrigin === ORIGIN);

  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);

  installWeb(ses);

  win = new BaseWindow({
    width: 1200,
    height: 800,
    minWidth: 440,
    minHeight: 480,
    title: 'Tegami',
    // Started at login: stay in the tray until opened.
    show: !process.argv.includes('--hidden'),
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#f5fbf4',
  });

  web = new WebContentsView({
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Keep the relay connection alive while the window is hidden in the tray.
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  aiView = makeAiView({ WebContentsView, session });
  rail = makeRail();
  for (const v of [web, aiView, rail]) {
    v.setBackgroundColor('#f5fbf4');
    win.contentView.addChildView(v);
  }
  aiView.setVisible(false);
  layout();
  for (const e of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) win.on(e, layout);

  const wc = web.webContents;
  // Links to other sites open in the default browser; the window only ever shows Tegami.
  wc.setWindowOpenHandler(({ url }) => {
    if (!sameOrigin(url)) openOutside(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!sameOrigin(url)) {
      e.preventDefault();
      openOutside(url);
    }
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());

  // The window keeps the title 'Tegami'; the unread count is read from the web app's page title.
  wc.on('page-title-updated', (e, title) => {
    e.preventDefault();
    onUnread(countFrom(title));
  });
  win.on('focus', () => {
    win.flashFrame(false);
  });
  // Closing the window keeps Tegami in the tray so messages still arrive; Quit ends it.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });

  // Only the Tegami window may ask. The answer is given once: the code of the link the shell opened, if it is still fresh.
  ipcMain.handle('desktop:own-pair-code', (e) => {
    if (e.sender !== web?.webContents || !sameOrigin(e.senderFrame?.url)) throw new Error('refused');
    const code = ownPair && ownPair.until > Date.now() ? ownPair.code : '';
    ownPair = null;
    return code;
  });

  // Only the rail may ask to switch views.
  const fromRail = (e) => {
    if (e.sender !== rail?.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
  };
  ipcMain.handle('rail:select', (e, which) => {
    fromRail(e);
    select(which);
  });
  ipcMain.handle('rail:state', (e) => {
    fromRail(e);
    return railState();
  });

  if (seen) {
    seen.select = select;
    seen.selected = () => selected;
    seen.views = () => ({ web, ai: aiView, rail });
    seen.web = { local: 0, other: 0 };
  }

  makeTray();
  web.webContents.loadURL(APP_URL.href);
  void startAi();
  updates = startUpdates({
    log: (m) => console.warn(m),
    onReady: (version) => {
      updateReady = true;
      refreshTray();
      if (Notification.isSupported()) {
        const note = new Notification({ title: T.updateReady(version), body: T.updateBody(), icon: path.join(__dirname, 'build', 'icon.png') });
        note.on('click', show);
        note.show();
      }
    },
  });
}

/** Answers app.tegami.chat from the web app's files (web/ next to the app) on this session. */
function installWeb(ses) {
  const webDir = process.env.TEGAMI_WEB_DIR || (app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(__dirname, 'web'));
  const headers = readHeaders(webDir);
  // Tests build the web app for a relay on this PC (ws://localhost): the same policy, plus that.
  if (seen && headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replace('connect-src ', 'connect-src ws://localhost:* http://localhost:* ');
  ses.protocol.handle('https', makeWebHandler({
    webDir,
    host: APP_URL.hostname,
    headers,
    ja: JA(),
    file: (p) => net.fetch(pathToFileURL(p).href),
    other: (req) => ses.fetch(req, { bypassCustomProtocolHandlers: true }),
    onEvent: seen ? (kind) => void (seen.web[kind] += 1) : undefined,
  }));
}

function makeRail() {
  const ses = session.fromPartition('tegami-rail');
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file://') && !details.url.startsWith('devtools://') }));
  const v = new WebContentsView({
    webPreferences: { session: ses, preload: path.join(__dirname, 'rail-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  const wc = v.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.loadFile(path.join(__dirname, 'rail', 'index.html'));
  return v;
}

/** The rail has a fixed width; the two right views fill the rest (both get the same place, one is visible). */
function layout() {
  if (!win || !rail) return;
  const { width, height } = win.getContentBounds();
  rail.setBounds({ x: 0, y: 0, width: RAIL_WIDTH, height });
  const place = { x: RAIL_WIDTH, y: 0, width: Math.max(0, width - RAIL_WIDTH), height };
  web.setBounds(place);
  aiView.setBounds(place);
}

const railState = () => ({ selected, ...railInfo });
function pushRail() {
  if (rail && !rail.webContents.isDestroyed()) rail.webContents.send('rail:state', railState());
}

/** Shows one of the two right views. Both stay alive, so switching reloads neither. */
function select(which) {
  if (which !== 'chats' && which !== 'ai') return;
  selected = which;
  web.setVisible(which === 'chats');
  aiView.setVisible(which === 'ai');
  (which === 'chats' ? web : aiView).webContents.focus();
  pushRail();
  if (which === 'ai') void updateRail();
}

/** Reads how many AI friends run (and whether one is in trouble) for the rail. */
async function updateRail() {
  if (!aiApi) return;
  try {
    const info = await aiApi.railInfo();
    if (info.running !== railInfo.running || info.trouble !== railInfo.trouble) {
      railInfo = info;
      pushRail();
    }
  } catch {}
}

/** Brings the window to the front with the AI friends screen showing (tray item, trouble notification). */
function showAi() {
  select('ai');
  show();
}

// ---------- AI friends: the agent (../agent in a checkout, resources/agent when installed) ----------

const agentDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'agent') : path.join(__dirname, '..', 'agent'));
const agentsRoot = () => process.env.TEGAMI_AGENTS_ROOT || path.join(os.homedir(), '.tegami', 'agents');
let agentMods = null;
/** The agent's modules (ES modules, loaded the first time they are needed). */
function agent() {
  agentMods ??= Promise.all(['friends.mjs', 'discover.mjs', 'qr.mjs'].map((f) => import(pathToFileURL(path.join(agentDir(), f)).href))).then(([friends, discover, qr]) => ({ friends, discover, qr }));
  return agentMods;
}

async function startAi() {
  const mods = (agentNow = await agent());
  gateways = new Gateways({
    script: path.join(agentDir(), 'agent.mjs'),
    fork: (script, args, options) => utilityProcess.fork(script, args, options),
    // Read at each start: the PATH is read again, so a program installed after Tegami opened is found.
    env: () => {
      const env = mods.discover.freshEnv();
      delete env.TEGAMI_AGENT_HOME; // one folder per AI friend, chosen by --agent
      return env;
    },
    logFor: (id) => path.join(agentsRoot(), id, 'watch.log'),
  });
  gateways.on('change', (id, status) => {
    refreshTray();
    watchTrouble(id, status);
    void updateRail();
  });
  // Tests stand in for Task Scheduler (seen.run); without a stand-in they see no old tasks.
  const oldTasks = makeOldTasks({
    run: (file, args) => (seen ? (seen.run ?? (async () => ({ ok: true, out: '' })))(file, args) : realRun(file, args)),
    agentsRoot: agentsRoot(),
    isOurs: (id) => ['running', 'waiting', 'trouble'].includes(gateways.statusOf(id)),
    platform: seen ? 'win32' : process.platform,
  });
  aiApi = setupAi({
    app, dialog, ipcMain, nativeImage, shell, view: aiView, parent: () => win, gateways, agent, oldTasks,
    logFor: (id) => path.join(agentsRoot(), id, 'watch.log'),
    openLink: openConnectLink,
    account: openAccount,
    seen,
  });
  if (seen) {
    seen.gateways = gateways;
  }
  for (const f of mods.friends.listFriends()) if (f.autostart) gateways.start(f.id);
  refreshTray();
  void updateRail();
  // A sign-in that ran out shows only in a gateway's log, with no status change: look again now and then.
  setInterval(() => void updateRail(), 10_000).unref();
}

/**
 * One desktop notification when a gateway keeps failing to start; clicking it opens the AI screen.
 * Once per episode: the friend can tell again after it was stopped or removed, or ran a minute without falling.
 */
function watchTrouble(id, status) {
  if (status === 'running') {
    setTimeout(() => gateways?.statusOf(id) === 'running' && troubled.delete(id), 60_000).unref();
  } else if (status === 'stopped' || status === 'removed' || status === 'other') {
    troubled.delete(id);
  } else if (status === 'trouble' && !troubled.has(id)) {
    troubled.add(id);
    const name = friendList().find((f) => f.id === id)?.name ?? id;
    if (seen) (seen.trouble ??= []).push({ id, title: T.troubleTitle(name), body: T.troubleBody(), click: showAi }); // tests count it instead of showing it
    else if (Notification.isSupported()) {
      const note = new Notification({ title: T.troubleTitle(name), body: T.troubleBody(), icon: path.join(__dirname, 'build', 'icon.png') });
      note.on('click', showAi);
      note.show();
    }
  }
}

/**
 * The account the Tegami window has open: its name and its key (its list of accounts is in the page's own
 * storage, and keeps both also while the account is locked). Empty strings when nothing is known.
 */
async function openAccount() {
  if (!web || web.webContents.isDestroyed()) return { name: '', pubkey: '' };
  try {
    const raw = await web.webContents.executeJavaScript("localStorage.getItem('tegami.accounts')");
    const index = JSON.parse(raw ?? 'null');
    const a = index?.list?.find((x) => x.id === index.current);
    return { name: String(a?.name ?? ''), pubkey: /^[0-9a-f]{64}$/.test(String(a?.pubkey)) ? a.pubkey : '' };
  } catch {
    return { name: '', pubkey: '' };
  }
}

/** Opens the link that connects an AI friend in Tegami's own window (it is signed in to Tegami already). */
function openConnectLink(link) {
  const hash = String(link).split('#')[1];
  if (!hash || !win || !web) return;
  const url = new URL(APP_URL.href);
  url.pathname = '/i';
  url.hash = hash;
  // Remember the one-time code of this link only: the page asks for it to start "my own AI" on (a pasted link never is).
  const code = /(?:^|&)p=([a-z2-7]{16})(?:&|$)/.exec(hash)?.[1];
  ownPair = code ? { code, until: Date.now() + 10 * 60_000 } : null;
  web.webContents.loadURL(url.href);
  select('chats');
  show();
}

/** Stops the gateways before the app ends, so each lets go of its lock. */
app.on('before-quit', (e) => {
  if (quitStopped || !gateways) return;
  e.preventDefault();
  quitStopped = true;
  gateways.stopAll().finally(() => app.quit());
});

function countFrom(title) {
  const m = /^\((\d+)(\+?)\)/.exec(title || '');
  return m ? Number(m[1]) + (m[2] ? 1 : 0) : 0;
}

/** Tests read what the shell did (TEGAMI_TEST=1 only). */
const seen = process.env.TEGAMI_TEST ? (globalThis.__tegami = { notes: 0, badge: 0 }) : null;

function onUnread(n) {
  const more = n > unread;
  unread = n;
  badge(n);
  if (more && win && !(win.isVisible() && win.isFocused())) {
    if (Notification.isSupported()) {
      // Like the web app's push: no sender and no text, only that something arrived.
      const note = new Notification({ title: 'Tegami', body: T.newMessage(), icon: path.join(__dirname, 'build', 'icon.png') });
      note.on('click', show);
      if (seen) seen.notes++; // tests count it instead of showing it on the real desktop
      else note.show();
    }
    if (process.platform === 'win32') win.flashFrame(true);
  }
}

function badge(n) {
  if (seen) seen.badge = n;
  if (process.platform === 'win32') {
    win?.setOverlayIcon(n ? dot() : null, n ? `${n}` : '');
  } else {
    app.setBadgeCount(n);
  }
  tray?.setToolTip(n ? `Tegami (${n})` : 'Tegami');
}

/** A 16x16 red dot for the Windows taskbar overlay. */
let dotImage = null;
function dot() {
  if (dotImage) return dotImage;
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      const a = Math.max(0, Math.min(1, size / 2 - d)); // soft edge
      const i = (y * size + x) * 4; // BGRA, premultiplied
      buf[i] = Math.round(0x2e * a);
      buf[i + 1] = Math.round(0x2e * a);
      buf[i + 2] = Math.round(0xd9 * a);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  dotImage = nativeImage.createFromBitmap(buf, { width: size, height: size });
  return dotImage;
}

function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function makeTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Tegami');
  const menu = () =>
    Menu.buildFromTemplate([
      ...(updateReady && updates ? [{ label: T.restartToUpdate(), click: () => { quitting = true; updates.restart(); } }, { type: 'separator' }] : []),
      { label: T.open(), click: show },
      { label: T.aiScreen(), click: showAi },
      ...aiItems(),
      {
        label: T.login(),
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] }),
      },
      { type: 'separator' },
      { label: T.quit(), click: () => { quitting = true; app.quit(); } },
    ]);
  buildMenu = menu;
  if (seen) seen.menu = menu; // tests click its items
  tray.setContextMenu(menu());
  tray.on('click', show);
  tray.on('right-click', () => tray.setContextMenu(menu()));
}

let buildMenu = null;
function refreshTray() {
  if (tray && buildMenu) tray.setContextMenu(buildMenu());
}

/** In the tray menu: each AI friend with its state, and stop or start. */
function aiItems() {
  if (!gateways) return [];
  let list = [];
  try {
    list = friendList();
  } catch {}
  if (!list.length) return [];
  return [
    { type: 'separator' },
    ...list.map((f) => {
      const status = gateways.statusOf(f.id);
      const running = status === 'running' || status === 'waiting' || status === 'trouble';
      return {
        label: `${f.name}（${T.status(status)}）`,
        submenu: [running ? { label: T.stopAi(), click: () => gateways.stop(f.id) } : { label: T.startAi(), click: () => gateways.start(f.id) }],
      };
    }),
  ];
}

/** The AI friends for the tray menu (read from the folders, once the agent's modules are loaded). */
function friendList() {
  return agentNow ? agentNow.friends.listFriends() : [];
}

app.on('before-quit', () => {
  quitting = true;
});
app.on('activate', show); // macOS: clicking the Dock icon brings the window back.
app.on('window-all-closed', () => {}); // stay in the tray
