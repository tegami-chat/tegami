// A stand-in for the gateway, and a stand-in for claude.ai's browser and token calls: the real
// entry is started through launch.mjs and spoken to over real HTTP on 127.0.0.1. No account, no
// real chat, nothing outside this PC.

import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import inspector from 'node:inspector';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLIENT_ID, REDIRECT_URI } from '../config.mjs';
import { startRemote } from '../launch.mjs';

// Every test file comes through here.
if (![...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)].includes('--disable-sigusr1')) {
  console.error('Run the tests with node --disable-sigusr1 <file>, or all of them with node remote/test/all.mjs');
  process.exit(1);
}

export const PUBLIC_URL = 'https://tegami-test.example.ts.net';
export const RESOURCE = `${PUBLIC_URL}/mcp`;
export const HOST = new URL(PUBLIC_URL).host;
export const ANTHROPIC_IP = '160.79.104.10';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const today = '2026-12-20';

export function checker() {
  let passed = 0;
  let failed = 0;
  const check = (name, ok) => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (ok) passed++;
    else failed++;
  };
  // For all.mjs to add up.
  const done = () => {
    console.log(`TOTAL ${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  };
  return { check, done };
}

/** Waits until fn() is truthy. */
export async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${fn}`);
    await sleep(10);
  }
}

/** One HTTP request to the entry. `headers` override the defaults; a value of null removes one. */
export function http(port, method, path, { headers = {}, body = null, address = '127.0.0.1' } = {}) {
  const all = { host: HOST, 'x-forwarded-for': ANTHROPIC_IP, ...headers };
  for (const k of Object.keys(all)) if (all[k] === null) delete all[k];
  if (body !== null) all['content-length'] ??= String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const req = request({ host: address, port, method, path, headers: all, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export const query = (values) => new URLSearchParams(Object.entries(values).filter(([, v]) => v !== null && v !== undefined)).toString();

export const authorizeQuery = (challenge, extra = {}) =>
  query({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', resource: RESOURCE, scope: 'tegami.read offline_access', state: 'st-1', ...extra });

/** Starts the entry with a gateway that keeps what it is given. */
export async function startFake({ port, config = {}, state = null, save, entry } = {}) {
  const fake = { saved: state, saves: [], requests: [], closed: [], records: [], exited: false, secrets: [] };
  const handlers = {
    async save(s) {
      if (save) await save(s, fake);
      fake.saved = s;
      fake.saves.push(s);
    },
    talkRequest: (m) => fake.requests.push(m),
    talkClosed: (m) => fake.closed.push(m),
    record: (m) => fake.records.push(m),
    exit: () => (fake.exited = true),
  };
  fake.config = { enabled: true, publicUrl: PUBLIC_URL, port, ...config };
  fake.remote = await startRemote({ config: fake.config, state, handlers, entry });
  fake.port = fake.remote.port;
  fake.http = (method, path, opts) => http(fake.port, method, path, opts);
  fake.stop = () => fake.remote.stop();

  /** The connect page: { res, number, wait }. */
  fake.page = async (challenge, extra) => {
    const res = await fake.http('GET', `/authorize?${authorizeQuery(challenge, extra)}`);
    const number = res.text.match(/<p class="n">(\d{4}) (\d{4})<\/p>/)?.slice(1).join('');
    const wait = res.text.match(/const wait = "([^"]+)"/)?.[1];
    if (number) fake.secrets.push(number, wait);
    return { res, number, wait };
  };
  fake.poll = (wait, headers = {}) => fake.http('POST', '/authorize/wait', { headers: { origin: PUBLIC_URL, 'x-tegami-wait': wait, ...headers } });
  /** Everything up to the code: { code, verifier }. */
  fake.code = async () => {
    const { verifier, challenge } = pkce();
    fake.remote.openConnect();
    const { number, wait } = await fake.page(challenge);
    const answer = await fake.remote.answerNumber(number);
    if (!answer.ok) throw new Error(`number refused: ${answer.reason}`);
    const redirect = new URL((await fake.poll(wait)).json.redirect);
    const code = redirect.searchParams.get('code');
    fake.secrets.push(code, verifier);
    return { code, verifier, redirect };
  };
  fake.token = async (form, { headers = {}, body } = {}) => {
    const res = await fake.http('POST', '/token', { headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: body ?? query(form) });
    if (res.json?.access_token) fake.secrets.push(res.json.access_token, res.json.refresh_token);
    return res;
  };
  fake.exchangeForm = ({ code, verifier }, extra = {}) => ({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, resource: RESOURCE, ...extra });
  fake.refreshForm = (refresh_token, extra = {}) => ({ grant_type: 'refresh_token', refresh_token, client_id: CLIENT_ID, resource: RESOURCE, ...extra });
  fake.exchange = (c, extra) => fake.token(fake.exchangeForm(c, extra));
  fake.refresh = (t, extra) => fake.token(fake.refreshForm(t, extra));
  fake.connect = async () => {
    const res = await fake.exchange(await fake.code());
    if (res.status !== 200) throw new Error(`no token: ${res.status} ${res.text}`);
    return res.json;
  };
  /** A legacy JSON-RPC call to /mcp. */
  fake.mcp = (access, method, params, { headers = {}, path = '/mcp', body } = {}) =>
    fake.http('POST', path, {
      headers: { ...(access ? { authorization: `Bearer ${access}` } : {}), 'content-type': 'application/json', ...headers },
      body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    });
  fake.tool = (access, name, args) => fake.mcp(access, 'tools/call', { name, arguments: args });
  // The app shows the owner a number, then the owner gives it to the AI.
  fake.ask = (access, number, day = today) => {
    fake.remote.addNumber(number);
    return fake.tool(access, 'tegami_request_talk', { request_number: number, day });
  };
  fake.read = (access, number) => fake.tool(access, 'tegami_get_talk', { request_number: number });
  return fake;
}

/** The status a tool answered with. */
export const toolStatus = (res) => {
  try {
    return JSON.parse(res.json.result.content.at(res.json.result.content.length === 3 ? 1 : 0).text).status ?? 'ready';
  } catch {
    return undefined;
  }
};

export const allow = (messages, extra = {}) => ({ decision: 'allow', friend: 'テストA', excluded: 0, messages, ...extra });
export const line = (text, mine = false) => ({ mine, text, at: 1_766_200_000 });

// Run as a program: one whole connection and read, so that a test can watch what the gateway's
// and the entry's own output carry. The secrets go back over the test's channel, not the output.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'scenario') {
  const port = Number(process.argv[3]);
  const fake = await startFake({ port });
  const tokens = await fake.connect();
  await fake.ask(tokens.access_token, '481516');
  const req = await until(() => fake.requests[0]);
  const text = `ひみつの本文-${randomBytes(6).toString('hex')}`;
  await fake.remote.answerTalk(req.requestId, allow([line(text)]));
  const read = await fake.read(tokens.access_token, '481516');
  await fake.refresh(tokens.refresh_token);
  await fake.refresh(tokens.refresh_token); // reuse
  await fake.mcp('tga_wrong', 'ping', null, { path: `/mcp?access_token=${tokens.access_token}` });
  await fake.token({}, { body: '%%%&&&=' });
  process.send?.({ secrets: [...fake.secrets, '481516', text, 'テストA'], read: read.text.includes(text), pid: fake.remote.pid });
  if (process.argv[4] === 'hang') await sleep(60_000);
  else {
    await fake.stop();
    process.disconnect?.();
  }
}

// Run as a program: an entry that goes for the gateway's debugger and prints.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'debug') {
  const fake = await startFake({ port: Number(process.argv[3]), entry: join(import.meta.dirname, 'hostile-entry.mjs') });
  await fake.http('POST', '/debug');
  await fake.http('POST', '/print');
  await sleep(700);
  process.send({ url: inspector.url() ?? null });
  await fake.stop();
  process.disconnect();
}
