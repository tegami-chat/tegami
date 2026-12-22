// The gateway's side of the entry: starts server.mjs shut in, and trusts nothing it says. Every
// message is checked field by field, and what is kept, counted and recorded is the gateway's own.
// The entry only asks: it cannot make a connection, a number, a count or an approval by itself.

import { spawn } from 'node:child_process';
import inspector from 'node:inspector';
import { join } from 'node:path';
import { CLOSE_REASONS, COMPANY, CONNECT_REASONS, ENTRY_EVENTS, checkTalk, expired, hasKeys, isCount, isDay, isHex, isObject, loadConfig, localDay, validCounts, validState } from './config.mjs';

const DIR = import.meta.dirname;
const ENTRY = join(DIR, 'server.mjs');
// Exactly the programs the entry is made of: no tests, no key file, nothing above this folder.
const FILES = ['server.mjs', 'config.mjs', 'oauth.mjs', 'talks.mjs', 'mcp.mjs', 'page.mjs'];

/** Node's flags for the entry: read these files, write and start nothing. */
export const permissionArgs = Object.freeze([
  '--permission',
  // A Node that also gates the network has to be told the entry may listen.
  ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
  ...FILES.map((f) => `--allow-fs-read=${join(DIR, f)}`),
]);

/** The entry's environment: nothing of the gateway's but what the OS needs. */
export function entryEnv() {
  if (process.platform !== 'win32') return {};
  // Windows' process start copies these from the parent when they are left out, so they are
  // given as empty. SystemRoot is needed for sockets and random numbers.
  const blank = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];
  return { ...Object.fromEntries(blank.map((k) => [k, ''])), SYSTEMROOT: process.env.SystemRoot ?? 'C:\\Windows' };
}

// Node's permissions do not stop the entry from opening its parent's debugger (process._debugProcess),
// and a debugger can do anything the gateway can. Only the gateway's own start can shut that.
function requireNoDebugger() {
  const flags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)];
  if (!flags.includes('--disable-sigusr1')) throw new Error('the gateway must be started with node --disable-sigusr1 (the remote entry could open its debugger)');
  if (inspector.url()) throw new Error('the remote entry does not start while the debugger of the gateway is open');
}

const WAIT_MS = 5000;
// A save that failed is tried again after this long.
const RETRY_MS = 5000;
// An entry that sends this much junk, or waits on this many saves, is not one to keep running.
const MAX_DROPPED = 100;
const MAX_UNSAVED = 100;

/**
 * handlers: save(state) (required; false or a throw means not kept, and it must always end),
 * talkRequest(msg), talkClosed(msg), record(msg), exit(). config.enabled must be true.
 * `entry` is for tests only: a stand-in for server.mjs.
 */
export async function startRemote({ config: input, state = null, handlers, entry = ENTRY }) {
  if (input?.enabled !== true) throw new Error('the remote entry is off (enabled is not true)');
  const config = loadConfig(input);
  if (typeof handlers?.save !== 'function') throw new Error('handlers.save is required');
  requireNoDebugger();

  // ---------- what the gateway knows for itself ----------
  const resource = `${config.publicUrl}/mcp`;
  const kept = validState(state) ? state.grant : null;
  let grant = kept && kept.resource === resource && !expired(kept, config, Date.now()) ? { ...kept } : null;
  // The counts are taken even when the rest of what was kept is not.
  const today = validCounts(state?.counts) ? { ...state.counts } : { day: '', requests: 0, approvals: 0 };
  const counts = () => {
    const day = localDay(Date.now());
    if (today.day !== day) Object.assign(today, { day, requests: 0, approvals: 0 });
    return today;
  };
  const snapshot = () => ({ version: 1, grant: grant && !expired(grant, config, Date.now()) ? { ...grant } : null, counts: { ...counts() } });

  const extra = entry === ENTRY ? [] : [`--allow-fs-read=${entry}`];
  // Nothing the entry prints reaches the gateway's output: only the channel is left.
  const child = spawn(process.execPath, [...permissionArgs, ...extra, entry], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: entryEnv(), windowsHide: true });

  let dropped = 0;
  let seq = 0;
  let alive = true;
  let ignoring = false; // nothing more is taken from this entry
  let revoked = false;
  let revoking = null; // revokeAll's promise
  let ready, failed;
  const listening = new Promise((resolve, reject) => ([ready, failed] = [resolve, reject]));
  const numbers = new Map(); // seq of a typed connect number -> resolve
  const issued = new Map(); // request number the owner got -> until
  const requests = new Map(); // requestId -> { day, passed, count, expired }
  let waiting = null; // { requestId, until, passed, answered }: the one request the owner may answer
  let openUntil = 0; // the owner pressed connect
  let rightUntil = 0; // and typed the right number: one new connection may be kept
  let unrecorded = null; // id of a new connection not yet kept

  const send = (msg) => {
    if (!alive || revoked || !child.connected) return false;
    child.send(msg, () => {});
    return true;
  };
  const tell = async (name, msg) => {
    try {
      await handlers[name]?.(msg);
    } catch {
      // A handler's own failure is not the entry's business.
    }
  };
  const record = (event, requestId = null, day = null, count = null) => tell('record', { type: 'record', at: Math.floor(Date.now() / 1000), company: COMPANY, event, requestId, day, count });
  const cutOff = () => {
    ignoring = true;
    child.kill('SIGKILL');
  };
  /** The app's approval screen is closed for a request that can no longer be answered. */
  const closeWaiting = () => {
    const item = waiting;
    waiting = null;
    if (item?.passed) tell('talkClosed', { type: 'talk_closed', requestId: item.requestId, reason: 'disconnected' });
  };

  // ---------- keeping ----------
  // One save at a time. Whoever waits meanwhile shares the next one, which holds the latest state.
  let queued = [];
  let draining = false;
  let writing = Promise.resolve(); // the last save begun, for the entry or for the gateway
  let unkept = false; // what is kept is older than what is known here
  let retry;
  let cutting = null; // the saves of a cut
  const saves = new Set(); // every save running
  const write = (saved) => {
    const done = (async () => (await handlers.save(saved)) !== false)().catch(() => false);
    saves.add(done);
    done.then(() => saves.delete(done));
    return done;
  };
  const idle = async () => {
    while (draining || saves.size) await Promise.all(saves);
  };
  const persist = () =>
    new Promise((resolve) => {
      if (revoked) return resolve(false);
      clearTimeout(retry);
      queued.push(resolve);
      if (!draining) drain();
    });
  async function drain() {
    draining = true;
    while (queued.length && !revoked) {
      const batch = queued.splice(0);
      const saved = snapshot();
      writing = write(saved);
      const ok = await writing;
      unkept = !ok;
      if (ok && !revoked && unrecorded && saved.grant?.id === unrecorded) {
        unrecorded = null;
        record('connected');
      }
      for (const done of batch) done(ok && !revoked);
    }
    draining = false;
    // A connection that ended must not stay kept because one save failed.
    if (unkept && alive && !revoked) retry = setTimeout(persist, RETRY_MS).unref();
  }
  let unsaved = 0; // saves the entry asked for and has had no answer to

  // ---------- the entry's messages ----------
  // Each returns false for a message that is to be dropped.
  const receive = {
    ready: (m) => {
      if (!hasKeys(m, ['type', 'port']) || m.port !== config.port) return false;
      ready(m.port);
    },
    // Only the id and the hash are taken. Everything else about a connection is decided here.
    save: (m) => {
      if (!hasKeys(m, ['type', 'seq', 'grant']) || !isCount(m.seq)) return false;
      const g = m.grant;
      if (g === null) {
        grant = null;
        closeWaiting();
      } else {
        if (!hasKeys(g, ['id', 'refreshHash']) || !isHex(g.id, 32) || !isHex(g.refreshHash, 64)) return false;
        const now = Date.now();
        if (g.id === grant?.id) {
          if (expired(grant, config, now)) {
            grant = null;
            closeWaiting();
            persist();
            return false;
          }
          if (g.refreshHash !== grant.refreshHash) grant = { ...grant, refreshHash: g.refreshHash, refreshedAt: now };
        } else {
          // A new connection only right after the owner typed its number, and only one.
          if (now >= rightUntil) return false;
          rightUntil = 0;
          closeWaiting(); // asked for by the connection this one replaces
          grant = { id: g.id, company: COMPANY, resource, refreshHash: g.refreshHash, createdAt: now, refreshedAt: now };
          unrecorded = g.id;
        }
      }
      if (++unsaved > MAX_UNSAVED) return cutOff();
      persist().then((ok) => {
        unsaved--;
        if (ok) send({ type: 'saved', seq: m.seq }); // not kept: the entry hears nothing and gives up
      });
    },
    connect_result: (m) => {
      if (!hasKeys(m, ['type', 'seq', 'ok', 'reason']) || typeof m.ok !== 'boolean' || !CONNECT_REASONS.includes(m.reason) || !numbers.has(m.seq)) return false;
      // Here and now: the save it leads to can be in the same batch of messages.
      if (m.ok && Date.now() < openUntil) {
        openUntil = 0;
        rightUntil = Date.now() + config.connectMs + config.codeMs;
      }
      numbers.get(m.seq)({ ok: m.ok, reason: m.reason });
    },
    talk_request: (m) => {
      if (!hasKeys(m, ['type', 'requestId', 'number', 'day', 'company', 'limits'])) return false;
      if (!isHex(m.requestId, 32) || typeof m.number !== 'string' || !/^\d{6}$/.test(m.number) || !isDay(m.day) || m.company !== COMPANY) return false;
      const names = ['maxMessages', 'maxChars', 'maxTextChars'];
      if (!hasKeys(m.limits, names) || !names.every((k) => m.limits[k] === config[k])) return false;
      const c = counts();
      // No connection the owner made: nobody to read for.
      if (!snapshot().grant || requests.has(m.requestId) || (waiting && Date.now() < waiting.until) || c.requests >= config.requestsPerDay || c.approvals >= config.approvalsPerDay) return false;
      c.requests++;
      // Only a number the owner got, in time, and once. A wrong one costs a request of the day.
      const good = Date.now() < issued.get(m.number);
      issued.delete(m.number);
      if (!good) {
        persist();
        send({ type: 'talk_result', requestId: m.requestId, decision: 'unknown' });
        return;
      }
      const request = { day: m.day, passed: false, count: null, expired: false };
      requests.set(m.requestId, request);
      const item = (waiting = { requestId: m.requestId, until: Date.now() + config.answerMs, passed: false, answered: false });
      // The owner is not asked before the count is kept.
      persist().then((ok) => {
        if (revoked || waiting !== item) return;
        if (!ok) {
          waiting = null;
          send({ type: 'talk_result', requestId: m.requestId, decision: 'failed' });
          return;
        }
        item.passed = request.passed = true;
        tell('talkRequest', m);
        record('requested', m.requestId, m.day);
      });
    },
    talk_closed: (m) => {
      if (!hasKeys(m, ['type', 'requestId', 'reason']) || !CLOSE_REASONS.includes(m.reason) || !requests.has(m.requestId)) return false;
      if (waiting?.requestId === m.requestId) waiting = null;
      if (requests.get(m.requestId).passed) tell('talkClosed', m);
    },
    record: (m) => {
      if (!hasKeys(m, ['type', 'event', 'requestId']) || !ENTRY_EVENTS.includes(m.event)) return false;
      if (m.event === 'read' || m.event === 'expired') {
        // Day and count are what the gateway itself passed on, whatever the entry says.
        const r = requests.get(m.requestId);
        if (m.event === 'read') {
          if (!r || r.count === null) return false;
          record('read', m.requestId, r.day, r.count);
        } else {
          if (!r?.passed || r.expired) return false;
          r.expired = true;
          record('expired', m.requestId, r.day);
        }
        return;
      }
      if (m.requestId !== null) return false;
      record(m.event);
    },
  };

  child.on('message', (m) => {
    if (ignoring || revoked) return;
    const known = isObject(m) && typeof m.type === 'string' && Object.hasOwn(receive, m.type);
    // Nothing the entry has to say is long.
    if (!known || JSON.stringify(m).length > 4096 || receive[m.type](m) === false) {
      if (++dropped > MAX_DROPPED) cutOff();
    }
  });
  child.on('error', () => {});
  const exited = new Promise((resolve) => {
    child.on('exit', async (code) => {
      alive = false;
      failed(new Error(`the remote entry stopped (${code})`));
      for (const done of [...numbers.values()]) done({ ok: false, reason: 'stopped' });
      closeWaiting();
      // Not over until nothing of this entry's can still be written: the next one starts from what is kept.
      clearTimeout(retry);
      await idle();
      if (unkept && !revoked) persist();
      await idle();
      await cutting;
      resolve(code);
      tell('exit');
    });
  });

  send({ type: 'start', config, state: snapshot() });
  const startTimer = setTimeout(() => child.kill(), WAIT_MS * 2);
  let port;
  try {
    port = await listening;
  } finally {
    clearTimeout(startTimer);
  }
  // What was not taken back must not be kept either.
  if (state?.grant && !grant) persist();

  async function stop() {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 2000);
    await exited;
    clearTimeout(timer);
  }

  /** Ends this entry and erases the connection. Nothing it says from here on is listened to. */
  async function revoke() {
    revoked = true;
    const had = grant;
    grant = null;
    openUntil = rightUntil = 0;
    issued.clear();
    closeWaiting();
    child.kill('SIGKILL');
    for (const done of queued.splice(0)) done(false);
    clearTimeout(retry);
    // At once, and again after any save still running, so that a slow one cannot land on top.
    const now = write(snapshot());
    const after = writing.then(() => write(snapshot()));
    cutting = Promise.all([now, after]).then(([, ok]) => ok);
    if (had) record('disconnected');
    const ok = await cutting;
    await exited;
    if (!ok) throw new Error('the cut was not kept');
  }

  return {
    port,
    pid: child.pid,
    exited,
    get dropped() {
      return dropped;
    },
    openConnect() {
      openUntil = Date.now() + config.connectMs;
      rightUntil = 0;
      return send({ type: 'connect_open' });
    },
    closeConnect() {
      openUntil = rightUntil = 0;
      return send({ type: 'connect_close' });
    },
    /** The number the owner typed. A promise for { ok, reason }. */
    answerNumber(number) {
      if (typeof number !== 'string' || !/^\d{8}$/.test(number)) return Promise.resolve({ ok: false, reason: 'format' });
      return new Promise((resolve) => {
        const n = ++seq;
        const done = (value) => {
          clearTimeout(timer);
          numbers.delete(n);
          resolve(value);
        };
        const timer = setTimeout(done, WAIT_MS, { ok: false, reason: 'stopped' });
        numbers.set(n, done);
        if (!send({ type: 'connect_number', seq: n, number })) done({ ok: false, reason: 'stopped' });
      });
    },
    /** A request number the app has just shown the owner. It works once, for numberMs. */
    addNumber(number) {
      if (!alive || revoked || typeof number !== 'string' || !/^\d{6}$/.test(number)) return false;
      const now = Date.now();
      for (const [n, until] of issued) if (now >= until) issued.delete(n);
      issued.set(number, now + config.numberMs);
      return true;
    },
    /**
     * The owner's answer from the app. A promise for true once it is on its way. False when it is
     * not for the request that is waiting, or the text is over a limit: then the request still
     * waits and nothing is counted, so the app can mend it and answer again.
     */
    async answerTalk(requestId, { decision, friend, messages, excluded } = {}) {
      const item = waiting;
      if (revoked || !item || item.requestId !== requestId || !item.passed || item.answered || Date.now() >= item.until || !snapshot().grant) return false;
      const request = requests.get(requestId);
      if (decision !== 'allow') {
        waiting = null;
        record('denied', requestId, request.day);
        return send({ type: 'talk_result', requestId, decision: 'deny' });
      }
      // Only these three of a message cross over, whatever else the caller's objects hold.
      const list = Array.isArray(messages) ? messages.map((m) => ({ mine: m?.mine, text: m?.text, at: m?.at })) : messages;
      const talk = checkTalk({ friend, messages: list, excluded }, config);
      const c = counts();
      if (!talk || c.approvals >= config.approvalsPerDay) return false;
      c.approvals++;
      item.answered = true;
      // No text leaves before the approval is counted and kept.
      const ok = await persist();
      if (revoked || waiting !== item || Date.now() >= item.until || !snapshot().grant) return false;
      waiting = null;
      if (!ok) {
        send({ type: 'talk_result', requestId, decision: 'failed' });
        return false;
      }
      if (!send({ type: 'talk_result', requestId, decision: 'allow', ...talk })) return false;
      request.count = talk.messages.length;
      record('allowed', requestId, request.day, request.count);
      return true;
    },
    /**
     * Cuts every connection: the entry is killed and what was kept is erased. To go on, the
     * gateway calls startRemote again with what was saved. When it rejects, what was kept is still
     * there: call it again until it does not, and start nothing before that.
     */
    revokeAll() {
      return (revoking ??= revoke().catch((e) => {
        revoking = null;
        throw e;
      }));
    },
    stop,
  };
}
