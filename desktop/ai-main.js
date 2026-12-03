// The AI friends screen of the desktop app, the side that has the power: it answers the screen
// (desktop/ai/, a page shipped inside the app and opened from file://) and runs the gateways.
//
// The screen is its own view in the app's window (next to the web app's view), with its own
// session and its own preload. Why it is separate from the web app's view: the AI settings stay on
// this computer, so only this screen's own view may call these handlers (the sender is checked, and
// the web app's view is a different sender), and it cannot reach the internet.

const fs = require('node:fs');
const path = require('node:path');

const KINDS = new Set(['claude-code', 'codex', 'ollama', 'anthropic', 'openai', 'gemini', 'openrouter', 'command']);
const INSTALL_PAGES = { 'claude-code': 'https://docs.claude.com/en/docs/claude-code/setup', codex: 'https://github.com/openai/codex' };
const ID = /^[a-z0-9][a-z0-9-]*$/;
const JA = (app) => app.getLocale().startsWith('ja');
/** What a gateway's log says when the AI's own sign-in has run out (Claude Code, Codex). */
const SIGNED_OUT = /OAuth session expired|Not logged in|Please run \/login/i;

/** True when the last lines of a log say the sign-in ran out. Only the tail is read. */
function loggedOutInLog(file) {
  if (!file) return false;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return SIGNED_OUT.test(buf.toString('utf8').trimEnd().split('\n').slice(-8).join('\n'));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The view that shows the AI screen: its own session (no cookies of the web app; nothing but files of this app loads). Not loaded yet: setupAi loads it once it answers. */
function makeAiView({ WebContentsView, session }) {
  const ses = session.fromPartition('tegami-ai-screen');
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file://') && !details.url.startsWith('devtools://') && !details.url.startsWith('data:image/') }));
  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, 'ai-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const wc = view.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  return view;
}

/**
 * deps: electron objects (app, dialog, ipcMain, shell), view (makeAiView), parent() the window that holds it, gateways (gateways.js),
 * agent() -> Promise of { friends, discover, qr } (the agent's modules, loaded when first needed),
 * openLink(link) opens a connecting link in Tegami's own window, account() -> { name, pubkey } of the account the window has open, oldTasks (old-tasks.js), logFor(id)
 * the log file of a friend, seen (the test hooks, or null).
 */
function setupAi({ app, dialog, ipcMain, nativeImage, shell, view, parent, gateways, agent, oldTasks, logFor, openLink, account, seen }) {
  let found = { at: 0, list: [] };

  async function discovered(max = 60_000) {
    if (Date.now() - found.at > max) {
      found = { at: Date.now(), list: await (await agent()).discover.discoverAis() };
    }
    return found.list;
  }

  /** Who may call: only the screen's own view, showing a file that ships with the app. */
  function guard(fn) {
    return async (e, arg) => {
      if (e.sender !== view.webContents || !String(e.senderFrame?.url).startsWith('file://')) throw new Error('refused');
      try {
        return { ok: true, ...(await fn(arg ?? {})) };
      } catch (err) {
        return { ok: false, error: String(err.message ?? err).slice(0, 500) };
      }
    };
  }

  /** The middle square of a picture, 256 px on a side, as PNG bytes; null when it is not a picture. */
  function squarePng(img) {
    if (!img || img.isEmpty()) return null;
    const { width, height } = img.getSize();
    const side = Math.min(width, height);
    const square = img.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side });
    return square.resize({ width: 256, height: 256, quality: 'best' }).toPNG();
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
      // Signed out: the sign-in check says so, or the gateway's log says its session ran out.
      const out = (ai?.found && ai.loggedIn === false) || loggedOutInLog(logFor?.(f.id));
      return { ...f, status: status[f.id] ?? 'stopped', login: out ? 'out' : 'ok' };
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
    await restartIfRunning(id);
    return { detail: friends.friendDetail(id) };
  }));

  // The account open in Tegami's window: its name ("テストAとつながっています", or before the button) and its key
  // (the screen compares it with each AI's owner). Empty when there is none.
  ipcMain.handle('ai:account', guard(async () => {
    const a = (await account?.()) ?? {};
    return { name: String(a.name ?? '').slice(0, 60), pubkey: String(a.pubkey ?? '') };
  }));

  /** Starts a gateway that is meant to run again, so it reads what changed (it sends the new profile card at start). */
  async function restartIfRunning(id) {
    const state = gateways.statusOf(id);
    if (state === 'running' || state === 'waiting' || state === 'trouble') {
      await gateways.stop(id);
      gateways.start(id);
    }
  }

  ipcMain.handle('ai:rename', guard(async (arg) => {
    const id = idOf(arg);
    const name = (await agent()).friends.renameFriend(id, arg.name);
    await restartIfRunning(id);
    return { name };
  }));

  // The owner's picture of an AI friend, as a data: URL (the screen loads nothing but its own files and data: images).
  ipcMain.handle('ai:picture', guard(async (arg) => {
    const png = (await agent()).friends.friendPicture(idOf(arg));
    return { src: png ? `data:image/png;base64,${png.toString('base64')}` : '' };
  }));

  // A picture chosen in the app's own dialog (the screen cannot read files), made square and small here.
  ipcMain.handle('ai:picture-choose', guard(async (arg) => {
    const id = idOf(arg);
    const ja = JA(app);
    let file = seen?.pictureFile;
    if (!file) {
      const r = await dialog.showOpenDialog(parent(), {
        title: ja ? 'アイコンにする画像' : 'Picture for the icon',
        properties: ['openFile'],
        filters: [{ name: ja ? '画像' : 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
      });
      if (r.canceled || !r.filePaths.length) return { changed: false };
      file = r.filePaths[0];
    }
    const png = squarePng(nativeImage.createFromPath(file));
    if (!png) throw new Error(ja ? 'この画像は読めませんでした。' : 'This picture could not be read.');
    (await agent()).friends.setFriendPicture(id, png);
    await restartIfRunning(id);
    return { changed: true };
  }));

  ipcMain.handle('ai:picture-reset', guard(async (arg) => {
    const id = idOf(arg);
    (await agent()).friends.setFriendPicture(id, null);
    await restartIfRunning(id);
    return {};
  }));

  ipcMain.handle('ai:connect', guard(async (arg) => {
    const id = idOf(arg);
    const { link } = (await agent()).friends.pairLink(id);
    gateways.start(id); // the gateway answers the code the app sends back
    openLink(link);
    return {};
  }));

  // The QR code of the connecting link, for people who use Tegami only on the phone. It is drawn here
  // (agent/qr.mjs) and handed over as a data: URL; nothing is loaded from the internet.
  ipcMain.handle('ai:qr', guard(async (arg) => {
    const id = idOf(arg);
    const mods = await agent();
    const { link, expires } = mods.friends.pairLink(id);
    gateways.start(id); // the gateway answers the code the phone sends back
    return { src: `data:image/svg+xml;base64,${Buffer.from(mods.qr.qrSvg(link)).toString('base64')}`, expires };
  }));

  // Old Task Scheduler registrations: listed for the notice; removed only by its button.
  let oldSeen = { at: 0, ids: [] };
  ipcMain.handle('ai:oldtasks', guard(async () => {
    if (Date.now() - oldSeen.at > (seen ? 0 : 20_000)) oldSeen = { at: Date.now(), ids: await oldTasks.list() };
    return { ids: oldSeen.ids };
  }));
  ipcMain.handle('ai:oldtasks-remove', guard(async () => {
    const result = await oldTasks.remove();
    oldSeen = { at: 0, ids: [] };
    // The gateways of the app take over: every friend meant to run with the PC starts now (one that runs is left alone).
    for (const f of (await agent()).friends.listFriends()) if (f.autostart) gateways.start(f.id);
    return result;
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
            await dialog.showMessageBox(parent(), {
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

  /** For the rail: how many AI friends run, and whether one is in trouble or signed out. */
  async function railInfo() {
    const list = await rows();
    return { running: list.filter((f) => f.status === 'running').length, trouble: list.some((f) => f.status === 'trouble' || f.login === 'out') };
  }

  // Every handler is registered: the screen may load now.
  view.webContents.loadFile(path.join(__dirname, 'ai', 'index.html'));

  return { railInfo };
}

module.exports = { setupAi, makeAiView };
