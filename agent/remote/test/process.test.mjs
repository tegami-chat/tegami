// The process itself: off unless turned on, shut in, listening on this PC only, saying nothing,
// ending with the gateway, and not believed by it.

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { localDay } from '../config.mjs';
import { entryEnv, permissionArgs, startRemote } from '../launch.mjs';
import { PUBLIC_URL, allow, checker, line, sleep, startFake, today, until } from './fake-gateway.mjs';

const { check, done } = checker();
const PORT = 7603; // 7603-7608, and 7609 for a debugger
const here = import.meta.dirname;
const rejects = (p) => p.then(() => false, () => true);
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const listening = (address, port) =>
  new Promise((r) => {
    const s = connect({ host: address, port, timeout: 500 });
    s.on('connect', () => (s.destroy(), r(true)));
    s.on('error', () => r(false));
    s.on('timeout', () => (s.destroy(), r(false)));
  });
const run = (args, opts = {}) =>
  new Promise((r) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 5000);
    child.on('close', (code) => (clearTimeout(timer), r({ code, out })));
  });

// ---------- off unless turned on ----------
const handlers = { save: () => {} };
for (const [name, config] of [
  ['no enabled', { publicUrl: PUBLIC_URL, port: PORT }],
  ['enabled false', { enabled: false, publicUrl: PUBLIC_URL, port: PORT }],
  ['enabled "true"', { enabled: 'true', publicUrl: PUBLIC_URL, port: PORT }],
])
  check(`${name}: the gateway side starts nothing`, (await rejects(startRemote({ config, handlers }))) && !(await listening('127.0.0.1', PORT)));
const entry = resolve(here, '../server.mjs');
const direct = await run([entry]);
check('run by hand it ends at once', direct.code === 1 && direct.out === '');
for (const [name, message] of [
  ['enabled false', { type: 'start', config: { enabled: false, publicUrl: PUBLIC_URL, port: PORT }, state: null }],
  ['a bad setting', { type: 'start', config: { enabled: true, publicUrl: 'http://x', port: PORT }, state: null }],
]) {
  const child = spawn(process.execPath, [...permissionArgs, entry], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: entryEnv() });
  child.send(message);
  const code = await new Promise((r) => {
    const timer = setTimeout(() => child.kill(), 4000);
    child.on('exit', (c) => (clearTimeout(timer), r(c)));
  });
  check(`started with ${name} it ends`, code === 1 && !(await listening('127.0.0.1', PORT)));
}

// ---------- shut in ----------
const probe = join(here, `probe-${process.pid}.tmp.mjs`);
writeFileSync(
  probe,
  `import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
const denied = (fn) => { try { const r = fn(); return r?.error?.code === 'ERR_ACCESS_DENIED'; } catch (e) { return e.code === 'ERR_ACCESS_DENIED'; } };
console.log(JSON.stringify({
  pkg: denied(() => readFileSync(${JSON.stringify(resolve(here, '../../package.json'))})),
  secrets: denied(() => readFileSync(${JSON.stringify(resolve(here, '../../secrets.mjs'))})),
  tests: denied(() => readFileSync(${JSON.stringify(join(here, 'fake-gateway.mjs'))})),
  list: denied(() => readdirSync(${JSON.stringify(resolve(here, '../..'))})),
  write: denied(() => writeFileSync(${JSON.stringify(join(here, 'probe-write.tmp'))}, 'x')),
  spawn: denied(() => spawnSync(process.execPath, ['-v'])),
  worker: denied(() => new Worker('1', { eval: true })),
  env: Object.entries(process.env).filter(([, v]) => v).map(([k]) => k.toUpperCase()).sort(),
}));`,
);
process.env.TEGAMI_PROBE_SECRET = 'do-not-pass';
const probed = await run([...permissionArgs, `--allow-fs-read=${probe}`, probe], { env: entryEnv() });
rmSync(probe, { force: true });
let seen = {};
try {
  seen = JSON.parse(probed.out.trim().split('\n').at(-1));
} catch {
  console.log(probed.out);
}
for (const [key, name] of [['pkg', 'read agent/package.json'], ['secrets', 'read agent/secrets.mjs'], ['tests', 'read the tests'], ['list', 'list the agent folder'], ['write', 'write a file'], ['spawn', 'start a program'], ['worker', 'start a worker']])
  check(`under the entry's flags it cannot ${name}`, seen[key] === true);
check("the entry's environment is only what the OS needs", Array.isArray(seen.env) && seen.env.every((k) => k === 'SYSTEMROOT' || k.startsWith('NODE_CHANNEL')));

// ---------- this PC only ----------
{
  const fake = await startFake({ port: PORT });
  check('it listens on 127.0.0.1', await listening('127.0.0.1', PORT));
  const others = ['::1', ...Object.values(networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address)];
  check(`and on none of this PC's ${others.length} other addresses`, !(await Promise.all(others.map((a) => listening(a, PORT)))).some(Boolean));
  check('a second entry on the same port fails to start', await rejects(startFake({ port: PORT })));
  await fake.stop();
  await until(() => !running(fake.remote.pid));
  check('the entry ends when the gateway lets go', !running(fake.remote.pid) && !(await listening('127.0.0.1', PORT)));
}

// ---------- the output, and a gateway that dies ----------
for (const hang of [false, true]) {
  const child = spawn(process.execPath, ['--disable-sigusr1', join(here, 'fake-gateway.mjs'), 'scenario', String(PORT + 1), ...(hang ? ['hang'] : [])], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const closed = new Promise((r) => child.on('close', r));
  const timer = setTimeout(() => child.kill(), 15_000);
  const report = await new Promise((r) => (child.once('message', r), child.once('exit', () => r(null))));
  if (hang) child.kill(); // the gateway, which this test started, is gone without a word
  await closed;
  clearTimeout(timer);
  if (!hang) {
    check('a whole connection and read ran', report?.read === true);
    check("neither the gateway's nor the entry's output holds a token, code, number, text or name", report?.secrets.length > 6 && report.secrets.every((s) => !out.includes(s)) && !/tga_|tgr_/.test(out));
    check('in fact nothing is printed at all', out === '');
  } else {
    await until(() => !running(report.pid)).catch(() => {});
    check('the entry ends when the gateway dies', !!report && !running(report.pid));
  }
}

// ---------- the gateway's own debugger ----------
{
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const launch = pathToFileURL(resolve(here, '../launch.mjs')).href;
  const start = `import { startRemote } from ${JSON.stringify(launch)};
try { const r = await startRemote({ config: { enabled: true, publicUrl: ${JSON.stringify(PUBLIC_URL)}, port: ${PORT} }, handlers: { save() {} } }); console.log('STARTED'); await r.stop(); }
catch (e) { console.log(e.message); }`;
  const tried = (flags, more = {}) => run([...flags, '--input-type=module', '-e', start], { env: { ...env, ...more } });
  const bare = await tried([]);
  check('a gateway started without --disable-sigusr1 gets no entry', bare.out.includes('--disable-sigusr1') && !bare.out.includes('STARTED'));
  const open = await tried(['--disable-sigusr1', '--inspect=127.0.0.1:7609']);
  check('nor one whose debugger is already open', /debugger of the gateway is open/.test(open.out) && !open.out.includes('STARTED'));
  check('the mark may come from NODE_OPTIONS', (await tried([], { NODE_OPTIONS: '--disable-sigusr1' })).out.trim() === 'STARTED');

  // What is being shut: without the mark a child does open its parent's debugger.
  const open2 = `import { spawnSync } from 'node:child_process'; import inspector from 'node:inspector';
spawnSync(process.execPath, ['-e', 'process._debugProcess(process.ppid)']);
setTimeout(() => { console.log('url=' + inspector.url()); process.exit(); }, 700);`;
  check('(without the mark a child can open the debugger)', (await run(['--inspect-port=7609', '--input-type=module', '-e', open2], { env })).out.includes('url=ws://'));

  const child = spawn(process.execPath, ['--disable-sigusr1', '--inspect-port=7609', join(here, 'fake-gateway.mjs'), 'debug', String(PORT + 1)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const closed = new Promise((r) => child.on('close', r));
  const timer = setTimeout(() => child.kill(), 10_000);
  const report = await new Promise((r) => (child.once('message', r), child.once('exit', () => r(null))));
  await closed;
  clearTimeout(timer);
  check('with the mark, an entry cannot open it', report?.url === null);
  check("and what the entry prints does not reach the gateway's output", !/LEAK|Debugger listening/.test(out));
}

// ---------- an entry that lies ----------
const HOSTILE = join(here, 'hostile-entry.mjs');
const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const hash = (c) => c.repeat(64);
const save = (id, h = '1', seq = 1) => ({ type: 'save', seq, grant: id && { id, refreshHash: hash(h) } });
const record = (event, requestId = null, more = {}) => ({ type: 'record', event, requestId, ...more });
const RID = (n) => String(n).repeat(32).slice(0, 32);
const limits = { maxMessages: 200, maxChars: 100_000, maxTextChars: 2000 };
const request = (n, number, more = {}) => ({ type: 'talk_request', requestId: RID(n), number, day: today, company: 'Anthropic', limits, ...more });
const closedBy = (n, reason = 'expired') => ({ type: 'talk_closed', requestId: RID(n), reason });
const now = () => Date.now();

// What the gateway kept of a connection the owner made earlier.
const connected = () => ({ version: 1, grant: { id: A, company: 'Anthropic', resource: `${PUBLIC_URL}/mcp`, refreshHash: hash('1'), createdAt: now() - 1000, refreshedAt: now() - 1000 }, counts: { day: localDay(now()), requests: 0, approvals: 0 } });

async function hostile(port, opts = {}) {
  const h = await startFake({ port, entry: HOSTILE, ...opts });
  const post = async (path, body) => (await h.http('POST', path, { body: JSON.stringify(body) })).json;
  h.got = async () => (await post('/say', [])) ?? [];
  h.flood = (list) => post('/flood', list);
  // Sends, then waits for a mark of its own to come through: everything before it has been taken.
  h.say = async (...messages) => {
    const marks = () => h.records.filter((r) => r.event === 'reuse').length;
    const n = marks();
    await post('/say', [...messages, record('reuse')]);
    await until(() => marks() > n);
    await sleep(30); // for the saves that follow
  };
  h.approve = async (number = '11111111') => {
    h.remote.openConnect();
    return h.remote.answerNumber(number);
  };
  h.results = async () => (await h.got()).filter((m) => m.type === 'talk_result');
  h.kinds = () => h.records.map((r) => r.event).filter((e) => e !== 'reuse');
  return h;
}

// Junk.
{
  const h = await hostile(PORT + 2);
  const grant = { id: A, refreshHash: hash('1') };
  const counts = { day: localDay(now()), requests: 0, approvals: 0 };
  const full = { ...grant, company: 'Anthropic', resource: `${PUBLIC_URL}/mcp`, createdAt: 9e15, refreshedAt: 9e15 };
  const bad = [
    'a string', 42, [1], {}, { type: 'nope' }, { type: '__proto__' }, { type: 'constructor' }, { type: 'ready', port: 1 },
    { type: 'save', seq: 1, grant: { ...grant, refresh_token: 'tgr_raw' } },
    { type: 'save', seq: 2, grant: { ...grant, createdAt: 9e15 } },
    { type: 'save', seq: 3, grant, counts },
    { type: 'save', seq: 4, state: { version: 1, grant: full, counts } },
    { type: 'save', seq: 5, state: { version: 1, grant: null, counts } },
    { type: 'save', seq: 6, grant: { id: A, refreshHash: 'x'.repeat(10_000) } },
    { type: 'save', seq: -1, grant: null },
    { type: 'connect_result', seq: 999, ok: true, reason: 'ok' },
    { type: 'revoked', seq: 1 },
    closedBy(9),
    request(1, '1234567'),
    request(1, '123456', { day: '2026-13-01' }),
    request(1, '123456', { company: 'Someone' }),
    request(1, '123456', { text: 'x' }),
    request(1, '123456', { limits: { ...limits, maxMessages: 9999 } }),
    { ...request(1, '123456'), requestId: 'short' },
    record('read', RID(9)),
    record('expired', RID(9)),
    record('requested', RID(9)),
    record('allowed', RID(9)),
    record('denied', RID(9)),
    record('connected'),
    record('disconnected', 'こんにちは'),
    record('something'),
    record('disconnected', null, { count: 1e9 }),
    record('disconnected', null, { at: 1 }),
  ];
  await h.say(...bad);
  check('every bad message is dropped and counted', h.remote.dropped === bad.length);
  check('and none of them saves, asks, closes or records', h.saves.length === 0 && h.requests.length === 0 && h.closed.length === 0 && h.kinds().length === 0);
  await h.say(record('disconnected'));
  check("a record of the entry's own is written with the gateway's clock and company", h.records.at(-2).event === 'disconnected' && h.records.at(-2).company === 'Anthropic' && Math.abs(h.records.at(-2).at - now() / 1000) < 5);
  // No mark to wait for: the entry dies of these.
  await h.http('POST', '/say', { body: JSON.stringify(Array.from({ length: 101 }, () => ({ type: 'nope' }))) }).catch(() => {});
  await Promise.race([h.remote.exited, sleep(4000)]);
  check('more than 100 dropped messages: the entry is killed', !running(h.remote.pid) && h.exited);
}

// A new connection needs the owner's number, and its dates are the gateway's.
{
  const h = await hostile(PORT + 2);
  await h.say(save(A));
  check('a new connection nobody approved is dropped', h.saves.length === 0 && h.remote.dropped === 1);
  await h.approve('00000000');
  await h.say(save(A));
  await h.remote.answerNumber('11111111');
  h.remote.closeConnect();
  await h.say(save(A));
  await h.approve();
  h.remote.closeConnect();
  await h.say(save(A));
  h.remote.openConnect();
  h.remote.closeConnect();
  await h.remote.answerNumber('11111111');
  await h.say(save(A));
  check('a wrong number, or a connect the owner stopped, gives no right', h.saves.length === 0 && h.remote.dropped === 5);
  const t0 = now();
  await h.approve();
  await h.say(save(A), save(B));
  const made = h.saved.grant;
  check('after the number one new connection is kept, and only one', made.id === A && h.saves.length === 1 && h.remote.dropped === 6);
  check("with the gateway's dates, company and address", made.createdAt >= t0 && made.createdAt <= now() && made.refreshedAt === made.createdAt && made.company === 'Anthropic' && made.resource === `${PUBLIC_URL}/mcp`);
  check('and recorded as connected', h.kinds().join() === 'connected');
  await sleep(20);
  await h.say(save(A, '2'));
  const second = h.saved.grant;
  await sleep(20);
  await h.say(save(A, '2'));
  check('a new hash moves refreshedAt, never createdAt', second.createdAt === made.createdAt && second.refreshedAt > made.refreshedAt && h.saved.grant.refreshedAt === second.refreshedAt);
  const zero = { day: localDay(now()), requests: 0, approvals: 0 };
  await h.say({ type: 'save', seq: 1, state: { version: 1, grant: { ...second, createdAt: 9e15 }, counts: zero } }, { type: 'save', seq: 2, grant: { id: A, refreshHash: hash('3'), createdAt: 9e15 } });
  check('createdAt 9e15 changes nothing', h.saved.grant.createdAt === made.createdAt && h.saved.grant.refreshHash === hash('2'));
  await h.say(save(null));
  await h.say(save(A, '2'));
  check('a connection that was ended does not come back', h.saved.grant === null);
  check("the entry is told what was kept", (await h.got()).filter((m) => m.type === 'saved').length === 4);
  await h.stop();
}

// The right and the connection both end with time.
{
  const h = await hostile(PORT + 2, { config: { connectMs: 200, codeMs: 100, refreshIdleMs: 500 } });
  await h.approve();
  await sleep(400);
  await h.say(save(A));
  check('the right ends after connectMs and codeMs', h.saves.length === 0);
  await h.approve();
  await h.say(save(A));
  await sleep(600);
  await h.say(save(A, '2'));
  await h.say(request(1, '000000'));
  check('an unused connection is not taken back, and is not kept', h.saves.length === 2 && h.saved.grant === null && h.remote.dropped === 3 && h.requests.length === 0);
  await h.stop();
}

// Without a connection the owner made, a good number does not help.
{
  const h = await hostile(PORT + 2);
  h.remote.addNumber('123456');
  await h.say(request(1, '123456'));
  check('no connection: the owner is not asked and nothing is counted', h.requests.length === 0 && h.remote.dropped === 1 && h.saves.length === 0);
  await h.stop();
  const cut = await hostile(PORT + 2, { state: connected() });
  cut.remote.addNumber('123456');
  await cut.say(request(1, '123456'), save(null));
  check('a connection that ended while the owner was asked: no text leaves', cut.requests.length === 1 && (await cut.remote.answerTalk(RID(1), allow([line('a')]))) === false && (await cut.results()).length === 0);
  await cut.stop();
}

// Request numbers, and limits that outlive a restart.
{
  const h = await hostile(PORT + 2, { config: { requestsPerDay: 4, numberMs: 300 }, state: connected() });
  check('only six digits are a number', ![123456, '12345', '1234567', 'abcdef', undefined].some((n) => h.remote.addNumber(n)));
  await h.say(request(1, '123456'));
  check('a number the owner never got: not asked, told unknown, counted', h.requests.length === 0 && (await h.results()).at(-1).decision === 'unknown' && h.saved.counts.requests === 1 && h.kinds().length === 0);
  h.remote.addNumber('123456');
  await h.say(request(2, '123456'));
  await h.say(closedBy(2), request(3, '123456'));
  check('a number works once', h.requests.length === 1 && (await h.results()).at(-1).decision === 'unknown' && h.saved.counts.requests === 3);
  h.remote.addNumber('222222');
  await sleep(400);
  await h.say(request(4, '222222'));
  check('and only for numberMs', h.requests.length === 1 && (await h.results()).at(-1).requestId === RID(4));
  h.remote.addNumber('333333');
  await h.say(request(5, '333333'));
  check("the gateway's own daily count stops the next one", h.requests.length === 1 && h.saved.counts.requests === 4 && h.remote.dropped === 1);
  await h.stop();
  const again = await hostile(PORT + 2, { config: { requestsPerDay: 4 }, state: h.saved });
  again.remote.addNumber('444444');
  await again.say(request(6, '444444'));
  check('a restart does not give the day back', again.requests.length === 0 && again.remote.dropped === 1);
  await again.stop();
  const future = { ...h.saved, grant: { id: A, company: 'Anthropic', resource: `${PUBLIC_URL}/mcp`, refreshHash: hash('1'), createdAt: 9e15, refreshedAt: 9e15 } };
  const dated = await hostile(PORT + 2, { config: { requestsPerDay: 4 }, state: future });
  dated.remote.addNumber('444444');
  await dated.say(request(6, '444444'));
  check('a kept connection dated ahead is not taken, the counts still are', dated.requests.length === 0 && (await dated.got())[0].state.grant === null && (await dated.got())[0].state.counts.requests === 4 && dated.saved.grant === null);
  await dated.stop();
}

// What is asked, answered and recorded.
{
  let fail = false;
  const before = [];
  let h;
  h = await hostile(PORT + 2, {
    state: connected(),
    save: (s) => {
      if (fail) throw new Error('disk full');
      before.push({ ...s.counts, asked: h?.requests.length ?? 0 });
    },
  });
  h.remote.addNumber('100001');
  await h.say(request(1, '100001'));
  check('the request is counted and kept before the owner sees it', before[0].requests === 1 && before[0].asked === 0 && h.requests.length === 1 && h.kinds().join() === 'requested');
  await h.say(record('read', RID(1)), request(2, '100002'));
  check('a read of a request not allowed is not recorded, and one waits at a time', h.kinds().join() === 'requested' && h.requests.length === 1);
  check('an answer over a limit is refused and counts nothing', (await h.remote.answerTalk(RID(1), allow([line('x'.repeat(2001))]))) === false && (await h.remote.answerTalk(RID(1), { decision: 'allow', messages: [line('a')], excluded: 0 })) === false && (await h.results()).length === 0);
  const sent = h.remote.answerTalk(RID(1), allow([{ ...line('ok'), pubkey: 'x' }, line('yes')]));
  const twice = h.remote.answerTalk(RID(1), allow([line('again')]));
  check('the request still waited for a mended one, once', (await sent) === true && (await twice) === false && before.at(-1).approvals === 1);
  const result = (await h.results()).at(-1);
  check('only the checked text crosses over', result.decision === 'allow' && Object.keys(result.messages[0]).sort().join() === 'at,mine,text' && result.messages.length === 2);
  await h.say(record('read', RID(1)), record('read', RID(9)), record('read', RID(1), { count: 0 }));
  const read = h.records.filter((r) => r.event === 'read');
  check("a read is written with the gateway's day and count, an unknown one not at all", read.length === 1 && read[0].requestId === RID(1) && read[0].count === 2 && read[0].day === today && h.records.find((r) => r.event === 'allowed').count === 2);
  h.remote.addNumber('100003');
  await h.say(request(3, '100003'));
  await h.say(closedBy(3), record('expired', RID(3)), record('expired', RID(3)));
  check('expired is recorded once, for a request the owner was given', h.kinds().filter((e) => e === 'expired').length === 1 && h.closed.length === 1);
  h.remote.addNumber('100004');
  await h.say(request(4, '100004'));
  check('a denial is recorded by the gateway', (await h.remote.answerTalk(RID(4), { decision: 'deny' })) === true && h.records.at(-1).event === 'denied' && h.records.at(-1).day === today);

  h.remote.addNumber('100005');
  await h.say(request(5, '100005'));
  fail = true;
  const asked = h.requests.length;
  check('an approval that cannot be kept: no text leaves', (await h.remote.answerTalk(RID(5), allow([line('a')]))) === false && (await h.results()).at(-1).decision === 'failed');
  h.remote.addNumber('100006');
  await h.say(request(6, '100006'));
  check('a count that cannot be kept: the owner is not asked', h.requests.length === asked && (await h.results()).at(-1).requestId === RID(6) && (await h.results()).at(-1).decision === 'failed');
  await h.stop();
}

// Saves wait in one line, and a cut.
{
  let gate = null;
  let calls = 0;
  const h = await hostile(PORT + 2, {
    save: async (s) => {
      calls++;
      if (gate && s.grant) await gate.promise;
    },
  });
  const hold = () => {
    let open;
    gate = { promise: new Promise((r) => (open = r)) };
    return () => {
      gate = null;
      open();
    };
  };
  await h.approve();
  await h.say(save(A));
  let release = hold();
  const from = calls;
  await h.say(...Array.from({ length: 10 }, (_, i) => save(A, String(i), 100 + i)));
  check('nothing is called saved while the save runs', (await h.got()).filter((m) => m.type === 'saved').length === 1);
  release();
  await sleep(100);
  const seqs = (await h.got()).filter((m) => m.type === 'saved').map((m) => m.seq).slice(1);
  check('ten saves become one running and one more', calls - from === 2 && h.saved.grant.refreshHash === hash('9'));
  check('and every one of them is answered', seqs.join() === '100,101,102,103,104,105,106,107,108,109');

  h.remote.addNumber('100001');
  await h.say(request(1, '100001'));
  release = hold();
  await h.say(save(A, '5'));
  await h.flood([save(A, '6'), save(A, '7'), { type: 'save', seq: 3, grant: null }, record('disconnected'), request(2, '100002')]);
  await sleep(50);
  const counts = h.saved.counts;
  const cut = h.remote.revokeAll();
  const marks = h.records.length;
  await until(() => h.saved.grant === null);
  check('a cut erases at once, without waiting for the running save', h.saved.counts.requests === counts.requests);
  check('and closes the screen in the app', h.closed.at(-1)?.requestId === RID(1) && h.closed.at(-1).reason === 'disconnected');
  check('a second call is the same cut', h.remote.revokeAll() === cut);
  release();
  await cut;
  await sleep(150);
  check('the slow save does not land on top: the last thing kept is the cut', h.saved.grant === null && h.saved.counts.requests === counts.requests && h.saves.at(-1).grant === null && h.saves.at(-2).grant !== null);
  check('the entry is dead and nothing it said afterwards counts', !running(h.remote.pid) && h.records.length === marks && h.requests.length === 1);
  check('disconnected is written by the gateway, at the end of it', h.records.at(-1).event === 'disconnected');
  check('the old handle does nothing more', (await h.remote.answerTalk(RID(1), allow([line('a')]))) === false && h.remote.openConnect() === false && h.remote.addNumber('999999') === false && (await h.remote.answerNumber('11111111')).ok === false);
}
{
  let gate;
  const h = await hostile(PORT + 2, { save: () => gate });
  let open;
  gate = new Promise((r) => (open = r));
  await h.flood([save(null)]);
  await until(() => !running(h.remote.pid), 8000);
  await sleep(100);
  check('more than 100 saves waiting: the entry is killed, but not over while a save runs', !h.exited);
  open();
  await h.remote.exited;
  check('and over once it ends', h.exited);
}

// What is kept when saves are slow or fail.
{
  let gate = null;
  let fail = false;
  const open = async () => {
    const h = await hostile(PORT + 2, {
      state: connected(),
      save: async () => {
        await gate;
        if (fail) throw new Error('disk full');
      },
    });
    return h;
  };
  let h = await open();
  let release;
  gate = new Promise((r) => (release = r));
  await h.say(save(A, '2'));
  let over = false;
  const stopping = h.stop().then(() => (over = true));
  await until(() => !running(h.remote.pid));
  await sleep(100);
  check('stop waits for the save still running', !over && !h.exited);
  gate = null;
  release();
  await stopping;
  check('so nothing can be written after it', h.saved.grant.refreshHash === hash('2'));

  h = await open();
  fail = true;
  const failed = await h.remote.revokeAll().then(() => false, () => true);
  const still = h.saved.grant !== null;
  fail = false;
  await h.remote.revokeAll();
  check('a cut that could not be kept says so, and can be made again', failed && still && h.saved.grant === null && h.records.filter((r) => r.event === 'disconnected').length === 1);

  h = await open();
  fail = true;
  await h.say(save(null));
  fail = false;
  const kept = h.saved.grant;
  await until(() => h.saved.grant === null, 8000);
  check('an ended connection that could not be erased is erased later', kept !== null);
  await h.stop();

  h = await open();
  fail = true;
  await h.say(save(null));
  fail = false;
  await h.stop();
  check('or at the latest when the entry stops', h.saved.grant === null);

  h = await open();
  h.remote.addNumber('100001');
  await h.say(request(1, '100001'));
  await h.approve();
  await h.say(save(B));
  check("a new connection closes the old one's request in the app", h.requests.length === 1 && h.closed.length === 1 && (await h.remote.answerTalk(RID(1), allow([line('a')]))) === false);
  await h.stop();
}
done();
