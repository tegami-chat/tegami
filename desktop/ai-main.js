// The AI friends screen of the desktop app, the side that has the power: it answers the screen
// (desktop/ai/, a page shipped inside the app and opened from file://) and runs the gateways.
//
// Why the screen is local and not a page of app.tegami.chat: that page is loaded from the
// internet every time, so a changed page could otherwise change the AI settings of this computer
// (opening the AI's tools, say). The AI settings stay on this computer. Only this screen's own
// window may call these handlers (the sender is checked), and it cannot reach the internet.

const path = require('node:path');

const KINDS = new Set(['claude-code', 'codex', 'ollama', 'anthropic', 'openai', 'gemini', 'openrouter', 'command']);
const INSTALL_PAGES = { 'claude-code': 'https://docs.claude.com/en/docs/claude-code/setup', codex: 'https://github.com/openai/codex' };
const ID = /^[a-z0-9][a-z0-9-]*$/;
const JA = (app) => app.getLocale().startsWith('ja');

/**
 * deps: electron objects (app, BrowserWindow, dialog, ipcMain, session, shell), gateways (gateways.js),
 * agent() -> Promise of { friends, discover } (the agent's modules, loaded when first needed),
 * openLink(link) opens a connecting link in Tegami's own window, seen (the test hooks, or null).
 */
function setupAi({ app, BrowserWindow, dialog, ipcMain, session, shell, gateways, agent, openLink, seen }) {
  let win = null;
  let found = { at: 0, list: [] };

  async function discovered(max = 60_000) {
    if (Date.now() - found.at > max) {
      found = { at: Date.now(), list: await (await agent()).discover.discoverAis() };
    }
    return found.list;
  }

  /** Who may call: only the screen's own window, showing a file that ships with the app. */
  function guard(fn) {
    return async (e, arg) => {
      if (!win || e.sender !== win.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
      try {
        return { ok: true, ...(await fn(arg ?? {})) };
      } catch (err) {
        return { ok: false, error: String(err.message ?? err).slice(0, 500) };
      }
    };
  }

  const idOf = (arg) => {
    if (!ID.test(String(arg.id))) throw new Error('Unknown AI friend.');
    return String(arg.id);
  };

  async function rows() {
    const { friends } = await agent();
    const list = found.list;
    const status = gateways.snapshot();
    return friends.listFriends().map((f) => {
      const ai = list.find((a) => a.id === f.backend);
      return { ...f, status: status[f.id] ?? 'stopped', login: ai?.found && ai.loggedIn === false ? 'out' : 'ok' };
    });
  }

  ipcMain.handle('ai:discover', guard(async () => ({ list: await discovered(0) })));
  ipcMain.handle('ai:friends', guard(async () => {
    void discovered().catch(() => {});
    return { list: await rows() };
  }));

  ipcMain.handle('ai:create', guard(async (arg) => {
    const { friends } = await agent();
    const b = arg.backend ?? {};
    if (!KINDS.has(b.type)) throw new Error('Choose which AI writes the replies.');
    const backend = { type: b.type };
    if (typeof b.model === 'string' && b.model.trim()) backend.model = b.model.trim();
    if (b.type === 'command') {
      backend.run = String(b.run ?? '');
      backend.promptArg = !!b.promptArg;
    }
    const made = friends.createFriend({ name: arg.name, backend, apiKey: typeof arg.apiKey === 'string' ? arg.apiKey : undefined });
    friends.saveShell(made.id, { autostart: true });
    gateways.start(made.id);
    // An AI that answers while the PC is on must start with the PC: Tegami opens (hidden) at login.
    if (!seen) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    return { id: made.id };
  }));

  ipcMain.handle('ai:start', guard(async (arg) => {
    gateways.start(idOf(arg));
    return {};
  }));
  ipcMain.handle('ai:stop', guard(async (arg) => {
    await gateways.stop(idOf(arg));
    return {};
  }));
  ipcMain.handle('ai:autostart', guard(async (arg) => {
    (await agent()).friends.saveShell(idOf(arg), { autostart: !!arg.on });
    return {};
  }));

  ipcMain.handle('ai:detail', guard(async (arg) => ({ detail: (await agent()).friends.friendDetail(idOf(arg)) })));
  ipcMain.handle('ai:instructions', guard(async (arg) => {
    const { friends } = await agent();
    const id = idOf(arg);
    // Empty text, or a request to reset, goes back to the default. The gateway reads the file at each reply: no restart.
    if (arg.reset) friends.resetFriendInstructions(id);
    else friends.setFriendInstructions(id, String(arg.text ?? ''));
    return { detail: friends.friendDetail(id) };
  }));
  ipcMain.handle('ai:settings', guard(async (arg) => {
    const { friends } = await agent();
    const id = idOf(arg);
    friends.setFriendSettings(id, { remember: arg.remember, keepDays: arg.keepDays, dailyReplies: arg.dailyReplies });
    // The gateway reads the settings once, when it starts: one that is meant to run starts again so they apply.
    // One the person stopped (or that runs elsewhere) stays as it is.
    const state = gateways.statusOf(id);
    if (state === 'running' || state === 'waiting' || state === 'trouble') {
      await gateways.stop(id);
      gateways.start(id);
    }
    return { detail: friends.friendDetail(id) };
  }));

  ipcMain.handle('ai:connect', guard(async (arg) => {
    const id = idOf(arg);
    const { link } = (await agent()).friends.pairLink(id);
    gateways.start(id); // the gateway answers the code the app sends back
    openLink(link);
    return {};
  }));

  ipcMain.handle('ai:try', guard(async (arg) => {
    const text = await (await agent()).friends.tryFriend(idOf(arg), 'こんにちは');
    return { text: String(text).slice(0, 2000) };
  }));

  ipcMain.handle('ai:login', guard(async (arg) => {
    if (!(await agent()).discover.startLogin(String(arg.kind))) throw new Error('Not found on this computer.');
    found.at = 0;
    return {};
  }));

  ipcMain.handle('ai:install', guard(async (arg) => {
    const page = INSTALL_PAGES[arg.kind];
    if (page) shell.openExternal(page);
    return {};
  }));

  ipcMain.handle('ai:remove', guard(async (arg) => {
    const id = idOf(arg);
    const { friends } = await agent();
    const f = friends.listFriends().find((x) => x.id === id);
    if (!f) throw new Error('Unknown AI friend.');
    const ja = JA(app);
    // The question is asked here, in the app's own dialog, not by the screen: the screen cannot answer for the person.
    const yes =
      seen && seen.confirm !== undefined
        ? seen.confirm
        : (
            await dialog.showMessageBox(win, {
              type: 'warning',
              buttons: [ja ? '外す' : 'Remove', ja ? 'やめる' : 'Cancel'],
              defaultId: 1,
              cancelId: 1,
              message: ja ? `「${f.name}」を外しますか？` : `Remove "${f.name}"?`,
              detail: ja
                ? 'このAIの鍵と、このAIとの会話の記録が、このパソコンから消えます。戻せません。\nTegamiの友だちの一覧に残った相手は、Tegamiの中で別に消してください。'
                : "This AI's key and its conversation records are deleted from this computer. This cannot be undone.\nThe friend that stays in your Tegami list is deleted in Tegami, separately.",
            })
          ).response === 0;
    if (!yes) return { removed: false };
    await gateways.stop(id);
    friends.removeFriend(id);
    gateways.drop(id);
    return { removed: true };
  }));

  /** Opens the screen (once: a second call brings the first to the front). */
  function open() {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return win;
    }
    // Its own session: no cookies of the web app, and nothing but files of this app can load.
    const ses = session.fromPartition('tegami-ai-screen');
    ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file://') && !details.url.startsWith('devtools://') }));
    win = new BrowserWindow({
      width: 780,
      height: 760,
      minWidth: 520,
      minHeight: 480,
      title: JA(app) ? 'AIの友だち' : 'AI friends',
      icon: path.join(__dirname, 'build', 'icon.png'),
      backgroundColor: '#f5fbf4',
      autoHideMenuBar: true,
      webPreferences: {
        session: ses,
        preload: path.join(__dirname, 'ai-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.removeMenu();
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    win.on('closed', () => (win = null));
    win.loadFile(path.join(__dirname, 'ai', 'index.html'));
    return win;
  }

  return { open, window: () => win };
}

module.exports = { setupAi };
