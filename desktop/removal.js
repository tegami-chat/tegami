// Removing an AI friend. Its folder is renamed first: Windows refuses that while a program still works
// in it (the AI that writes a reply), so nothing is deleted half way. Then the renamed folder is deleted.
//
// This file does not need Electron: the caller gives the agent's friends module and the agents folder.

const fs = require('node:fs');
const path = require('node:path');

// Two hyphens: an id made from a name never starts like this, so no AI friend is taken for a leftover.
const ASIDE = 'removing--';
const isRemoving = (id) => id.startsWith(ASIDE);

/** The AI friends to show and to run: not the ones that are being removed. */
const listed = (friends) => friends.listFriends().filter((f) => !isRemoving(f.id));

/** The files of an AI friend that hold its secrets, or the names the system keeps them under. */
const KEY_FILES = ['key.json', 'keys.json', 'vault.json'];

/** Renames the folder of an AI friend out of the way; null when it stays in use for `tries` x `ms`. */
async function setAside(root, id, { tries = 20, ms = 500 } = {}) {
  const name = `${ASIDE}${id}-${Date.now().toString(36)}`;
  for (let n = 0; ; n++) {
    if (!fs.existsSync(path.join(root, id))) return name; // already gone: nothing to wait for
    try {
      fs.renameSync(path.join(root, id), path.join(root, name));
      return name;
    } catch {
      if (n >= tries) return null;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}

/** Deletes a folder that was set aside, with its keys. True when nothing is left of it. */
function erase(friends, root, name) {
  const dir = path.join(root, name);
  try {
    friends.removeFriend(name); // forgets the keys kept by the system, too
  } catch {
    // tried again below
  }
  if (fs.existsSync(dir)) {
    // The secrets are forgotten by now: what holds them goes first, in case the rest cannot be deleted.
    for (const file of KEY_FILES) {
      try {
        fs.rmSync(path.join(dir, file), { force: true });
      } catch {
        // goes with the rest
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // the caller hears it from the answer
    }
  }
  return !fs.existsSync(dir);
}

const accountOf = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).account;
  } catch {
    return undefined;
  }
};

/**
 * The system keeps a secret under a name made from the folder's path, so an AI friend made again in the
 * same folder uses the same one. Those files of a leftover are deleted here, so their secret is not forgotten.
 */
function keepSharedSecrets(root, name) {
  const now = path.join(root, name.slice(ASIDE.length).replace(/-[^-]*$/, ''));
  for (const file of KEY_FILES) {
    const account = accountOf(path.join(root, name, file));
    if (!account) continue;
    let present;
    try {
      present = JSON.parse(fs.readFileSync(path.join(now, file), 'utf8')).account;
    } catch (err) {
      if (err.code === 'ENOENT') continue; // no such file there
      return false; // it cannot be told whose secret this is: left to the next start
    }
    if (present !== account) continue;
    try {
      fs.rmSync(path.join(root, name, file), { force: true });
    } catch {
      // then the secret is left to the next start: see sweep
      return false;
    }
  }
  return true;
}

/** At a start: what an earlier removal left behind is deleted. */
function sweep(friends, root) {
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) if (isRemoving(name) && keepSharedSecrets(root, name)) erase(friends, root, name);
}

module.exports = { isRemoving, listed, setAside, erase, sweep };
