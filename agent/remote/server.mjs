// The entry: the only part an outside AI reaches. A child of the gateway, on 127.0.0.1, that can
// read this folder and nothing else (launch.mjs). It writes no file and logs nothing: tokens,
// numbers and text must not end up anywhere.

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { CLIENT_ID, CLIENT_ORIGIN, REDIRECT_URI, SCOPE, ipGroup, ipList, isObject, loadConfig, validState } from './config.mjs';
import { handleMcp } from './mcp.mjs';
import { OAuth } from './oauth.mjs';
import { connectPage, language, noticePage } from './page.mjs';
import { Talks } from './talks.mjs';

// Only ever a child of the gateway: without its channel there is no one to ask.
if (!process.send) process.exit(1);
process.on('disconnect', () => process.exit(0));
// A crash must not print the values it was holding.
process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));

const MAX_BODY = 64 * 1024;
const MAX_TOKEN_BODY = 8 * 1024;
let config, oauth, talks, ranges, resource, host;
let seq = 0;
const saving = new Map(); // seq -> resolve

const send = (msg) => {
  if (process.connected) process.send(msg, undefined, undefined, () => {});
};

/** Asks the gateway to keep the connection; true once it says it did. The rest is the gateway's own. */
function save() {
  const n = ++seq;
  return new Promise((resolve) => {
    const done = (ok) => {
      clearTimeout(timer);
      saving.delete(n);
      resolve(ok);
    };
    const timer = setTimeout(done, config.saveMs, false);
    saving.set(n, done);
    const g = oauth.snapshot();
    send({ type: 'save', seq: n, grant: g && { id: g.id, refreshHash: g.refreshHash } });
  });
}

const record = (event, requestId = null) => send({ type: 'record', event, requestId });

// ---------- answers ----------

function reply(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  const out = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(body !== null && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
    'Content-Length': Buffer.byteLength(out),
    ...(status >= 400 ? { Connection: 'close' } : {}),
    ...headers,
  });
  res.end(out);
}

function page(res, status, html, nonce, headers = {}) {
  reply(res, status, html, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
}

/** The body as text, or null after answering 413. */
function readBody(req, res, max = MAX_BODY) {
  return new Promise((resolve) => {
    const tooBig = () => {
      reply(res, 413, { error: 'invalid_request' });
      req.removeAllListeners('data');
      req.resume();
      resolve(null);
    };
    if (Number(req.headers['content-length']) > max) return tooBig();
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) return tooBig();
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
  });
}

// ---------- checks ----------

const type = (req) => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

/** The last X-Forwarded-For value is the one the relay added; what comes before it is the caller's say. */
function relayedIp(req) {
  const ip = (req.headersDistinct['x-forwarded-for'] ?? []).join(',').split(',').at(-1).trim();
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip;
}

function fromAllowedIp(req) {
  const ip = relayedIp(req);
  const family = isIP(ip);
  return !!family && ranges.check(ip, `ipv${family}`);
}

const originIs = (req, wanted) => {
  const all = req.headersDistinct.origin;
  return !!all && all.length === 1 && all[0] === wanted;
};

// ---------- the endpoints ----------

const resourceMetadata = () => ({ resource, authorization_servers: [config.publicUrl], scopes_supported: [SCOPE], bearer_methods_supported: ['header'] });

const serverMetadata = () => ({
  issuer: config.publicUrl,
  authorization_endpoint: `${config.publicUrl}/authorize`,
  token_endpoint: `${config.publicUrl}/token`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  scopes_supported: [SCOPE],
});

const withQuery = (base, values) => {
  const url = new URL(base);
  for (const [k, v] of Object.entries(values)) if (v !== null) url.searchParams.set(k, v);
  return url.href;
};

function authorize(req, res, query) {
  const lang = language(req.headers['accept-language']);
  const nonce = randomBytes(16).toString('base64');
  const notice = (status, kind) => page(res, status, noticePage(lang, nonce, kind), nonce);
  const q = new URLSearchParams(query);
  const names = [...q.keys()];
  // Until the client and its address are sure, nothing is sent anywhere.
  if (new Set(names).size !== names.length || q.get('client_id') !== CLIENT_ID || q.get('redirect_uri') !== REDIRECT_URI) return notice(400, 'bad');
  const state = q.get('state');
  const longState = state !== null && state.length > 2048;
  const back = (error) => reply(res, 302, '', { Location: withQuery(REDIRECT_URI, { error, state: longState ? null : state, iss: config.publicUrl }) });
  const challenge = q.get('code_challenge');
  const scope = q.get('scope');
  if (longState) return back('invalid_request');
  if (q.get('response_type') !== 'code') return back('unsupported_response_type');
  if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? '')) return back('invalid_request');
  if (q.get('resource') !== resource) return back('invalid_target');
  if (scope !== null && !scope.split(' ').every((s) => s === SCOPE || s === 'offline_access')) return back('invalid_scope');
  const started = oauth.startConnect({ challenge, resource, state }, ipGroup(relayedIp(req)));
  if (started.refused) return notice(200, started.refused);
  page(res, 200, connectPage(lang, nonce, { ...started, host: new URL(REDIRECT_URI).host }), nonce);
}

function authorizeWait(req, res) {
  if (!originIs(req, config.publicUrl)) return reply(res, 403, { error: 'forbidden' });
  const wait = req.headers['x-tegami-wait'];
  if (typeof wait !== 'string') return reply(res, 400, { error: 'invalid_request' });
  const r = oauth.poll(wait);
  if (r.status !== 'approved') return reply(res, 200, { status: r.status });
  reply(res, 200, { status: 'approved', redirect: withQuery(REDIRECT_URI, { code: r.code, state: r.params.state, iss: config.publicUrl }) });
}

async function token(req, res) {
  const text = await readBody(req, res, MAX_TOKEN_BODY);
  if (text === null) return;
  const form = type(req) === 'application/x-www-form-urlencoded';
  const q = new URLSearchParams(form ? text : '');
  const names = [...q.keys()];
  const one = (name) => q.get(name) ?? undefined;
  const grantType = one('grant_type');
  // Client authentication of any kind is refused: the one client has no secret.
  const invalid =
    !form || new Set(names).size !== names.length || req.headers.authorization !== undefined || names.some((n) => /^client_(secret|assertion)/.test(n)) ? 'invalid_request' : undefined;
  const refuse = (error) => reply(res, 400, { error });

  let result;
  if (q.has('code')) result = oauth.exchange({ codes: q.getAll('code'), clientId: one('client_id'), redirectUri: one('redirect_uri'), verifier: one('code_verifier'), resource: one('resource'), invalid: invalid ?? (grantType === 'authorization_code' ? undefined : 'invalid_request') });
  else if (grantType === 'refresh_token') result = oauth.refresh({ token: one('refresh_token'), clientId: one('client_id'), resource: one('resource'), invalid });
  else return refuse(invalid ?? (grantType === 'authorization_code' || grantType === undefined ? 'invalid_request' : 'unsupported_grant_type'));

  if (result.error) {
    if (result.reused) await save();
    return refuse(result.error);
  }
  // Nothing is handed out until the gateway has it, or a restart would not know this token.
  const kept = await save();
  // Cut while we waited (the owner, or a second use of the same code or token).
  if (oauth.grant?.id !== result.grantId) return refuse('invalid_grant');
  if (!kept) {
    oauth.drop('disconnected');
    save();
    return reply(res, 503, { error: 'temporarily_unavailable' });
  }
  reply(res, 200, result.tokens, { Pragma: 'no-cache' });
}

function unauthorized(res, presented) {
  reply(res, 401, { error: presented ? 'invalid_token' : 'unauthorized' }, {
    'WWW-Authenticate': `Bearer ${presented ? 'error="invalid_token", ' : ''}resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`,
  });
}

async function mcp(req, res) {
  const headers = req.headersDistinct.authorization ?? [];
  const bearer = headers.length === 1 ? headers[0].match(/^Bearer ([A-Za-z0-9_]{1,200})$/i)?.[1] : undefined;
  const grantId = bearer ? oauth.checkAccess(bearer) : null;
  if (!grantId) return unauthorized(res, headers.length > 0);
  if (req.method !== 'POST') return reply(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  if (type(req) !== 'application/json') return reply(res, 415, { error: 'invalid_request' });
  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) gone.abort();
  });
  const text = await readBody(req, res);
  if (text === null) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const alive = () => oauth.checkAccess(bearer) === grantId;
  // The body took time to arrive: the right may have ended meanwhile.
  if (!alive()) return unauthorized(res, true);
  const r = await handleMcp(req.headers, message, { talks, grantId, signal: gone.signal, alive });
  if (r.unauthorized) return unauthorized(res, true);
  reply(res, r.status, r.body);
}

async function route(req, res) {
  const hosts = req.headersDistinct.host;
  if (!hosts || hosts.length !== 1 || hosts[0] !== host) return reply(res, 421, { error: 'misdirected_request' });
  const cut = req.url.indexOf('?');
  const path = cut < 0 ? req.url : req.url.slice(0, cut);
  const query = cut < 0 ? null : req.url.slice(cut + 1);
  const only = (method) => req.method === method || (reply(res, 405, { error: 'method_not_allowed' }, { Allow: method }), false);
  // Only these two are called again and again. The others must not sit on a line after the answer.
  if (path !== '/token' && path !== '/mcp') res.shouldKeepAlive = false;
  // Only these two take a body. Anywhere else one is not waited for: a slow one would hold the line.
  if (path !== '/token' && path !== '/mcp' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined)) return reply(res, 400, { error: 'invalid_request' });

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') return only('GET') && reply(res, 200, resourceMetadata());
  if (path === '/.well-known/oauth-authorization-server') return only('GET') && reply(res, 200, serverMetadata());
  if (path === '/authorize') return only('GET') && authorize(req, res, query ?? '');
  if (path === '/authorize/wait') return only('POST') && authorizeWait(req, res);
  if (path === '/token' || path === '/mcp') {
    if (!fromAllowedIp(req)) return reply(res, 403, { error: 'forbidden' });
    if (req.headers.origin !== undefined && !originIs(req, CLIENT_ORIGIN)) return reply(res, 403, { error: 'forbidden' });
    if (path === '/token') return only('POST') && token(req, res);
    // A token in the address would end up in logs on the way.
    if (query !== null) return reply(res, 400, { error: 'invalid_request' });
    return mcp(req, res);
  }
  reply(res, 404, { error: 'not_found' });
}

// ---------- the gateway's messages ----------

function start(msg) {
  try {
    config = loadConfig(msg.config);
  } catch {
    process.exit(1);
  }
  if (config.enabled !== true) process.exit(1);
  ranges = ipList(config.ipRanges);
  host = new URL(config.publicUrl).host;
  resource = `${config.publicUrl}/mcp`;
  // Anything odd in what was kept means starting with no connection.
  const state = validState(msg.state) ? msg.state : null;
  talks = new Talks({ config, counts: state?.counts, send, record });
  oauth = new OAuth({
    config,
    grant: state?.grant,
    onDrop: (grant, event) => {
      talks.drop(grant.id);
      record(event);
    },
  });

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 10_000, connectionsCheckingInterval: 2000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    route(req, res).catch(() => reply(res, 500, { error: 'server_error' }));
  });
  server.maxConnections = 200;
  server.on('error', () => process.exit(1));
  server.listen(config.port, '127.0.0.1', () => send({ type: 'ready', port: server.address().port }));
}

let started = false;
process.on('message', (msg) => {
  if (!isObject(msg)) return;
  if (!started) {
    if (msg.type !== 'start') return;
    started = true;
    return start(msg);
  }
  if (!oauth) return;
  switch (msg.type) {
    case 'saved':
      saving.get(msg.seq)?.(true);
      break;
    case 'connect_open':
      oauth.openWindow();
      break;
    case 'connect_close':
      oauth.closeWindow();
      break;
    case 'connect_number':
      send({ type: 'connect_result', seq: msg.seq, ...oauth.enterNumber(String(msg.number)) });
      break;
    case 'talk_result':
      talks.result(msg);
      break;
  }
});
