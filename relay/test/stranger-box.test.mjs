// Envelopes from people the recipient has not written to: past the box's size they are counted per invite
// branch, and envelopes from keys registered without an invite are not counted in the box at all.
// Usage (fresh relay: wrangler dev with DEV_LOCAL=1): RELAY=ws://127.0.0.1:8787 node test/stranger-box.test.mjs
import * as nip42 from 'nostr-tools/nip42';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { register, trust } from './join.mjs';

const RELAY = process.env.RELAY ?? 'ws://localhost:8787';
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];

async function client(sk, opts = {}) {
  const ip = () => Math.floor(Math.random() * 250);
  const ws = new WebSocket(RELAY, {
    headers: { 'X-Test-Ip': `10.${ip()}.${ip()}.${ip()}`, 'X-Test-Opts': JSON.stringify({ strangerBox: 2, strangerBranch: 2, ...opts }) },
  });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  sockets.push(ws);
  const next = async (pred) => {
    for (let i = 0; i < 200; i++) {
      const hit = inbox.find(pred);
      if (hit) return hit;
      await wait(25);
    }
    throw new Error('timeout');
  };
  const send = async (ev) => (ws.send(JSON.stringify(['EVENT', ev])), next((m) => m[0] === 'OK' && m[1] === ev.id));
  const [, challenge] = await next((m) => m[0] === 'AUTH');
  const auth = finalizeEvent(nip42.makeAuthEvent(RELAY, challenge), sk);
  ws.send(JSON.stringify(['AUTH', auth]));
  await next((m) => m[0] === 'OK' && m[1] === auth.id);
  const wrap = (to) => nip59.createWrap(nip59.createSeal(nip59.createRumor({ kind: 14, content: 'hello', tags: [['p', to]] }, sk), sk, to), to);
  return { sk, pub: getPublicKey(sk), to: async (p) => send(wrap(p)) };
}

/** How many of `n` envelopes from `c` to `p` are accepted. */
async function accepted(c, p, n = 1) {
  let ok = 0;
  for (let i = 0; i < n; i++) if ((await c.to(p))[2]) ok++;
  return ok;
}

async function root() {
  const sk = generateSecretKey();
  await trust(sk);
  return { sk, code: (await register(sk)).json?.code };
}
async function invited(by) {
  const sk = generateSecretKey();
  const r = await register(sk, { invite: by.code });
  if (r.json?.via !== 'invite') throw new Error(`invite failed: ${JSON.stringify(r.json)}`);
  return { sk, code: (await register(sk)).json?.code };
}

// u invited the recipient, x and y; x invited x1 and x2.
const u = await root();
const r = await invited(u);
const x = await invited(u);
const y = await invited(u);
const x1 = await invited(x);
const x2 = await invited(x);
const f = await root();
const f1 = await invited(f);
const f2 = await invited(f);
const g = await root();
const h = await root();
const z = await root();
const o = generateSecretKey();
check('a key registers without an invite', (await register(o, { turnstile: 'dev-pass' })).json?.via === 'open');
const rp = getPublicKey(r.sk);

check('a key registered without an invite writes three envelopes', (await accepted(await client(o), rp, 3)) === 3);
check('…which take nothing from the box of people the recipient has not written to', (await accepted(await client(h.sk), rp, 2)) === 2);

const [cf, cf1, cf2] = [await client(f.sk), await client(f1.sk), await client(f2.sk)];
check('past the box, a branch still writes up to its own daily number', (await accepted(cf1, rp)) + (await accepted(cf2, rp)) === 2);
const refused = await cf1.to(rp);
check('…and then is refused, with the same words', refused[2] === false && refused[3] === 'rate-limited: the recipient has too many waiting messages from people they have not written to');
check('…all the keys of the branch together, its top included', (await accepted(cf2, rp)) + (await accepted(cf, rp)) === 0);
check('another branch is not affected', (await accepted(await client(g.sk), rp, 3)) === 2);

check('below the inviter the recipient shares, keys of one branch count together', (await accepted(await client(x.sk), rp)) + (await accepted(await client(x1.sk), rp)) === 2);
check('…so a third key of that branch is refused', (await accepted(await client(x2.sk), rp)) === 0);
check('…while another branch of the same inviter is not', (await accepted(await client(y.sk), rp, 3)) === 2);
check('…nor the shared inviter', (await accepted(await client(u.sk), rp, 3)) === 2);

check('an envelope refused for its bytes is not counted', (await accepted(await client(z.sk, { senderBytes: 10 }), rp, 3)) === 0 && (await accepted(await client(z.sk), rp, 3)) === 2);

const cr = await client(r.sk);
check('the recipient writes to a refused sender', (await accepted(cr, getPublicKey(f1.sk))) === 1);
check('…who can then write again, outside any count', (await accepted(cf1, rp, 3)) === 3);

for (const s of sockets) s.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exitCode = failures ? 1 : 0;
setTimeout(() => process.exit(), 1000).unref();
