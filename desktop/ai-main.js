// The AI friends screen of the desktop app, the side that has the power: it answers the screen
// (desktop/ai/, a page shipped inside the app and opened from file://) and runs the gateways.
//
// The screen is its own view in the app's window (next to the web app's view), with its own
// session and its own preload. Why it is separate from the web app's view: the AI settings stay on
// this computer, so only this screen's own view may call these handlers (the sender is checked, and
// the web app's view is a different sender), and it cannot reach the internet.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setStartsAtLogin } = require('./login-item');
const removal = require('./removal');

const KINDS = new Set(['claude-code', 'codex', 'ollama', 'anthropic', 'openai', 'gemini', 'openrouter', 'command']);
/** The kinds that answer only with an API key of the owner. */
const KEY_NEEDED = new Set(['anthropic', 'openai', 'gemini', 'openrouter']);
const INSTALL_PAGES = { 'claude-code': 'https://docs.claude.com/en/docs/claude-code/setup', codex: 'https://github.com/openai/codex' };
const ID = /^[a-z0-9][a-z0-9-]*$/;
const JA = (app) => app.getLocale().startsWith('ja');
/** What a gateway's log says when the AI's own sign-in has run out (Claude Code, Codex). */
const SIGNED_OUT = /OAuth session expired|Not logged in|Please run \/login/i;

/** A line of the gateway's log that shows the AI wrote something (so it was signed in then). */
const ANSWERED = /^\[[^\]]*\] (replied to |made a reply draft for |a reply to .* waits for your owner)/;

/** Next to the log: how far it had got when a try of a reply last worked. */
const markFile = (log) => path.join(path.dirname(log), 'signed-in.json');

/** What the screen asks for as "which AI writes the replies", checked: for a new friend and for one chosen again. */
function chosenAi(arg) {
  const b = arg.backend ?? {};
  if (!KINDS.has(b.type)) throw new Error('Choose which AI writes the replies.');
  const backend = { type: b.type };
  if (typeof b.model === 'string' && b.model.trim()) backend.model = b.model.trim();
  if (b.type === 'command') {
    backend.run = String(b.run ?? '');
    backend.promptArg = !!b.promptArg;
  }
  const apiKey = typeof arg.apiKey === 'string' ? arg.apiKey.trim() : '';
  if (KEY_NEEDED.has(b.type) && !apiKey) throw new Error(`No API key for ${b.type}.`);
  return { backend, apiKey: apiKey || undefined };
}

/** The first bytes of a log: another file after it was rotated. */
function headOf(fd) {
  const buf = Buffer.alloc(64);
  return buf.toString('base64', 0, fs.readSync(fd, buf, 0, 64, 0));
}

/** What the log says up to now no longer counts. */
function markSignedIn(log) {
  if (!log) return;
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    fs.writeFileSync(markFile(log), JSON.stringify({ size: fs.fstatSync(fd).size, head: headOf(fd) }));
  } catch {
    // no log yet: nothing to set aside
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * True when the last lines of a log say the sign-in ran out, after the last reply that worked.
 * Only the tail is read. The order of the lines decides, not their times (the gateway writes them in
 * the words of this PC's region, which cannot be read back reliably).
 */
function loggedOutInLog(file) {
  if (!file) return false;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    let from = Math.max(0, size - 4096);
    try {
      const mark = JSON.parse(fs.readFileSync(markFile(file), 'utf8'));
      if (mark.size <= size && headOf(fd).startsWith(mark.head.slice(0, -4))) from = Math.max(from, mark.size);
    } catch {
      // never marked
    }
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').trimEnd().split('\n').slice(-8);
    return lines.findLastIndex((l) => SIGNED_OUT.test(l)) > lines.findLastIndex((l) => ANSWERED.test(l));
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
 * agent() -> Promise of { friends, discover, qr, backends } (the agent's modules, loaded when first needed),
 * openLink(link) opens a connecting link in Tegami's own window, account() -> { name, pubkey } of the account the window has open, oldTasks (old-tasks.js), logFor(id)
 * the log file of a friend, loginChanged() (the app's start at login was changed here), seen (the test hooks, or null).
 */
function setupAi({ app, dialog, ipcMain, nativeImage, shell, view, parent, gateways, agent, oldTasks, logFor, openLink, account, loginChanged, agentsRoot, seen }) {
  let found = { at: 0, list: [] };
  let looking = null; // the look for AIs that is running now

  async function discovered(max = 60_000) {
    if (Date.now() - found.at <= max) return found.list;
    // One look at a time: it starts programs and holds the app up while it reads the PATH, and the screen
    // asks every 2 seconds, so looks that piled up on each other kept the app busy for tens of seconds.
    if (!looking) {
      const look = (async () => (await agent()).discover.discoverAis())();
      looking = look;
      const settle = (list) => {
        if (looking !== look) return; // forgotten: a sign-in was started since
        looking = null;
        if (list) found = { at: Date.now(), list };
      };
      look.then(settle, () => settle(null));
    }
    return looking;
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
    return removal.listed(friends).map((f) => {
      const ai = list.find((a) => a.id === f.backend);
      // Signed out: the sign-in check says so, or the gateway's log says its session ran out.
      const out = (ai?.found && ai.loggedIn === false) || loggedOutInLog(logFor?.(f.id));
      // No kind of AI: its setting cannot be read, so there is no sign-in to speak of.
      return { ...f, status: status[f.id] ?? 'stopped', login: f.backend === '' ? 'broken' : out ? 'out' : 'ok' };
    });
  }

  ipcMain.handle('ai:discover', guard(async () => ({ list: await discovered(0) })));
  ipcMain.handle('ai:friends', guard(async () => {
    void discovered().catch(() => {});
    return { list: await rows() };
  }));

  ipcMain.handle('ai:create', guard(async (arg) => {
    const { friends } = await agent();
    const { backend, apiKey } = chosenAi(arg);
    const made = friends.createFriend({ name: arg.name, backend, apiKey });
    friends.saveShell(made.id, { autostart: true });
    gateways.start(made.id);
    // An AI that answers while the PC is on must start with the PC: Tegami opens (hidden) at login.
    if (!seen) {
      setStartsAtLogin(app, true);
      loginChanged?.();
    }
    return { id: made.id };
  }));

  // The AI chosen again for a friend whose setting cannot be read: backend.json and the API key, and what the friend
  // says of itself (profile.json), so nobody is told the company used before. A gateway that runs reads all of it again
  // at its next reply.
  ipcMain.handle('ai:choose', guard(async (arg) => {
    const { friends, backends, about, vault } = await agent();
    const id = idOf(arg);
    const { backend, apiKey } = chosenAi(arg);
    if (!removal.listed(friends).some((f) => f.id === id)) return { saved: false };
    const dir = path.join(agentsRoot(), id);
    // Read here (the list reads once, without waiting): a setting that can be read is never written over.
    const broken = () => {
      try {
        backends.loadBackend(dir);
        return false;
      } catch (e) {
        if (e.code !== 'BACKEND') throw e;
        return true;
      }
    };
    if (!broken()) return { saved: false };
    // What saveBackend refuses is refused before anything is written in the friend's folder: it is tried in a
    // folder of its own, and what it returns is what will be saved.
    const tried = fs.mkdtempSync(path.join(os.tmpdir(), 'tegami-desktop-tried-'));
    let config;
    try {
      config = backends.saveBackend(tried, backend);
    } finally {
      try {
        fs.rmSync(tried, { recursive: true, force: true });
      } catch {
        // Held by something else (EBUSY): a folder left in the temporary files stops nothing.
      }
    }
    // Read before anything is written: a profile that cannot be read is never written over.
    const profileFile = path.join(dir, 'profile.json');
    let profileWas;
    let profile;
    try {
      profileWas = fs.readFileSync(profileFile, 'utf8');
      profile = JSON.parse(profileWas);
    } catch {
      profile = null;
    }
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('The AI profile (profile.json) cannot be read.');
    // backend.json is written last: until then the setting stays broken, so a stop on the way (the app ends
    // while the key is saved) leaves it to be chosen again, and no gateway answers with half of it.
    let renamed = false;
    const putBack = () => renamed && vault.replaceFile(profileFile, profileWas);
    try {
      // The same model and facts a new friend gets (friends.mjs createFriend). Name and the rest stay.
      vault.replaceFile(profileFile, JSON.stringify({ ...profile, model: backends.backendLabel(config), about: about.aboutOf(config) }, null, 2));
      renamed = true;
      // The model the AI used before answered with: the list and the mark on messages would still say it.
      fs.rmSync(path.join(dir, 'model.json'), { force: true });
      if (apiKey) backends.saveKey(dir, config.type, apiKey); // kept even if what follows fails
      // Saving the key takes a while: the setting may have been written by someone else meanwhile.
      if (!broken()) {
        putBack();
        return { saved: false };
      }
      backends.saveBackend(dir, backend);
    } catch (e) {
      try {
        putBack();
      } catch {
        // The first failure is the one to tell; the setting is still broken, so it can be chosen again.
      }
      throw e;
    }
    markSignedIn(logFor?.(id)); // "not logged in" up to now was said by the AI used before
    return { saved: true };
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
    for (const f of removal.listed((await agent()).friends)) if (f.autostart) gateways.start(f.id);
    return result;
  }));

  /** The sign-in an AI friend uses: one per AI, and one per command for those with a command of their own. */
  function signInOf(f) {
    if (f.backend !== 'command') return f.backend;
    try {
      return `command ${JSON.parse(fs.readFileSync(path.join(agentsRoot(), f.id, 'backend.json'), 'utf8')).run}`;
    } catch {
      return `command of ${f.id}`; // not readable: only its own
    }
  }

  /** A reply of `id` worked, so every AI friend that uses the same sign-in is signed in. */
  async function signedIn(id) {
    const list = removal.listed((await agent()).friends);
    const tried = list.find((f) => f.id === id);
    if (!tried?.backend) return;
    const sign = signInOf(tried);
    for (const f of list) if (signInOf(f) === sign) markSignedIn(logFor?.(f.id));
  }

  ipcMain.handle('ai:try', guard(async (arg) => {
    const id = idOf(arg);
    const { friends, discover } = await agent();
    // The reply is written from here, not by a gateway: give it the PATH a gateway would start with.
    const fresh = discover.freshEnv?.() ?? {};
    const key = Object.keys(fresh).find((k) => k.toLowerCase() === 'path');
    if (key) process.env.PATH = fresh[key];
    const text = await friends.tryFriend(id, 'こんにちは');
    await signedIn(id);
    return { text: String(text).slice(0, 2000) };
  }));

  ipcMain.handle('ai:login', guard(async (arg) => {
    if (!(await agent()).discover.startLogin(String(arg.kind))) throw new Error('Not found on this computer.');
    found.at = 0;
    looking = null;
    // Starting a sign-in proves nothing: the row says "signed out" until a reply works.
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
    const f = removal.listed(friends).find((x) => x.id === id);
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
    gateways.hold(id); // "start" pressed meanwhile, or a pending start, would work in the folder again
    let aside = null;
    try {
      await gateways.stop(id);
      aside = await removal.setAside(agentsRoot(), id);
    } finally {
      if (!aside) gateways.release(id);
    }
    if (!aside) {
      // Left as it is, stopped: a program still works in its folder (a reply being written, or another one).
      throw new Error(ja ? 'ほかのプログラムがフォルダを使っているので、外せませんでした。少し待ってから、もう一度お試しください。' : 'Another program is using the folder, so it was not removed. Wait a little and try again.');
    }
    gateways.drop(id);
    if (!removal.erase(friends, agentsRoot(), aside)) {
      // It is off the list from here on, so this is said above the list, not beside the friend.
      return { removed: true, leftover: ja ? '一部のファイルを消せませんでした。次にTegamiを開いた時に、もう一度消します。' : 'Some files could not be deleted. Tegami deletes them again the next time it opens.' };
    }
    return { removed: true };
  }));

  /** For the rail: how many AI friends run, and whether one is in trouble, signed out or unreadable. */
  async function railInfo() {
    const list = await rows();
    return { running: list.filter((f) => f.status === 'running').length, trouble: list.some((f) => f.status === 'trouble' || f.login !== 'ok') };
  }

  // What a removal could not delete last time goes now.
  void Promise.resolve(agent()).then(({ friends }) => removal.sweep(friends, agentsRoot?.() ?? ''), () => {});

  // Every handler is registered: the screen may load now.
  view.webContents.loadFile(path.join(__dirname, 'ai', 'index.html'));

  return { railInfo };
}

module.exports = { setupAi, makeAiView };
