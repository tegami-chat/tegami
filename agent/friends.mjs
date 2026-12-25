// AI friends as functions, for a program that has a screen (the desktop app): make one, list them,
// make the link that connects one to its owner, ask one once, remove one. Each AI friend has its
// own folder under agentsRoot() (lib.mjs), and its own gateway process (gateway.mjs, `watch`).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aboutOf, withModel } from './about.mjs';
import { BACKENDS, backendLabel, loadBackend, loadKeys, saveBackend, saveKey, stopLeftovers } from './backends.mjs';
import { createGateway, pidIn } from './gateway.mjs';
import { DEFAULT_INSTRUCTIONS, MAX_INSTRUCTIONS, SAFETY_LINES, loadInstructions, permissions, resetInstructions, saveInstructions } from './instructions.mjs';
import { Agent, OWNER_CARD_KIND, SETTING_RANGE, agentsRoot, forget, loadSettings, saveSettings, stoppedIn } from './lib.mjs';
import { verifyEvent } from 'nostr-tools/pure';

const read = (dir, file, fallback) => {
  try {
    return JSON.parse(readFileSync(join(dir, file), 'utf8'));
  } catch {
    return fallback;
  }
};

/** A folder name for an AI friend: letters and digits of the name, and a number when it is taken. */
export function friendId(name, root = agentsRoot()) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'ai';
  let id = base;
  for (let n = 2; existsSync(join(root, id)); n++) id = `${base}-${n}`;
  return id;
}

const folder = (id) => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(id))) throw new Error('Unknown AI friend.');
  return join(agentsRoot(), id);
};

/** What the desktop app keeps about one AI friend that the gateway does not need: whether it starts with the app. */
export function loadShell(id) {
  return { autostart: true, ...read(folder(id), 'shell.json', {}) };
}

export function saveShell(id, patch) {
  const next = { ...loadShell(id), ...patch };
  writeFileSync(join(folder(id), 'shell.json'), JSON.stringify(next));
  return next;
}

/**
 * Who this AI friend is connected to as its owner, by what the owner's app handed over (owner-card.json,
 * kept in plain text): the pubkey of a card signed by that key for this AI, or null. The card is
 * checked again here (the signature, and that it names this AI); its expiry is not (connected stays connected).
 */
export function ownerOf(dir, aiPubkey) {
  const card = read(dir, 'owner-card.json', null)?.card;
  if (!card || typeof card !== 'object' || card.kind !== OWNER_CARD_KIND || !aiPubkey) return null;
  if (!Array.isArray(card.tags) || !card.tags.some((t) => t[0] === 'p' && t[1] === aiPubkey)) return null;
  try {
    return verifyEvent(card) ? card.pubkey : null;
  } catch {
    return null;
  }
}

/** The time the owner's picture for this AI was last changed (avatar.png), or 0 when it uses the default. */
const pictureAt = (dir) => {
  try {
    return Math.floor(statSync(join(dir, 'avatar.png')).mtimeMs);
  } catch {
    return 0;
  }
};

/** The AI friends made on this computer: { id, name, model, about, backend, autostart, owner, picture, alive }. */
export function listFriends() {
  const root = agentsRoot();
  if (!existsSync(root)) return [];
  const out = [];
  for (const id of readdirSync(root)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) continue;
    const dir = join(root, id);
    if (!existsSync(join(dir, 'key.json'))) continue;
    const profile = read(dir, 'profile.json', { name: id, model: '' });
    // One friend whose setting cannot be read is still listed, with no AI shown.
    let backend = { type: '' };
    try {
      backend = loadBackend(dir, { tries: 1 });
    } catch {}
    const key = read(dir, 'key.json', {});
    out.push({
      id,
      name: profile.name,
      model: profile.model,
      // Claude Code and Codex choose their own model: it is known once one of them answered (model.json).
      about: withModel(profile.about ?? aboutOf(backend), read(dir, 'model.json', null)?.model),
      owner: ownerOf(dir, key.pubkey),
      picture: pictureAt(dir),
      backend: backend.type,
      autostart: loadShell(id).autostart,
      paired: !!read(dir, 'owner-card.json', null) || existsSync(join(dir, 'contacts.json')),
      // The stop the owner's app (or `stop`) set: the process runs, but nothing is answered.
      stopped: stoppedIn(dir),
      alive: read(dir, 'state.json', {}).alive ?? 0,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Makes an AI friend: its own key, its backend (which AI writes the replies), and an API key when
 * the backend takes one. backend: { type, model?, url?, run?, promptArg?, runWithTools? } as
 * saveBackend takes it. Returns { id, name, model }.
 */
export function createFriend({ name, backend, apiKey }) {
  const shown = String(name ?? '').trim().slice(0, 40);
  if (!shown) throw new Error('Give the AI a name.');
  if (!backend?.type) throw new Error('Choose which AI writes the replies.');
  const id = friendId(shown);
  const dir = folder(id);
  mkdirSync(dir, { recursive: true });
  try {
    const agent = new Agent(id);
    const config = saveBackend(dir, backend);
    if (apiKey && BACKENDS[config.type].key) saveKey(dir, config.type, String(apiKey).trim());
    agent.init({ name: shown, model: backend.label || backendLabel(config), about: aboutOf(config) });
    return { id, name: shown, model: agent.profile.model };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The link that connects this AI friend to a person who opens it in their Tegami (one time, `minutes` long). */
export function pairLink(id, minutes = 10) {
  const agent = new Agent(id);
  if (!agent.ready) throw new Error('This AI friend has no key yet.');
  const { link, expires } = agent.startPairing(Math.round(minutes * 60));
  return { link, expires };
}

/** Asks the AI friend once with its backend and its instructions, like `try`: the reply, or an error that says what is wrong. */
export async function tryFriend(id, text = 'こんにちは') {
  const agent = new Agent(id);
  if (!agent.ready) throw new Error('This AI friend has no key yet.');
  // An everyday reply (with the owner's instructions), but with no person: nothing is kept.
  return createGateway(agent).responder()(String(text));
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The files naming secrets in the system's store: each is forgotten there before the file goes. */
const SECRETS = ['vault.json', 'keys.json', 'key.json'];
/** The last to go: shell.json says not to start a friend that is half removed, and stays while it is listed. */
const LAST = ['vault.json', 'keys.json', 'shell.json', 'key.json'];

/**
 * One go at emptying the folder of an AI friend. The conversation records go first and key.json,
 * which keeps the friend in the list, goes last: whatever stops it, removing again goes on from there.
 */
function removeFolder(dir) {
  const names = readdirSync(dir);
  // Everything else is tried, also past one that cannot be deleted; the secrets wait for all of it.
  let failed = null;
  for (const name of names.filter((n) => !LAST.includes(n))) {
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch (e) {
      failed ??= e;
    }
  }
  if (failed) throw failed;
  for (const name of LAST.filter((n) => names.includes(n))) {
    if (SECRETS.includes(name)) forget(read(dir, name, null));
    rmSync(join(dir, name), { force: true });
  }
  rmdirSync(dir);
}

/**
 * Removes an AI friend for good: its key, its conversation records and its API keys (also from the
 * system's secret store where that holds them). The gateway process must be stopped first; what a
 * reply left running is stopped here. Throws when something cannot be removed.
 */
export function removeFriend(id) {
  const dir = folder(id);
  if (!existsSync(dir)) return false;
  // A watcher that was just told to stop gets a moment to leave.
  const running = () => pidIn(join(dir, 'watch.pid')) || pidIn(join(dir, 'keep.pid'));
  for (let i = 0; i < 30 && running(); i++) pause(100);
  if (running()) throw new Error('This AI friend is still running. Stop it first, then remove it again.');
  // First: a removal that stops half way must not leave a friend that starts with the app.
  try {
    saveShell(id, { autostart: false });
  } catch {
    // The removal goes on; a full disk must not stop it.
  }
  stopLeftovers(dir, { all: true });
  for (let i = 0; ; i++) {
    try {
      removeFolder(dir);
    } catch (e) {
      // Windows keeps what a program still has open: a stopped one lets go a moment later.
      if (i === 5) throw new Error(`Not everything of this AI friend could be deleted (${e.code ?? e.message}). Close what uses its folder, then remove it again: ${dir}`);
      pause(200);
      continue;
    }
    if (existsSync(dir)) throw new Error(`The folder of this AI friend is still there. Remove it again: ${dir}`);
    return true;
  }
}

/**
 * Gives an AI friend another name (what its friends see: its profile card and the tag on its messages).
 * The four facts stay as they are: they come from what was added, not from the name.
 */
export function renameFriend(id, name) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  const shown = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!shown) throw new Error('Give the AI a name.');
  const profile = read(dir, 'profile.json', { name: id, model: '' });
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ ...profile, name: shown }, null, 2));
  return shown;
}

/** The biggest picture kept (a PNG made small by the desktop app first). */
export const MAX_PICTURE = 512 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Sets the picture of an AI friend (PNG bytes), or goes back to the default with null. */
export function setFriendPicture(id, png) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  const file = join(dir, 'avatar.png');
  if (png === null) {
    rmSync(file, { force: true });
    return 0;
  }
  const bytes = Buffer.from(png);
  if (bytes.length > MAX_PICTURE || !bytes.subarray(0, 8).equals(PNG)) throw new Error('The picture must be a PNG up to 512 KB.');
  writeFileSync(file, bytes);
  return pictureAt(dir);
}

/** The owner's picture of an AI friend (PNG bytes), or null when it uses the default. */
export function friendPicture(id) {
  try {
    return readFileSync(join(folder(id), 'avatar.png'));
  } catch {
    return null;
  }
}

/** The settings the screen may change. tools, modelCheck and the MCP ones stay with `tegami-agent setting`. */
const SCREEN_SETTINGS = ['remember', 'keepDays', 'dailyReplies'];

// Nothing is said about what an AI may do while its setting cannot be read: the screen still opens.
function permissionsOf(dir) {
  try {
    return permissions(dir);
  } catch (e) {
    if (e.code !== 'BACKEND') throw e;
    return { allowed: [], denied: [] };
  }
}

/**
 * What the instructions and settings screen of one AI friend shows: the fixed rules, the owner's
 * part, the settings it may change (with their ranges), and what the AI may and may not do.
 */
export function friendDetail(id) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  const s = loadSettings(dir);
  return {
    safety: SAFETY_LINES,
    instructions: loadInstructions(dir).text,
    custom: loadInstructions(dir).custom,
    defaultInstructions: DEFAULT_INSTRUCTIONS,
    maxInstructions: MAX_INSTRUCTIONS,
    settings: Object.fromEntries(SCREEN_SETTINGS.map((k) => [k, s[k]])),
    ranges: { keepDays: SETTING_RANGE.keepDays, dailyReplies: SETTING_RANGE.dailyReplies },
    ...permissionsOf(dir),
  };
}

/** Saves the owner's part of the instructions (empty: the default). The gateway reads it at its next reply. */
export function setFriendInstructions(id, text) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  return saveInstructions(dir, text);
}

export function resetFriendInstructions(id) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  return resetInstructions(dir);
}

/** Saves remember, keepDays and dailyReplies (checked by lib.mjs). The gateway must be started again to use them. */
export function setFriendSettings(id, patch) {
  const dir = folder(id);
  if (!existsSync(join(dir, 'key.json'))) throw new Error('Unknown AI friend.');
  const own = {};
  for (const k of SCREEN_SETTINGS) if (k in patch) own[k] = patch[k];
  return saveSettings(dir, own);
}

export { loadBackend, loadKeys };
