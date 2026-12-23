// `tegami-agent audit`: what it reports, what it never prints, its exit code, and that it
// changes nothing. Everything is in a temporary folder; no relay and no AI.
//   node test/audit.test.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as nip19 from 'nostr-tools/nip19';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const ROOT = resolve(import.meta.dirname, '..');
const HOME = mkdtempSync(join(tmpdir(), 'tegami-audit-'));
process.env.TEGAMI_AGENT_HOME = HOME;
process.env.TEGAMI_SECRET_STORE = 'plain';

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const json = (file) => JSON.parse(readFileSync(join(HOME, file), 'utf8'));
const put = (file, value) => writeFileSync(join(HOME, file), JSON.stringify(value));
const drop = (file) => rmSync(join(HOME, file), { force: true });
/** Every file with its bytes and time, to see that nothing was written. */
const folder = () => readdirSync(HOME).sort().map((f) => `${f} ${statSync(join(HOME, f)).mtimeMs} ${readFileSync(join(HOME, f), 'base64')}`).join('\n');
let printed = '';
const audit = (env = {}, args = []) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'agent.mjs'), 'audit', ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });
  const out = r.stdout + r.stderr;
  printed += out;
  return { code: r.status, out };
};

try {
  const { Agent, DEFAULT_SETTINGS } = await import('../lib.mjs');
  const { auditFacts, auditFindings, readAgent } = await import('../audit.mjs');

  // ---------- before init ----------
  const none = join(HOME, 'not-there');
  const before = audit({ TEGAMI_AGENT_HOME: none });
  check('before init: one line that says so, exit 1', before.code === 1 && before.out.trim().split('\n').length === 1 && before.out.includes('tegami-agent init'));
  check('before init: no folder is made', !existsSync(none));

  // ---------- the defaults ----------
  const agent = new Agent('x');
  agent.init({ name: 'Claude' });
  const ownerKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  agent.addContact({ pubkey: owner, name: 'OwnerNameSecret', trusted: true });
  agent.setOwner(owner);
  const now = Math.floor(Date.now() / 1000);
  const card = (until) => ({ card: finalizeEvent({ kind: 25070, created_at: now, tags: [['p', agent.pubkey], ['expiration', String(until)]], content: '' }, ownerKey) });
  put('owner-card.json', card(now + 3600));
  const secretHex = json('key.json').secretHex;
  const sealedKey = { pubkey: agent.pubkey, store: 'dpapi', data: 'AAAA' };
  const plainKey = json('key.json');

  let r = audit();
  check('defaults with a plain key: only the key warning, exit 1', r.code === 1 && (r.out.match(/^(WARNING|NOTE):/gm) ?? []).length === 1 && r.out.includes('secret key is kept unencrypted'));
  put('key.json', sealedKey);
  r = audit();
  check('defaults with a sealed key: one line, exit 0', r.code === 0 && r.out.trim().split('\n').length === 1 && r.out.startsWith('Nothing to report'));
  check('auditFacts: the defaults', JSON.stringify(auditFacts(readAgent('x'))) === JSON.stringify({ settings: DEFAULT_SETTINGS, allowed: 0, plainKey: false, plainApiKeys: false, customCommand: false, hasOwner: true, ownerCard: true }));
  put('key.json', plainKey);
  check('auditFacts: a plain key is seen', auditFacts(readAgent('x')).plainKey === true && auditFacts(agent).plainKey === true);
  put('key.json', sealedKey);

  // ---------- each setting on its own ----------
  const facts = { settings: { ...DEFAULT_SETTINGS }, allowed: 0, plainKey: false, plainApiKeys: false, customCommand: false, hasOwner: true, ownerCard: true };
  check('auditFindings: nothing for the defaults', auditFindings(facts).length === 0);
  const only = (patch, level, text) => {
    const list = auditFindings({ ...facts, ...patch, settings: { ...DEFAULT_SETTINGS, ...patch.settings } });
    return list.length === 1 && list[0].level === level && `${list[0].what} ${list[0].fix}`.includes(text) && !!list[0].why;
  };
  check('tools on', only({ settings: { tools: true } }, 'warning', 'tegami-agent setting tools off'));
  check('modelCheck off', only({ settings: { modelCheck: false } }, 'warning', 'tegami-agent setting modelCheck on'));
  for (const k of ['mcpContacts', 'mcpPeerAis', 'mcpGroups']) check(`${k} on`, only({ settings: { [k]: true } }, 'warning', `setting ${k} off`));
  check('dailyReplies over the default', only({ settings: { dailyReplies: DEFAULT_SETTINGS.dailyReplies + 1 } }, 'warning', `setting dailyReplies ${DEFAULT_SETTINGS.dailyReplies}`));
  check('keepDays over the default is a note', only({ settings: { keepDays: DEFAULT_SETTINGS.keepDays + 1 } }, 'note', `setting keepDays ${DEFAULT_SETTINGS.keepDays}`));
  check('lower limits are not reported', auditFindings({ ...facts, settings: { ...DEFAULT_SETTINGS, dailyReplies: 1, keepDays: 1 } }).length === 0);
  check('10 people: a note with the count', only({ allowed: 10 }, 'note', ': 10.'));
  check('11 people: a warning', only({ allowed: 11 }, 'warning', ': 11.'));
  check('a plain key', only({ plainKey: true }, 'warning', 'unencrypted'));
  check('plain API keys', only({ plainApiKeys: true }, 'warning', 'API keys are kept unencrypted'));
  check('a custom command', only({ customCommand: true }, 'note', 'tegami-agent backend claude-code'));
  check('no owner', only({ hasOwner: false, ownerCard: false }, 'note', 'tegami-agent pair'));
  check('no good owner card', only({ ownerCard: false }, 'note', 'run out'));
  check('another AI friend: the fix names it', auditFindings({ ...facts, settings: { ...DEFAULT_SETTINGS, tools: true } }, ' --agent second')[0].fix.endsWith('tools off --agent second'));

  // ---------- from the files, through the command ----------
  const others = Array.from({ length: 11 }, () => getPublicKey(generateSecretKey()));
  put('allowed.json', { people: [owner, ...others], at: now, until: now + 3600 });
  check('the owner is not counted', auditFacts(readAgent('x')).allowed === 11);
  agent.addContact({ pubkey: others[0], name: 'FriendNameSecret', trusted: false });
  put('settings.json', { tools: true, modelCheck: false, mcpContacts: true, dailyReplies: 500, keepDays: 400 });
  const apiKey = 'sk-test-FAKEAPIKEY1234567890';
  put('keys.json', { openai: apiKey });
  const line = `my-own-ai --token ${apiKey} --header OwnCommandSecret`;
  put('backend.json', { type: 'command', run: line, runWithTools: `${line} --tools` });
  put('key.json', plainKey);
  // What `new Agent` would rewrite or take off the disk must stay.
  put('messages.json', [{ at: 1, text: 'OldMessageSecret' }]);
  put('state.json', { claudeSession: 'old' });
  const files = folder();
  r = audit();
  check('each risky setting is listed', ['"tools" is on', '"modelCheck" is off', '"mcpContacts" is on', '"dailyReplies" is 500', '"keepDays" is 400', 'may reply to: 11', 'secret key is kept unencrypted', 'API keys are kept unencrypted', 'command line you wrote'].every((t) => r.out.includes(t)));
  check('warnings give exit code 1', r.code === 1);
  check('run flags do not change what is reported', audit({}, ['--allow-tools']).out === r.out);
  check('the audit changes no file', folder() === files);

  // ---------- notes only ----------
  drop('settings.json');
  drop('keys.json');
  drop('allowed.json');
  put('key.json', sealedKey);
  put('owner-card.json', card(now - 1));
  r = audit();
  check('notes only: exit 0', r.code === 0 && r.out.includes('NOTE:') && !r.out.includes('WARNING:') && r.out.includes('has run out'));
  drop('owner.json');
  drop('owner-card.json');
  r = audit();
  check('no owner is reported', r.code === 0 && r.out.includes('has no owner'));

  // ---------- never printed ----------
  const secrets = [secretHex, apiKey, 'OwnerNameSecret', 'FriendNameSecret', 'OwnCommandSecret', 'my-own-ai', 'OldMessageSecret', owner, others[0], 'npub1', nip19.npubEncode(owner)];
  check('no key, token, name, npub or command line in any output', !!secretHex && secrets.every((s) => !printed.includes(s)));
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
