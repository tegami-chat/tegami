// AI friends as functions, for a program that has a screen (the desktop app): make one, list them,
// make the link that connects one to its owner, ask one once, remove one. Each AI friend has its
// own folder under agentsRoot() (lib.mjs), and its own gateway process (gateway.mjs, `watch`).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aboutOf } from './about.mjs';
import { BACKENDS, backendLabel, loadBackend, loadKeys, saveBackend, saveKey } from './backends.mjs';
import { createGateway } from './gateway.mjs';
import { DEFAULT_INSTRUCTIONS, MAX_INSTRUCTIONS, SAFETY_LINES, loadInstructions, permissions, resetInstructions, saveInstructions } from './instructions.mjs';
import { Agent, SETTING_RANGE, agentsRoot, forget, loadSettings, saveSettings } from './lib.mjs';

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

/** The AI friends made on this computer: { id, name, model, backend, autostart, owner, alive }. */
export function listFriends() {
  const root = agentsRoot();
  if (!existsSync(root)) return [];
  const out = [];
  for (const id of readdirSync(root)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) continue;
    const dir = join(root, id);
    if (!existsSync(join(dir, 'key.json'))) continue;
    const profile = read(dir, 'profile.json', { name: id, model: '' });
    const backend = read(dir, 'backend.json', { type: 'claude-code' });
    out.push({
      id,
      name: profile.name,
      model: profile.model,
      about: profile.about ?? aboutOf(backend),
      backend: backend.type,
      autostart: loadShell(id).autostart,
      paired: !!read(dir, 'owner-card.json', null) || existsSync(join(dir, 'contacts.json')),
      // The stop the owner's app (or `stop`) set: the process runs, but nothing is answered.
      stopped: !!read(dir, 'stop.json', null)?.stopped,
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

/**
 * Removes an AI friend for good: its key, its conversation records and its API keys (also from the
 * system's secret store where that holds them). The gateway process must be stopped first.
 */
export function removeFriend(id) {
  const dir = folder(id);
  if (!existsSync(dir)) return false;
  for (const file of ['key.json', 'keys.json', 'vault.json']) forget(read(dir, file, null));
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** The settings the screen may change. tools, modelCheck and the MCP ones stay with `tegami-agent setting`. */
const SCREEN_SETTINGS = ['remember', 'keepDays', 'dailyReplies'];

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
    ...permissions(dir),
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
