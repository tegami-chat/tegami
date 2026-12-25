// "Allowed, taken back, allowed again" stays allowed when the relay hands all of it over again,
// and a real taking back still takes. Run: node test/peer-regrant.test.mjs (no relay, no AI).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const ROOT = mkdtempSync(join(tmpdir(), 'tegami-regrant-'));
Object.assign(process.env, { TEGAMI_AGENTS_ROOT: ROOT, TEGAMI_SECRET_STORE: 'plain', TEGAMI_RELAYS: 'ws://127.0.0.1:7652' });
const { Agent, PEER_RESULT_KIND } = await import('../lib.mjs');

let failures = 0;
const check = (name, bad) => {
  const ok = !bad.length;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` (${bad.join(', ')})`}`);
  if (!ok) failures++;
};
const real = Date.now;
const now = () => Math.floor(Date.now() / 1000);
/** Runs `fn` as if it were `t` (seconds): what arrives then was received then. */
const when = (t, fn) => {
  Date.now = () => t * 1000;
  try {
    return fn();
  } finally {
    Date.now = real;
  }
};
const ownerSk = generateSecretKey();
const ownerPk = getPublicKey(ownerSk);
const other = getPublicKey(generateSecretKey());
const third = getPublicKey(generateSecretKey());

let n = 0;
function setup() {
  const home = join(ROOT, `ai${n++}`);
  process.env.TEGAMI_AGENT_HOME = home;
  const ai = new Agent('x');
  ai.init({ name: 'テストAI' });
  ai.addContact({ pubkey: ownerPk, name: 'テストA', trusted: true });
  ai.setOwner(ownerPk);
  /** The same program started again (or a second one). `reading`: the relay has not been read yet. */
  const start = (reading = false) => {
    process.env.TEGAMI_AGENT_HOME = home;
    const a = new Agent('x');
    if (reading) a.caughtUp = () => {};
    return a;
  };
  const word = (data, at) => {
    const rumor = nip59.createRumor({ kind: PEER_RESULT_KIND, content: JSON.stringify(data), tags: [['p', ai.pubkey]], created_at: at }, ownerSk);
    return nip59.createWrap(nip59.createSeal(rumor, ownerSk, ai.pubkey), ai.pubkey);
  };
  const grant = (at, limit = 5, peer = other, until = now() + 7 * 86400) => word({ peer, until, limit }, at);
  const revoke = (at, peer = other) => word({ peer, until: 0, limit: 0 }, at);
  return { ai, start, grant, revoke };
}

const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => orders(list.filter((_, j) => j !== i)).map((r) => [x, ...r])));
/** Every order the words can arrive in; returns the orders after which `want` does not hold. */
function everyOrder(words, begin, want) {
  const bad = [];
  for (const order of orders(Object.keys(words))) {
    const ai = begin();
    for (const k of order) ai.receive(words[k]);
    if (!want(ai)) bad.push(order.join('>'));
  }
  return bad;
}
const granted = (ai) => !!ai.peerGrant(other);
const not = (ai) => !ai.peerGrant(other);

try {
  for (const peer of [other, '*']) {
    const what = peer === '*' ? 'all' : 'one';
    const three = (grant, revoke, t) => ({ g1: grant(t - 300), back: revoke(t - 200, peer), g2: grant(t - 100) });
    /** A state that has heard all three as they were said, then what `more` adds, from the backlog. */
    const restarted = (reading) => {
      const s = setup();
      const t = now();
      const words = three(s.grant, s.revoke, t);
      for (const w of Object.values(words)) s.ai.receive(w);
      return { ...s, t, words, begin: () => s.start(reading) };
    };
    {
      const { words, begin } = restarted(true);
      check(`${what}: started again, all handed over again: still allowed`, everyOrder(words, begin, granted));
    }
    {
      const { words, begin } = restarted(false);
      check(`${what}: the same, handed over after the read: still allowed`, everyOrder(words, begin, granted));
    }
    {
      const bad = [];
      for (const order of orders(['g1', 'back', 'g2'])) {
        const s = setup();
        const words = three(s.grant, s.revoke, now());
        const ai = s.start(true);
        for (const k of order) ai.receive(words[k]);
        if (!granted(ai)) bad.push(order.join('>'));
      }
      check(`${what}: nothing kept yet, any order: allowed`, bad);
    }
    for (const [name, at] of [['later', -50], ['in the same second', -100]]) {
      const bad = [];
      for (const reading of [true, false]) {
        const { words, begin, revoke, t } = restarted(reading);
        const ai = begin();
        ai.receive(revoke(t + at, peer));
        if (!not(ai)) bad.push(reading ? 'reading' : 'read');
        for (const w of Object.values(words)) ai.receive(w);
        if (!not(ai)) bad.push(`${reading ? 'reading' : 'read'}, redelivered`);
      }
      check(`${what}: taken back ${name} than the grant: not allowed`, bad);
      const orderBad = [];
      for (const order of orders(['g1', 'back', 'g2', 'again'])) {
        const s = setup();
        const t = now();
        const words = { ...three(s.grant, s.revoke, t), again: s.revoke(t + at, peer) };
        const ai = s.start(true);
        for (const k of order) ai.receive(words[k]);
        if (!not(ai)) orderBad.push(order.join('>'));
      }
      check(`${what}: the same with nothing kept yet, any order: not allowed`, orderBad);
    }
    {
      // state.json of the earlier version: the grant has no time.
      const s = setup();
      s.ai.state.peerAis[other] = { until: now() + 3600, limit: 5 };
      s.ai.saveState();
      const ai = s.start(true);
      ai.receive(s.revoke(now() - 86400, peer));
      check(`${what}: a grant without a time (earlier version) is taken back`, not(ai) ? [] : ['still allowed']);
    }
    {
      // Two programs on one state.json: the second was started before and has not looked since.
      const s = setup();
      const t = now();
      const words = three(s.grant, s.revoke, t);
      s.ai.receive(words.g1);
      const second = s.start();
      s.ai.receive(words.back);
      s.ai.receive(words.g2);
      second.receive(words.back);
      const bad = [];
      if (!granted(second)) bad.push('second program');
      if (!granted(s.ai)) bad.push('first program');
      check(`${what}: the other program hears the old revocation late: still allowed`, bad);
      const last = s.revoke(t - 10, peer);
      s.ai.receive(last);
      second.receive(last);
      check(`${what}: a new revocation heard by one, then the other: not allowed for both`, not(s.ai) && not(second) && not(s.start()) ? [] : ['allowed']);
    }
  }

  {
    // The ask for another AI is kept in the same place: it must not write over the other program's grant.
    const s = setup();
    const second = s.start();
    Object.assign(second, { connect: async () => {}, publish: async () => {} });
    await second.askPeer({ pubkey: other, name: 'よそ' }, 1);
    const g = s.grant(now() - 5);
    s.ai.receive(g);
    second.receive(g);
    second.saveState();
    check('asked by one program, granted to the other: both keep it', granted(second) && granted(s.start()) ? [] : ['lost']);
  }
  {
    // Two programs started on a state.json that names no other AI yet.
    const s = setup();
    const first = s.start();
    const second = s.start();
    first.receive(s.grant(now() - 5));
    second.refreshState(true);
    const bad = granted(second) ? [] : ['not seen by the second'];
    second.state.lastRead = 1;
    second.saveState();
    if (!granted(s.start())) bad.push('written over');
    check('two programs on a new state.json: the first permission is kept', bad);
  }
  {
    const s = setup();
    const t = now();
    const older = s.grant(t - 100, 50);
    s.ai.receive(s.grant(t - 10, 3));
    const reading = s.start(true);
    reading.receive(older);
    check('an older grant from the backlog does not replace the newer limit', reading.peerGrant(other)?.limit === 3 ? [] : [String(reading.peerGrant(other)?.limit)]);
    const s2 = setup();
    s2.ai.receive(s2.grant(t - 10, 3));
    s2.ai.receive(s2.grant(t - 100, 50));
    check('one said after the read is taken as before', s2.ai.peerGrant(other)?.limit === 50 ? [] : ['not taken']);
    const s3 = setup();
    s3.ai.receive(s3.grant(t - 10));
    const r3 = s3.start(true);
    r3.receive(s3.grant(t - 100, 5, other, t - 50));
    check('an older grant that has run out, from the backlog, does not take the newer one', granted(r3) ? [] : ['taken']);
  }
  {
    const s = setup();
    const t = now();
    const ai = s.start(true);
    ai.receive(s.grant(t - 10));
    ai.peerWaiting.set(other, []);
    ai.peerWaiting.set(third, []);
    ai.receive(s.revoke(t - 100, '*'));
    check('an old "all off" after the grant in the same read: what waits for that one stays', ai.peerWaiting.has(other) && !ai.peerWaiting.has(third) ? [] : [[...ai.peerWaiting.keys()].length + ' waiting']);
  }
  for (const peer of [other, '*']) {
    // The revoking device's clock is behind: its date is before the grant's.
    const what = peer === '*' ? 'all' : 'one';
    const t = now();
    {
      const s = setup();
      s.ai.receive(s.grant(t - 10));
      const later = s.start(true);
      later.receive(s.revoke(t - 100, peer));
      check(`${what}: a grant held from before, then an unheard revocation from a slow clock at the next start: not allowed`, not(later) ? [] : ['allowed']);
    }
    {
      const s = setup();
      s.ai.receive(s.grant(t - 10));
      s.ai.caughtUp = () => {}; // the line dropped: read again
      s.ai.receive(s.revoke(t - 100, peer));
      check(`${what}: the same over a reconnect`, not(s.ai) ? [] : ['allowed']);
    }
    {
      // Received by this program, but in an earlier reading.
      const s = setup();
      const ai = s.start(true);
      ai.synced = Promise.resolve();
      ai.receive(s.grant(t - 10));
      ai.synced = Promise.resolve();
      ai.receive(s.revoke(t - 100, peer));
      check(`${what}: the same, the grant taken in an earlier read`, not(ai) ? [] : ['allowed']);
    }
    {
      const s = setup();
      const second = s.start(true);
      s.ai.receive(s.grant(t - 10));
      second.receive(s.revoke(t - 100, peer));
      check(`${what}: the same, the grant taken by the other program`, not(second) ? [] : ['allowed']);
    }
  }

  // A grant that was stopped by a taking back stays stopped, however the clocks look later.
  for (const peer of [other, '*']) {
    const what = peer === '*' ? 'all' : 'one';
    const t = now();
    const stays = (name, words, begin, times) => {
      const bad = [];
      for (const at of times) {
        const ai = when(at, () => {
          const a = begin();
          for (const w of words) a.receive(w);
          return a;
        });
        if (!not(ai)) bad.push(`allowed at ${at - t} s`);
      }
      check(`${what}: ${name}`, bad);
    };
    {
      // The granting clock is 120 s ahead; both said while this AI was off.
      const s = setup();
      stays('stopped while dated ahead, not taken after that time has passed', [s.revoke(t + 140, peer), s.grant(t + 120)], () => s.start(true), [t + 30, t + 630]);
    }
    {
      // This PC's clock is set back 5 minutes for one start.
      const s = setup();
      stays('stopped, not taken after one start with this clock set back', [s.revoke(t - 80, peer), s.grant(t - 100)], () => s.start(true), [t, t - 300, t + 5]);
    }
    {
      // More grants to the same AI than a short list holds.
      const s = setup();
      const words = [s.revoke(t + 140, peer), s.grant(t + 120)];
      const first = when(t + 30, () => s.start(true));
      for (const w of words) when(t + 30, () => first.receive(w));
      for (let i = 0; i < 25; i++)
        when(t + 31 + i, () => {
          first.receive(s.grant(t + 31 + i));
          first.receive(s.revoke(t + 31 + i, peer));
        });
      stays('stopped, still so after 25 more grants', words, () => s.start(true), [t + 630]);
    }
    {
      // state.json of the version before: the stopped grant is not in the list.
      const s = setup();
      const words = [s.revoke(t + 140, peer), s.grant(t + 120)];
      when(t + 30, () => {
        const a = s.start(true);
        for (const w of words) a.receive(w);
        delete a.state.peerGrantSeen?.[other];
        a.saveState();
      });
      stays('a state.json without it: held once handed over again', words, () => s.start(true), [t + 31, t + 630]);
    }
  }

  // Messages from another AI that waited for the permission, when writing one of them down fails.
  {
    const peerSk = generateSecretKey();
    const peerPk = getPublicKey(peerSk);
    const said = (to, text) => {
      const rumor = nip59.createRumor({ kind: 14, content: text, tags: [['p', to], ['ai', peerPk]], created_at: now() - 5 }, peerSk);
      return nip59.createWrap(nip59.createSeal(rumor, peerSk, to), to);
    };
    /** `words` waiting for a permission of `limit` a day; the write of messages.json number `at` fails. */
    const run = (words, limit, at) => {
      const s = setup();
      const msgs = words.map((w) => said(s.ai.pubkey, w));
      const take = (w) => {
        if (s.ai.receive(w) !== false) s.ai.opened.add(w.id);
      };
      s.ai.askAboutPeer = () => {};
      for (const w of msgs) take(w);
      const write = s.ai.vault.write.bind(s.ai.vault);
      let count = 0;
      s.ai.vault.write = (file, v) => {
        if (file === 'messages.json' && ++count === at) throw new Error('disk full');
        return write(file, v);
      };
      const error = console.error;
      console.error = () => {};
      try {
        take(s.grant(now() - 1, limit, peerPk));
      } catch {
      } finally {
        console.error = error;
      }
      // The relay hands over again what was not taken in.
      const again = () => msgs.filter((w) => !s.ai.opened.has(w.id)).forEach(take);
      const texts = () => s.ai.messages.map((m) => m.text).sort().join();
      return { ...s, again, texts, counted: () => s.ai.state.peerCount[peerPk]?.n ?? 0 };
    };
    {
      const r = run(['a', 'b', 'c'], 5, 1);
      check('waited: one that cannot be written does not lose the ones after it', r.texts() === 'b,c' ? [] : [r.texts() || 'none']);
      r.again();
      r.again();
      check('waited: the failed one is taken when handed over again, none twice', r.texts() === 'a,b,c' ? [] : [r.texts() || 'none']);
      check('waited: each counted once', r.counted() === 3 ? [] : [`counted ${r.counted()}`]);
    }
    {
      const r = run(['a'], 1, 1);
      r.again();
      check('a limit of 1: a failed write does not use up the day', r.texts() === 'a' && r.counted() === 1 ? [] : [`${r.texts() || 'none'}, counted ${r.counted()}`]);
    }
  }

  // The clock of the device that granted is off by `off` seconds (the revoking one is right).
  for (const off of [300, 3600, 86400, -300, -3600, -86400]) {
    const t = now();
    const G = t - 100000; // really granted then
    const say = (name, ok) => check(`granting clock ${off > 0 ? '+' : ''}${off} s: ${name}`, ok ? [] : ['not so']);
    const fresh = () => {
      const s = setup();
      const g = s.grant(G + off);
      return { ...s, g };
    };
    {
      const { ai, g, revoke } = fresh();
      when(G, () => ai.receive(g));
      when(G + 600, () => ai.receive(revoke(G + 600)));
      say('taken back 600 s later, both heard at once: not allowed', not(ai));
    }
    {
      const { ai, g, revoke, start } = fresh();
      when(G, () => ai.receive(g));
      const later = start(true);
      later.receive(revoke(G + 600));
      say('taken back 600 s later while this AI was off: not allowed', not(later));
    }
    {
      // Both said while this AI was off: which comes first is the relay's choice.
      const bad = [];
      for (const order of orders(['g', 'back'])) {
        const { g, revoke, start } = fresh();
        const words = { g, back: revoke(G + 600) };
        const ai = start(true);
        for (const k of order) ai.receive(words[k]);
        if (!not(ai)) bad.push(order.join('>'));
      }
      // A clock further ahead than the 600 s between them: the grant looks like the newer word.
      say(`both said while this AI was off: ${off > 600 ? 'ALLOWED (limit)' : 'not allowed'}`, off > 600 ? bad.length === 2 : bad.length === 0);
    }
    {
      // Allowed again 10000 s after a revocation that this AI never heard before.
      const bad = [];
      for (const order of orders(['g', 'back'])) {
        const { g, revoke, start } = fresh();
        const words = { g, back: revoke(G - 10000) };
        const ai = start(true);
        for (const k of order) ai.receive(words[k]);
        if (!granted(ai)) bad.push(order.join('>'));
      }
      // Further behind than those 10000 s: the grant looks older than the revocation.
      say(`allowed again, nothing kept yet: ${off < -10000 ? 'LOST (limit)' : 'allowed'}`, off < -10000 ? bad.length === 2 : bad.length === 0);
    }
    if (off > -10000) {
      const { ai, g, revoke, start } = fresh();
      const back = revoke(G - 10000);
      when(G - 10000, () => ai.receive(back));
      when(G, () => ai.receive(g));
      const later = start(true);
      later.receive(back);
      later.receive(g);
      say('allowed again, then started again: still allowed', granted(later));
    }
  }
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
