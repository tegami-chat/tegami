// For the tests of a line that drops or answers badly: a small relay whose manners can be changed
// while it runs, and an AI with an owner on it. Set TEGAMI_RELAYS before this is imported.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { WebSocketServer } from 'ws';

const HOME = mkdtempSync(join(tmpdir(), 'tegami-line-'));
Object.assign(process.env, { TEGAMI_AGENT_HOME: HOME, TEGAMI_SECRET_STORE: 'plain' });
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));

export const { Agent, RELAYS, STOP_KIND, lineCheck } = await import('../lib.mjs');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const portOf = (url) => Number(url.split(':')[2]);

/**
 * opt: auth (log-in asked for), authDelay, delay (before the stored messages and EOSE), noEose,
 * closed (every subscription is refused with this reason; publishing still works).
 */
export async function fakeRelay(port, opt = {}) {
  const R = { opt, events: [], filters: [], got: [], opened: 0, reqs: 0, live: new Set() };
  const subs = new Map();
  let wss;
  R.start = () =>
    new Promise((done) => {
      wss = new WebSocketServer({ port, host: '127.0.0.1' }, done);
      wss.on('connection', (ws) => {
        R.opened++;
        R.live.add(ws);
        subs.set(ws, new Map());
        let loggedIn = !R.opt.auth;
        ws.on('error', () => {});
        ws.on('ping', () => R.onping?.());
        ws.on('close', () => {
          R.live.delete(ws);
          subs.delete(ws);
        });
        const tell = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
        if (R.opt.auth) tell(['AUTH', 'challenge']);
        ws.on('message', (data) => {
          const [type, a, filter] = JSON.parse(data);
          if (type === 'AUTH') setTimeout(() => tell(['OK', a.id, (loggedIn = true), '']), R.opt.authDelay ?? 0);
          if (type === 'CLOSE') subs.get(ws)?.delete(a);
          if (type === 'REQ') {
            R.reqs++;
            R.filters.push(filter);
            if (!loggedIn) return tell(['CLOSED', a, 'auth-required: log in']);
            if (R.opt.closed) return tell(['CLOSED', a, R.opt.closed]);
            subs.get(ws).set(a, filter);
            setTimeout(() => {
              for (const e of R.events) if (!(filter.since > e.created_at)) tell(['EVENT', a, e]);
              if (!R.opt.noEose) tell(['EOSE', a]);
            }, R.opt.delay ?? 0);
          }
          if (type === 'EVENT') {
            R.got.push(a);
            tell(['OK', a.id, true, '']);
          }
        });
      });
    });
  R.cut = () => {
    for (const ws of R.live) ws.terminate();
  };
  R.stop = () =>
    new Promise((done) => {
      R.cut();
      wss.close(done);
    });
  await R.start();
  return R;
}

const ownerKey = generateSecretKey();
export const owner = getPublicKey(ownerKey);

export function newAgent(name) {
  const agent = new Agent(name);
  agent.init({ name: 'x' });
  agent.addContact({ pubkey: owner, name: 'テストA', trusted: true });
  agent.setOwner(owner);
  return agent;
}

/** A gift wrap from the owner to the agent. */
export function fromOwner(agent, content, kind = 14) {
  const rumor = nip59.createRumor({ kind, content, tags: [['p', agent.pubkey]], created_at: Math.floor(Date.now() / 1000) }, ownerKey);
  return nip59.createWrap(nip59.createSeal(rumor, ownerKey, agent.pubkey), agent.pubkey);
}
export const stopFromOwner = (agent) => fromOwner(agent, JSON.stringify({ v: 1, stop: true, at: Math.floor(Date.now() / 1000) }), STOP_KIND);

let failed = 0;
export const check = (name, ok, more = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${more && !ok ? ` (${more})` : ''}`);
  if (!ok) failed++;
};
export const outcome = (p) => p.then(() => 'sent', (e) => e.code ?? String(e.errors?.[0]?.message ?? e.message).slice(0, 70));
export function finish() {
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
}
