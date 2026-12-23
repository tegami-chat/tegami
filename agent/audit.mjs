// `tegami-agent audit`: lists the settings of an AI friend that are riskier than the defaults,
// and how to put each back. It only reads: nothing is written, no relay, no AI.
//
// Never printed: keys, tokens, people's names or npubs, and the owner's own command lines (they
// can hold a token). Only setting names, on/off, counts and the commands that fix them.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKENDS, commandSpec, loadBackend } from './backends.mjs';
import { Agent, DEFAULT_SETTINGS, agentsRoot, loadSettings } from './lib.mjs';
import { isSealed, recordsKey, unseal } from './vault.mjs';

/** More people than this (besides the owner) who may be answered is a warning. */
export const ALLOWED_MANY = 10;

/**
 * facts: { settings, allowed (people besides the owner), plainKey, plainApiKeys, customCommand, hasOwner,
 * ownerCard (a card that is good now) }. suffix goes after each command (--agent <name>).
 * Returns [{ level: 'warning' | 'note', what, why, fix }].
 */
export function auditFindings(facts, suffix = '') {
  const s = facts.settings;
  const out = [];
  const add = (level, what, why, fix) => out.push({ level, what, why, fix });
  const run = (line) => `tegami-agent ${line}${suffix}`;
  const set = (name) => run(`setting ${name} ${typeof DEFAULT_SETTINGS[name] === 'boolean' ? (DEFAULT_SETTINGS[name] ? 'on' : 'off') : DEFAULT_SETTINGS[name]}`);

  if (s.tools) add('warning', 'The setting "tools" is on.', "A friend's message could make the AI use its tools on this computer.", set('tools'));
  if (!s.modelCheck) add('warning', 'The setting "modelCheck" is off.', 'Replies go out without the AI check.', set('modelCheck'));
  const n = facts.allowed;
  if (n > 0) {
    add(
      n > ALLOWED_MANY ? 'warning' : 'note',
      `People besides you the AI may reply to: ${n}.`,
      'Each of them can have the AI read their words and answer them.',
      `Shorten the list in the Tegami app (the "AI" settings), or stop the AI: ${run('stop')}`,
    );
  }
  for (const name of ['mcpContacts', 'mcpPeerAis', 'mcpGroups']) {
    if (s[name]) add('warning', `The setting "${name}" is on.`, 'Words written by people other than you go into MCP conversations.', set(name));
  }
  if (s.dailyReplies > DEFAULT_SETTINGS.dailyReplies) {
    add('warning', `"dailyReplies" is ${s.dailyReplies} (default ${DEFAULT_SETTINGS.dailyReplies}).`, 'More messages can go out, and be paid for, before the daily limit stops them.', set('dailyReplies'));
  }
  if (s.keepDays > DEFAULT_SETTINGS.keepDays) {
    add('note', `"keepDays" is ${s.keepDays} (default ${DEFAULT_SETTINGS.keepDays}).`, 'Conversations stay on this computer longer.', set('keepDays'));
  }
  if (facts.plainKey) {
    add(
      'warning',
      "The AI's secret key is kept unencrypted.",
      'Anyone with a copy of the folder (a backup, a synced drive) can act as this AI.',
      `Where this computer has a secret store, the key moves into it the next time you run a command such as: ${run('invite')} (with TEGAMI_SECRET_STORE unset). Without one, keep the folder out of backups and shared drives.`,
    );
  }
  if (facts.plainApiKeys) {
    add(
      'warning',
      'The API keys are kept unencrypted.',
      'Anyone with a copy of the folder can use them, and the use is billed to you.',
      `Where this computer has a secret store, save the key again (with TEGAMI_SECRET_STORE unset): ${run('key')}. Without one, keep the folder out of backups and shared drives.`,
    );
  }
  if (facts.customCommand) {
    add('note', 'The backend is a command line you wrote.', 'The gateway cannot check that it runs with tools closed.', `Check the line yourself (${run('backend')}), or use a ready-made one: ${run('backend claude-code')}`);
  }
  if (!facts.hasOwner) {
    add('note', 'This AI has no owner.', 'It replies to nobody.', run('pair'));
  } else if (!facts.ownerCard) {
    add('note', "The owner's card for this AI is missing or has run out.", 'It replies to nobody.', `Open the Tegami app as the owner so that it sends a new card, or pair again: ${run('pair')}`);
  }
  return out;
}

/** The facts auditFindings needs, from an Agent (or readAgent's view of one) and its folder. */
export function auditFacts(agent) {
  const owner = agent.owner;
  const backend = loadBackend(agent.dir);
  const b = BACKENDS[backend?.type];
  const apiKeys = readJson(agent.dir, 'keys.json') ?? {};
  return {
    settings: loadSettings(agent.dir),
    allowed: new Set(agent.allowed.filter((p) => p !== owner?.pubkey)).size,
    plainKey: typeof agent.keyRecord?.secretHex === 'string',
    // Only whether they are plain: the values are not looked at further.
    plainApiKeys: Object.keys(apiKeys).length > 0 && typeof apiKeys.store !== 'string',
    customCommand: b?.kind === 'command' && !b.preset && !!commandSpec(backend),
    hasOwner: !!owner,
    ownerCard: !!agent.ownerCard,
  };
}

function readJson(dir, file) {
  try {
    return JSON.parse(readFileSync(join(dir, file), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The parts of an Agent the audit reads, without making one: `new Agent` creates the folder and
 * moves old files to their new form (the key into the store, old messages off the disk).
 */
export function readAgent(name = 'claude') {
  const dir = process.env.TEGAMI_AGENT_HOME ?? join(agentsRoot(), name);
  const keyRecord = readJson(dir, 'key.json');
  const agent = Object.assign(Object.create(Agent.prototype), { dir, keyRecord, pubkey: keyRecord?.pubkey ?? null, _secret: null });
  Object.defineProperty(agent, 'contacts', {
    get() {
      const raw = readJson(dir, 'contacts.json');
      if (!isSealed(raw)) return Array.isArray(raw) ? raw : [];
      try {
        return unseal(recordsKey(agent.secret), 'contacts.json', raw);
      } catch {
        // The store does not open now: take the paired owner as it is written.
        const pubkey = readJson(dir, 'owner.json')?.pubkey;
        return pubkey ? [{ pubkey }] : [];
      }
    },
  });
  return agent;
}

export function formatFindings(findings) {
  if (!findings.length) return 'Nothing to report: the settings are as they are by default.';
  const lines = findings.map((f) => `${f.level.toUpperCase()}: ${f.what}\n  Why: ${f.why}\n  Fix: ${f.fix}`);
  lines.push('A watcher that is running uses changed settings after it starts again.');
  return lines.join('\n\n');
}

/** Prints the audit of one AI friend and returns the exit code: 1 with any warning. */
export function runAudit(name = 'claude') {
  const agent = readAgent(name);
  if (!agent.ready) {
    console.error('No AI friend yet. Run: tegami-agent init --name Claude');
    return 1;
  }
  const findings = auditFindings(auditFacts(agent), name === 'claude' ? '' : ` --agent ${name}`);
  console.log(formatFindings(findings));
  return findings.some((f) => f.level === 'warning') ? 1 : 0;
}
