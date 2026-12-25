// A permission to talk to another person's AI that was taken back stays taken back, also when the
// relay hands the taking back over before the earlier grant (newest first, both still held).
// Run: node test/peer-revoke.test.mjs (no relay, no AI).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-revoke-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_SECRET_STORE: 'plain' });
const { Agent, PEER_RESULT_KIND } = await import('../lib.mjs');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const now = () => Math.floor(Date.now() / 1000);
const ownerSk = generateSecretKey();
const ownerPk = getPublicKey(ownerSk);
const other = getPublicKey(generateSecretKey());

let n = 0;
function setup() {
  process.env.TEGAMI_AGENT_HOME = join(ROOT, `ai${n++}`);
  const ai = new Agent('x');
  ai.init({ name: 'テストAI' });
  ai.addContact({ pubkey: ownerPk, name: 'テストA', trusted: true });
  ai.setOwner(ownerPk);
  const word = (data, at) => {
    const rumor = nip59.createRumor({ kind: PEER_RESULT_KIND, content: JSON.stringify(data), tags: [['p', ai.pubkey]], created_at: at }, ownerSk);
    return nip59.createWrap(nip59.createSeal(rumor, ownerSk, ai.pubkey), ai.pubkey);
  };
  const grant = (at) => word({ peer: other, until: at + 3600, limit: 5 }, at);
  const revoke = (at, peer = other) => word({ peer, until: 0, limit: 0 }, at);
  const home = process.env.TEGAMI_AGENT_HOME;
  /** The same program started again. */
  const again = () => {
    process.env.TEGAMI_AGENT_HOME = home;
    return new Agent('x');
  };
  return { ai, grant, revoke, again };
}

try {
  for (const peer of [other, '*']) {
    const what = peer === '*' ? 'all taken back' : 'taken back';
    const { ai, grant, revoke } = setup();
    const t = now();
    const first = grant(t - 60);
    const back = revoke(t - 30, peer);
    ai.receive(back);
    ai.receive(first);
    check(`${what}, newest first: not allowed`, !ai.peerGrant(other));
    ai.receive(back);
    ai.receive(first);
    check(`${what}, delivered again: still not allowed`, !ai.peerGrant(other));
    ai.receive(grant(t));
    check(`${what}: a grant given after it counts`, !!ai.peerGrant(other));
    // Another one (the same one again takes nothing: peer-regrant.test.mjs).
    ai.receive(revoke(t - 31, peer));
    check(`${what}: a revocation not heard before, said now, is applied whatever its date`, !ai.peerGrant(other));
  }
  for (const peer of [other, '*']) {
    // A revocation from a clock far ahead counts as said when it was first heard.
    const what = peer === '*' ? 'all taken back' : 'taken back';
    const { ai, grant, revoke } = setup();
    const t = now();
    ai.receive(revoke(t + 86400, peer));
    ai.receive(grant(t - 60));
    check(`${what} by a clock far ahead: a grant said before, heard after, does not count`, !ai.peerGrant(other));
    ai.receive(grant(t + 2));
    check(`${what} by a clock far ahead: a grant given after it was heard counts`, !!ai.peerGrant(other));
  }
  {
    // Both from a clock that is ahead: their own dates still tell which was said first.
    const { ai, grant, revoke } = setup();
    const t = now();
    ai.receive(revoke(t + 86400));
    ai.receive(grant(t + 86000));
    check('both from a clock far ahead, newest first: not allowed', !ai.peerGrant(other));
  }
  {
    // An earlier version saved the time ahead as it came.
    const { ai, grant, again } = setup();
    const t = now();
    ai.state.peerTakenBack = { [other]: t + 86400 };
    ai.saveState();
    const later = again();
    later.receive(grant(t - 60));
    check('a saved time ahead: a grant said before this start does not count', !later.peerGrant(other));
    later.receive(grant(t + 2));
    check('a saved time ahead: a grant given after this start counts', !!later.peerGrant(other));
  }
  {
    const { ai, grant, revoke } = setup();
    const t = now();
    ai.receive(revoke(t));
    ai.receive(grant(t));
    check('taken back and granted in the same second: not allowed', !ai.peerGrant(other));
  }
  // A device with a fast clock: its grant is dated after a later revocation from another device.
  for (const ahead of [30, 86400]) {
    const { ai, grant, revoke } = setup();
    const t = now();
    const fast = grant(t + ahead);
    ai.receive(fast);
    ai.receive(revoke(t));
    check(`granted by a clock ${ahead} s ahead, then taken back: not allowed`, !ai.peerGrant(other));
    ai.receive(fast);
    check('and the grant delivered again does not come back', !ai.peerGrant(other));
    ai.receive(grant(t + ahead + 1));
    check('a new grant from that device counts', !!ai.peerGrant(other));
  }
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
