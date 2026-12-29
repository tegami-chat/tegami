// Tegami for Windows and Mac: a small Electron shell around the web app.
//
// The web app ships inside the app (web/, built from ../client) and is shown at the address
// https://app.tegami.chat: the shell answers every request to that host from those files, so
// nothing is fetched from that server (web-serve.js). The address stays because passkeys are tied to
// the page's origin (the WebAuthn RP ID) and the data stored for that origin keeps working.
// The web app talks to relay.tegami.chat only, and that goes through unchanged.
//
// One window that fills with one view at a time. Every account has its own view of the web app (the same
// page, address ?view=<account id>, one session), so all accounts stay connected to the relay at once; the AI
// friends screen (ai/) is one more view. All stay alive, only one is visible. The web app draws its own
// account rail and asks this shell (window.tegamiDesktop, preload.js) to switch.
//
// Each account unlocks with its own passkey, when the person opens it; once unlocked it stays connected until the app quits.
//
// Electron has no Web Push (Chromium's push service is a Google service that Electron does not
// ship), so the shell keeps the page running in the tray and turns the unread count the page
// already puts in its title, "(3) Tegami", into a desktop notification and a taskbar badge.

const { app, BaseWindow, Menu, clipboard, Notification, Tray, WebContentsView, dialog, ipcMain, nativeImage, nativeTheme, net, session, shell, utilityProcess } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Gateways } = require('./gateways');
const { setupAi, makeAiView } = require('./ai-main');
const removal = require('./removal');
const { makeWebHandler, readHeaders } = require('./web-serve');
const { makeOldTasks, realRun } = require('./old-tasks');
const { startUpdates } = require('./updater');
const { startsAtLogin, setStartsAtLogin } = require('./login-item');
const { makeQuit } = require('./quit');
const { testSettings } = require('./test-settings');

const APP_URL = new URL('https://app.tegami.chat/');
const ORIGIN = APP_URL.origin;
const testing = testSettings(app.isPackaged, process.env);
const JA = () => app.getLocale().startsWith('ja');
const T = {
  open: () => (JA() ? 'Tegamiを開く' : 'Open Tegami'),
  login: () => (JA() ? 'ログイン時に起動' : 'Open at login'),
  quit: () => (JA() ? '終了' : 'Quit'),
  aiScreen: () => (JA() ? '友だちAI…' : 'AI friends…'),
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
  troubleBody: () => (JA() ? '「友だちAI」の画面を開いて、確かめてください。' : 'Open the AI friends screen to see why.'),
  restartToUpdate: () => (JA() ? '再起動して新しい版にする' : 'Restart to update'),
  updateReady: (v) => (JA() ? `新しい版（${v}）を入れる準備ができました` : `Tegami ${v} is ready`),
  updateBody: () => (JA() ? 'Tegamiを終了した時に入れ替わります。' : 'It is installed when Tegami quits.'),
};

let updates = null;
let updateReady = false;

/** Permissions the web app uses: camera and microphone for calls, notifications, copy. */
const ALLOWED = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);

let win = null;
let web = null; // the first view of the web app (the account that was open at launch)
let aiView = null; // the view of the AI friends screen
let aiRect = null; // where the web app's settings screen holds the AI screen (CSS px of the account view), or null
const allViews = new Set(); // every view of the web app (one per account)
const accountViews = new Map(); // account id -> its view
const idByView = new Map(); // view -> its account id (known after the view's first report)
const countByView = new Map(); // view -> unread count read from its page title
let shownId = null; // the account whose view shows while 'chats' is selected
let selected = 'chats'; // which view shows: 'chats' (an account's view) or 'ai'
let railInfo = { running: 0, trouble: false };
const lockedByView = new Map(); // view -> whether its account is locked (reported by the view)
const ACCOUNT_ID = /^[0-9a-z]{1,16}$/;
const movingFrom = new Map(); // view -> the account it is moving from to a new one (lib/move.ts of the web app)
let tray = null;
let quitting = false;
let unread = 0;
let gateways = null;
let aiApi = null; // the AI screen's side (ai-main.js)
let agentNow = null; // the agent's modules once loaded
/** The pairing code of the link this shell opened itself (a one-time code of the AI friend's own gateway), for 10 minutes. */
let ownPair = null;
const troubled = new Set(); // AI friends that already told about their trouble (once per episode)

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => show());
  app.whenReady().then(start);
}

// Windows: notifications are shown under "Tegami". A development run (electron.exe, tests) has its own id, so it never makes an "Electron" shortcut under the installed app's id.
app.setAppUserModelId(app.isPackaged ? 'chat.tegami.desktop' : 'chat.tegami.desktop.dev');

function sameOrigin(url) {
  try {
    return new URL(url).origin === ORIGIN;
  } catch {
    return false;
  }
}

/**
 * The user agent of a plain Chrome: Electron's own adds " Electron/x.y.z" and " <app name>/<version>", which Cloudflare Turnstile
 * can take for a script. Set once on the session before any view loads, and never changed afterwards (a changing one looks odd too).
 */
function plainUserAgent(ua) {
  // The app's own token is " <name>/<version>": cut by words, not by a pattern built from the name.
  return String(ua)
    .split(' ')
    .filter((word) => !/^Electron\//.test(word) && !word.startsWith(`${app.getName()}/`) && !/^tegami-desktop\//i.test(word))
    .join(' ');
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
  ses.setUserAgent(plainUserAgent(ses.getUserAgent()));
  if (seen) seen.userAgent = ses.getUserAgent();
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

  aiView = makeAiView({ WebContentsView, session });
  aiView.webContents.on('context-menu', (_e, params) => editMenu(aiView.webContents, params));
  web = makeAccountView(ses);
  aiView.setBackgroundColor('#f5fbf4');
  win.contentView.addChildView(aiView);
  aiView.setVisible(false);
  layout();
  for (const e of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) win.on(e, layout);

  for (const e of ['show', 'hide', 'minimize', 'restore']) win.on(e, tellSeen);

  win.on('focus', () => {
    win.flashFrame(false);
  });
  // Closing the window keeps Tegami in the tray so messages still arrive; Quit ends it.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });

  registerIpc(ses);

  if (seen) {
    seen.select = select;
    seen.selected = () => selected;
    seen.views = () => ({ web, ai: aiView });
    seen.railVisible = railVisible;
    seen.accountViews = () => Object.fromEntries(accountViews);
    seen.shown = () => shownId;
    seen.locked = () => lockedObject();
    seen.web = { local: 0, other: 0 };
  }

  makeTray();
  web.webContents.loadURL(APP_URL.href);
  void startAi();
  updates = startUpdates({
    log: (m) => console.warn(m),
    onError: () => quitFlow.installFailed(),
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
  const webDir = testing.webDir || (app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(__dirname, 'web'));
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

// The account rail of the web app (client/src/components/desktop-shell.tsx RAIL_WIDTH, in CSS px) and the width from which the
// web app shows it (client/src/lib/layout.ts WIDE_MIN). Keep these two in step with the client.
const RAIL_WIDTH = 72;
const WIDE_MIN = 768;

const currentView = () => (shownId !== null ? accountViews.get(shownId) : web);

/** The zoom factor of the web app's pages (CSS px times this is device-independent pixels). */
function zoomOf() {
  const z = currentView()?.webContents?.getZoomFactor?.();
  return typeof z === 'number' && z > 0 ? z : 1;
}

/** Whether the web app shows its account rail at this window width (so the AI screen can sit beside it). */
function railVisible() {
  if (!win) return false;
  const { width } = win.getContentBounds();
  return width / zoomOf() >= WIDE_MIN;
}

/** Every account view fills the window; the AI screen fills it too, or only what is right of the rail when the rail is visible. */
function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const place = { x: 0, y: 0, width, height };
  for (const v of allViews) v.setBounds(place);
  if (aiView) {
    if (selected === 'ai' && aiRect) {
      // Inside the settings screen: only the place the page measured.
      const z = zoomOf();
      const x = Math.max(0, Math.min(width, Math.round(aiRect.x * z)));
      const y = Math.max(0, Math.min(height, Math.round(aiRect.y * z)));
      aiView.setBounds({ x, y, width: Math.max(0, Math.min(width - x, Math.round(aiRect.width * z))), height: Math.max(0, Math.min(height - y, Math.round(aiRect.height * z))) });
    } else {
      const x = selected === 'ai' && railVisible() ? Math.min(width, Math.round(RAIL_WIDTH * zoomOf())) : 0;
      aiView.setBounds({ x, y: 0, width: width - x, height });
    }
    applyVisibility();
  }
}

let railTold = null; // what the AI screen and the account views were last told, to tell only changes
let seenTold = null; // the same for "someone can see the AI screen"

/** True when the AI screen shows: chosen, and the window neither in the tray nor minimised. */
const aiSeen = () => !!aiView && selected === 'ai' && !!win && win.isVisible() && !win.isMinimized();

/** The AI screen asks about its friends only while it can be seen (a hidden view still counts as visible to its page). */
function tellSeen() {
  const on = aiSeen();
  if (on === seenTold || !aiView || aiView.webContents.isDestroyed()) return;
  seenTold = on;
  aiView.webContents.send('ai:seen', on);
}

/** Which views show: the AI screen over the right of the rail (the account view stays under it), or over everything when narrow. */
function applyVisibility() {
  if (!aiView) return;
  const current = currentView();
  const ai = selected === 'ai';
  const beside = ai && (!!aiRect || railVisible());
  for (const v of allViews) v.setVisible(v === current && (!ai || beside));
  // Views stack in the order they were added, and account views are added after the AI screen: beside the rail the account view
  // fills the window and would cover the AI screen. Adding a child again moves it to the top.
  if (ai && win.contentView.children.at(-1) !== aiView) win.contentView.addChildView(aiView);
  aiView.setVisible(ai);
  tellSeen();
  const told = `${ai}:${beside}:${!!aiRect}`;
  if (told === railTold) return;
  railTold = told;
  // Inside the settings screen the page itself holds the AI screen's place: it is not "shown beside the rail" for the rail.
  sendAll('desktop:ai-shown', ai && !aiRect);
  if (!aiView.webContents.isDestroyed()) aiView.webContents.send('ai:rail', beside);
}

/** Shows the AI friends screen or the shown account's view. All stay alive, so switching reloads none. */
function select(which) {
  if (which !== 'chats' && which !== 'ai') return;
  selected = which;
  if (which === 'chats') aiRect = null;
  layout();
  (which === 'chats' ? currentView() : aiView)?.webContents.focus();
  if (which === 'ai') void updateRail();
}

/** Reads whether an AI friend is in trouble, and tells the account views (the web app draws the warning). */
async function updateRail() {
  if (!aiApi) return;
  try {
    const info = await aiApi.railInfo();
    if (info.running !== railInfo.running || info.trouble !== railInfo.trouble) {
      railInfo = info;
      sendAll('desktop:ai-warning', railInfo.trouble);
    }
  } catch {}
}

/** One view of the web app, for one account. All share the session, so they share the page's storage. */
function makeAccountView(ses) {
  const v = new WebContentsView({
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Keep the relay connection alive while the window is hidden in the tray or another account shows.
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  v.setBackgroundColor('#f5fbf4');
  allViews.add(v);
  win.contentView.addChildView(v);
  const wc = v.webContents;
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
  wc.on('context-menu', (_e, params) => editMenu(wc, params));
  // The window keeps the title 'Tegami'; the unread count is read from each page's title.
  wc.on('page-title-updated', (e, title) => {
    e.preventDefault();
    countByView.set(v, countFrom(title));
    onUnread(totalUnread());
    pushUnread();
  });
  return v;
}

/** Creates the view of an account (for ?view=<id>) next to the others. */
function createAccountView(id) {
  const v = makeAccountView(session.fromPartition('persist:tegami'));
  idByView.set(v, id);
  accountViews.set(id, v);
  const url = new URL(APP_URL.href);
  url.searchParams.set('view', id);
  v.webContents.loadURL(url.href);
  v.setVisible(false);
  layout();
  return v;
}

/** Forgets and closes the view of an account that is gone from this device. */
function destroyAccountView(id) {
  const v = accountViews.get(id);
  if (!v) return;
  accountViews.delete(id);
  idByView.delete(v);
  countByView.delete(v);
  lockedByView.delete(v);
  movingFrom.delete(v);
  allViews.delete(v);
  if (v === web) web = [...allViews][0] ?? null;
  if (shownId === id) shownId = [...accountViews.keys()][0] ?? null;
  setImmediate(() => {
    try {
      win?.contentView.removeChildView(v);
      if (!v.webContents.isDestroyed()) v.webContents.close();
    } catch {}
    select(selected);
    onUnread(totalUnread());
    pushUnread();
    pushLocked();
  });
}

/** Which view a call came from (a view of the web app showing Tegami), or throws. */
function fromAccountView(e) {
  const v = [...allViews].find((x) => !x.webContents.isDestroyed() && x.webContents === e.sender);
  if (!v || !sameOrigin(e.senderFrame?.url)) throw new Error('refused');
  return v;
}

const totalUnread = () => [...countByView.values()].reduce((a, b) => a + b, 0);
const unreadObject = () => Object.fromEntries([...accountViews].map(([id, v]) => [id, countByView.get(v) ?? 0]));
const lockedObject = () => Object.fromEntries([...accountViews].filter(([, v]) => lockedByView.has(v)).map(([id, v]) => [id, lockedByView.get(v)]));

function sendAll(channel, payload) {
  for (const v of allViews) if (!v.webContents.isDestroyed()) v.webContents.send(channel, payload);
}
const pushUnread = () => sendAll('desktop:unread', unreadObject());
const pushLocked = () => sendAll('desktop:locked-map', lockedObject());

/** The right-click menu of a view: cut, copy, paste and select all in fields, copy for selected text, copy for links. */
function editMenu(wc, params) {
  const items = [];
  if (params.isEditable) {
    const f = params.editFlags ?? {};
    items.push(
      { role: 'cut', label: '切り取り', enabled: !!f.canCut },
      { role: 'copy', label: 'コピー', enabled: !!f.canCopy },
      { role: 'paste', label: '貼り付け', enabled: !!f.canPaste },
      { role: 'selectAll', label: 'すべて選択', enabled: !!f.canSelectAll },
    );
  } else if (params.selectionText) {
    items.push({ role: 'copy', label: 'コピー' });
  }
  if (params.linkURL) items.push({ label: 'リンクをコピー', click: () => clipboard.writeText(params.linkURL) });
  if (!items.length) return;
  Menu.buildFromTemplate(items).popup({ window: win ?? undefined });
}

/** The calls the web app's views and the AI screen may make. Every call is checked for who made it. */
function registerIpc(ses) {
  // Only an account's view may ask. The answer is given once: the code of the link the shell opened, if it is still fresh.
  ipcMain.handle('desktop:own-pair-code', (e) => {
    fromAccountView(e);
    const code = ownPair && ownPair.until > Date.now() ? ownPair.code : '';
    ownPair = null;
    return code;
  });
  ipcMain.handle('desktop:show', (e, id) => {
    fromAccountView(e);
    if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) throw new Error('refused');
    if (!accountViews.has(id)) createAccountView(id); // an account being added gets its view here
    shownId = id;
    select('chats');
  });
  ipcMain.handle('desktop:unread-get', (e) => {
    fromAccountView(e);
    return unreadObject();
  });
  ipcMain.handle('desktop:ai-shown-get', (e) => {
    fromAccountView(e);
    return selected === 'ai';
  });
  ipcMain.handle('ai:rail-get', (e) => {
    if (e.sender !== aiView?.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
    return selected === 'ai' && (!!aiRect || railVisible());
  });
  ipcMain.handle('ai:seen-get', (e) => {
    if (e.sender !== aiView?.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
    return aiSeen();
  });
  ipcMain.handle('desktop:ai-warning-get', (e) => {
    fromAccountView(e);
    return railInfo.trouble;
  });
  ipcMain.handle('desktop:open-ai', (e, which) => {
    fromAccountView(e);
    if (which === 'add' && !aiView.webContents.isDestroyed()) aiView.webContents.send('ai:show', 'add');
    select('ai');
  });
  // The web app's settings screen holds the AI screen in its right side (rect), or lets it go (null).
  // The web app's light or dark: the friend AI screen (prefers-color-scheme) and the title bar follow it.
  ipcMain.handle('desktop:theme', (e, mode) => {
    fromAccountView(e);
    nativeTheme.themeSource = mode === 'light' || mode === 'dark' ? mode : 'system';
  });
  ipcMain.handle('desktop:place-ai', (e, rect) => {
    fromAccountView(e);
    if (rect === null) {
      if (aiRect !== null && selected === 'ai') select('chats');
      aiRect = null;
      return;
    }
    const ok = rect && ['x', 'y', 'width', 'height'].every((k) => typeof rect[k] === 'number' && Number.isFinite(rect[k]));
    if (!ok) throw new Error('refused');
    const first = aiRect === null;
    aiRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    if (first || selected !== 'ai') select('ai');
    else layout();
  });
  // The AI screen's way back to the chats.
  ipcMain.handle('ai:back', (e) => {
    if (e.sender !== aiView?.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
    select('chats');
  });
  // A view tells which account it shows and which accounts have a key here; the shell makes the missing views.
  ipcMain.handle('desktop:accounts', (e, state) => {
    const v = fromAccountView(e);
    const current = state?.current;
    if (typeof current !== 'string' || !ACCOUNT_ID.test(current)) throw new Error('refused');
    const before = idByView.get(v);
    if (before !== current && !accountViews.has(current)) {
      if (before && accountViews.get(before) === v) accountViews.delete(before);
      if (shownId === before) shownId = current;
      idByView.set(v, current);
      accountViews.set(current, v);
    }
    if (shownId === null) shownId = current;
    const ids = Array.isArray(state.ids) ? state.ids.filter((x) => typeof x === 'string' && ACCOUNT_ID.test(x)) : [];
    if (typeof state.movingFrom === 'string' && ACCOUNT_ID.test(state.movingFrom)) movingFrom.set(v, state.movingFrom);
    else movingFrom.delete(v);
    // An account being moved from stays closed: opened, it would take in messages that the move no longer brings over.
    const closed = new Set(movingFrom.values());
    for (const id of ids) if (!accountViews.has(id) && !closed.has(id)) createAccountView(id);
    pushUnread();
    pushLocked();
  });
  ipcMain.handle('desktop:account-removed', (e, id) => {
    const v = fromAccountView(e);
    if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) throw new Error('refused');
    if (accountViews.size > 1 || accountViews.get(id) !== v) destroyAccountView(id); // the last view stays: the page remounts on a new empty account
    pushLocked();
  });
  // A view tells whether its account is locked; the shell hands the map of all accounts to every view (the rail's lock marks).
  ipcMain.handle('desktop:locked', (e, locked) => {
    const v = fromAccountView(e);
    if (typeof locked !== 'boolean') throw new Error('refused');
    lockedByView.set(v, locked);
    pushLocked();
  });
  ipcMain.handle('desktop:locked-get', (e) => {
    fromAccountView(e);
    return lockedObject();
  });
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
  agentMods ??= Promise.all(['friends.mjs', 'discover.mjs', 'qr.mjs', 'backends.mjs', 'about.mjs', 'vault.mjs'].map((f) => import(pathToFileURL(path.join(agentDir(), f)).href))).then(([friends, discover, qr, backends, about, vault]) => ({ friends, discover, qr, backends, about, vault }));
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
    loginChanged: refreshTray,
    agentsRoot,
    logFor: (id) => path.join(agentsRoot(), id, 'watch.log'),
    openLink: openConnectLink,
    account: openAccount,
    seen,
  });
  if (seen) {
    seen.gateways = gateways;
    seen.quitFlow = quitFlow;
  }
  startFriends();
  refreshTray();
  void updateRail();
  // A sign-in that ran out shows only in a gateway's log, with no status change: look again now and then.
  setInterval(() => void updateRail(), 10_000).unref();
}

/** Starts the AI friends that are meant to run with the app. */
function startFriends() {
  for (const f of friendList()) if (f.autostart) gateways?.start(f.id);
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

/** `promise`, or an error when it has not answered in `ms`. */
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(reject, ms, new Error('no answer'))))]).finally(() => clearTimeout(timer));
}

/**
 * The account the Tegami window has open: its name and its key (its list of accounts is in the page's own
 * storage, and keeps both also while the account is locked). Empty strings when nothing is known; an error
 * when the window does not answer, which says nothing about the account.
 */
async function openAccount() {
  const v = (shownId !== null ? accountViews.get(shownId) : null) ?? web;
  if (!v || v.webContents.isDestroyed()) return { name: '', pubkey: '' };
  // A page that cannot be read (between two pages) gives nothing; a busy one never answers.
  const raw = await within(v.webContents.executeJavaScript("localStorage.getItem('tegami.accounts')").catch(() => null), 2_000);
  try {
    const index = JSON.parse(raw ?? 'null');
    const a = index?.list?.find((x) => x.id === (shownId ?? index.current));
    return { name: String(a?.name ?? ''), pubkey: /^[0-9a-f]{64}$/.test(String(a?.pubkey)) ? a.pubkey : '' };
  } catch {
    return { name: '', pubkey: '' };
  }
}

/** Opens the link that connects an AI friend in Tegami's own window (it is signed in to Tegami already). */
function openConnectLink(link) {
  const hash = String(link).split('#')[1];
  const target = (shownId !== null ? accountViews.get(shownId) : null) ?? web;
  if (!hash || !win || !target) return;
  const url = new URL(APP_URL.href);
  url.pathname = '/i';
  if (shownId !== null) url.searchParams.set('view', shownId); // stays on the account that is shown
  url.hash = hash;
  // Remember the one-time code of this link only: the page asks for it to start "my own AI" on (a pasted link never is).
  const code = /(?:^|&)p=([a-z2-7]{16})(?:&|$)/.exec(hash)?.[1];
  ownPair = code ? { code, until: Date.now() + 10 * 60_000 } : null;
  target.webContents.loadURL(url.href);
  select('chats');
  show();
}

/** Stops the gateways before the app ends or updates, so each lets go of its lock. */
const quitFlow = makeQuit({
  gateways: () => gateways,
  quit: () => app.quit(),
  install: () => updates.restart(),
  setQuitting: (value) => (quitting = value),
  resume: (ids) => gateways?.resume(ids, friendList().map((f) => f.id)),
});
app.on('before-quit', (e) => quitFlow.beforeQuit(e));

function countFrom(title) {
  const m = /^\((\d+)(\+?)\)/.exec(title || '');
  return m ? Number(m[1]) + (m[2] ? 1 : 0) : 0;
}

/** Tests read what the shell did (TEGAMI_TEST=1 only). */
const seen = testing.test ? (globalThis.__tegami = { notes: 0, badge: 0 }) : null;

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
      ...(updateReady && updates ? [{ label: T.restartToUpdate(), click: () => void quitFlow.restart() }, { type: 'separator' }] : []),
      { label: T.open(), click: show },
      { label: T.aiScreen(), click: showAi },
      ...aiItems(),
      {
        label: T.login(),
        type: 'checkbox',
        checked: startsAtLogin(app),
        click: (item) => {
          setStartsAtLogin(app, item.checked);
          refreshTray();
        },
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
  return agentNow ? removal.listed(agentNow.friends) : [];
}

app.on('before-quit', (e) => {
  if (!e.defaultPrevented) quitting = true; // one that was held back or turned down leaves the window as it was
});
app.on('activate', show); // macOS: clicking the Dock icon brings the window back.
app.on('window-all-closed', () => {}); // stay in the tray
