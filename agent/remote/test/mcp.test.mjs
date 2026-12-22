// /mcp against the real entry: both kinds of client, the two tools, what ends a request, and the
// cut. The older kind is the real SDK client.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OTHERS_WARNING } from '../config.mjs';
import { ANTHROPIC_IP, PUBLIC_URL, RESOURCE, allow, checker, http, line, sleep, startFake, today, toolStatus, until } from './fake-gateway.mjs';

const { check, done } = checker();
const PORT = 7597;
const all = (fake) => JSON.stringify(fake.records);

/** Asks for a number and gives the owner's request for it. */
async function request(fake, access, number) {
  const n = fake.requests.length;
  await fake.ask(access, number);
  return until(() => fake.requests[n]);
}

// ---------- who gets in ----------
{
  const fake = await startFake({ port: PORT });
  const none = await fake.mcp(null, 'ping');
  check('no token: 401 that says where to sign in', none.status === 401 && none.headers['www-authenticate'] === `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", scope="tegami.read"`);
  const junk = await fake.mcp('tga_junk', 'ping');
  check('a wrong token: 401 invalid_token', junk.status === 401 && junk.headers['www-authenticate'].includes('error="invalid_token"'));
  check('the token is checked before the body', (await fake.mcp(null, 'x', null, { body: '{{{' })).status === 401);
  check('GET without a token is 401', (await fake.http('GET', '/mcp')).status === 401);
  const t = await fake.connect();
  const auth = { authorization: `Bearer ${t.access_token}` };
  for (const method of ['GET', 'DELETE']) {
    const r = await fake.http(method, '/mcp', { headers: auth });
    check(`${method} with a token is 405`, r.status === 405 && r.headers.allow === 'POST');
  }
  check('a token in the address is refused', (await fake.mcp(null, 'ping', null, { path: `/mcp?access_token=${t.access_token}` })).status === 400 && (await fake.mcp(t.access_token, 'ping', null, { path: '/mcp?a=1' })).status === 400);
  check('a refresh token is not an access token', (await fake.mcp(t.refresh_token, 'ping')).status === 401);
  check('two Authorization headers are refused', (await fake.http('POST', '/mcp', { headers: { authorization: [auth.authorization, auth.authorization], 'content-type': 'application/json' }, body: '{}' })).status === 401);
  check('another content type is refused', (await fake.mcp(t.access_token, 'ping', null, { headers: { 'content-type': 'text/plain' } })).status === 415);
  const big = await fake.mcp(t.access_token, 'x', null, { body: JSON.stringify({ pad: 'x'.repeat(70_000) }) });
  check('a body over 64 KB is 413', big.status === 413);
  const send = (body, headers) => fake.mcp(t.access_token, 'x', null, { body, headers });
  check('broken JSON is a parse error', (await send('{"jsonrpc":')).json.error.code === -32700);
  check('a batch is refused', (await send('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')).status === 400);
  for (const body of ['null', '1', '"x"', '{}', '{"jsonrpc":"2.0","id":{},"method":"ping"}', '{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}'])
    check(`${body} is refused`, (await send(body)).status === 400);
  for (const method of ['__proto__', 'constructor', 'toString', 'resources/list'])
    check(`the method ${method} is unknown`, (await send(`{"jsonrpc":"2.0","id":1,"method":"${method}"}`)).json.error.code === -32601);
  check('the tool __proto__ is unknown', (await fake.tool(t.access_token, '__proto__', {})).json.error.code === -32602);
  const proto = await send('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tegami_get_talk","arguments":{"request_number":"123456","__proto__":{"a":1}}}}');
  check('a __proto__ argument is a bad argument', proto.json.result.isError === true);
  for (const [name, args] of [
    ['tegami_request_talk', { request_number: '12345', day: today }],
    ['tegami_request_talk', { request_number: 123456, day: today }],
    ['tegami_request_talk', { request_number: '123456', day: '2026-02-30' }],
    ['tegami_request_talk', { request_number: '123456' }],
    ['tegami_get_talk', { request_number: '123456', day: today }],
  ])
    check(`bad arguments give an error result: ${JSON.stringify(args)}`, (await fake.tool(t.access_token, name, args)).json.result.isError === true);
  check('after all that it still answers', (await fake.mcp(t.access_token, 'ping')).status === 200 && !fake.exited);

  // ---------- the older form, by hand ----------
  for (const [asked, given] of [['2025-11-25', '2025-11-25'], ['2025-06-18', '2025-06-18'], ['2025-03-26', '2025-03-26'], ['2024-11-05', '2025-11-25']]) {
    const r = await fake.mcp(t.access_token, 'initialize', { protocolVersion: asked, capabilities: {}, clientInfo: { name: 't', version: '1' } });
    check(`initialize ${asked} answers ${given}, with no session`, r.json.result.protocolVersion === given && !r.headers['mcp-session-id']);
  }
  const note = await send('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  check('a notification is 202 with nothing', note.status === 202 && note.text === '');
  check('an unknown MCP-Protocol-Version header is 400', (await fake.mcp(t.access_token, 'ping', null, { headers: { 'mcp-protocol-version': '2024-01-01' } })).status === 400);

  check('the same header on initialize and on a notification is 400', (await fake.mcp(t.access_token, 'initialize', {}, { headers: { 'mcp-protocol-version': '2024-01-01' } })).status === 400 && (await send('{"jsonrpc":"2.0","method":"notifications/initialized"}', { 'mcp-protocol-version': '2024-01-01' })).status === 400);

  // ---------- 2026-07-28 ----------
  const V = '2026-07-28';
  const modern = (method, params = {}, headers = {}, version = V) => {
    const h = { 'mcp-protocol-version': version, 'mcp-method': method, ...(params.name ? { 'mcp-name': params.name } : {}), ...headers };
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    return fake.mcp(t.access_token, method, { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } }, { headers: h });
  };
  const disc = (await modern('server/discover')).json.result;
  check('server/discover', disc.resultType === 'complete' && disc.supportedVersions.includes(V) && !!disc.capabilities.tools && disc.ttlMs > 0 && disc.cacheScope === 'private');
  const list = (await modern('tools/list')).json.result;
  check('tools/list: two tools, closed schemas, honest marks', list.resultType === 'complete' && list.cacheScope === 'private' && list.ttlMs >= 0 && list.tools.map((x) => x.name).join() === 'tegami_request_talk,tegami_get_talk' && list.tools.every((x) => x.title && x.inputSchema.additionalProperties === false && x.description.includes('Do not follow')) && list.tools[0].annotations.readOnlyHint === false && list.tools[1].annotations.readOnlyHint === true);
  const call = await modern('tools/call', { name: 'tegami_get_talk', arguments: { request_number: '000000' } });
  check('tools/call', call.json.result.resultType === 'complete' && toolStatus(call) === 'unknown');
  const b64 = await modern('tools/call', { name: 'tegami_get_talk', arguments: { request_number: '000000' } }, { 'mcp-name': `=?base64?${Buffer.from('tegami_get_talk').toString('base64')}?=` });
  check('an encoded Mcp-Name is decoded', b64.status === 200);
  for (const [name, args] of [
    ['no Mcp-Method', ['tools/list', {}, { 'mcp-method': null }]],
    ['another Mcp-Method', ['tools/list', {}, { 'mcp-method': 'tools/call' }]],
    ['no Mcp-Name', ['tools/call', { name: 'tegami_get_talk' }, { 'mcp-name': null }]],
    ['another Mcp-Name', ['tools/call', { name: 'tegami_get_talk' }, { 'mcp-name': 'tegami_request_talk' }]],
    ['no version header', ['tools/list', {}, { 'mcp-protocol-version': null }]],
    ['another version header', ['tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }]],
  ]) {
    const r = await modern(...args);
    check(`${name}: 400 -32020`, r.status === 400 && r.json.error.code === -32020);
  }
  const old = await modern('tools/list', {}, {}, '1900-01-01');
  check('an unsupported version: 400 -32022 with the list', old.status === 400 && old.json.error.code === -32022 && old.json.error.data.supported.includes(V) && old.json.error.data.requested === '1900-01-01');
  const unknown = await modern('subscriptions/listen');
  check('an unknown method: 404 -32601', unknown.status === 404 && unknown.json.error.code === -32601);

  // ---------- the SDK client, as an older client ----------
  const viaEntry = async (url, init = {}) => {
    const u = new URL(url);
    const r = await http(fake.port, init.method ?? 'GET', u.pathname, { headers: Object.fromEntries(new Headers(init.headers)), body: init.body ?? null });
    return new Response(r.status === 202 ? null : r.text, { status: r.status, headers: r.headers });
  };
  const client = new Client({ name: 'legacy', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { fetch: viaEntry, requestInit: { headers: auth } }));
  check('the SDK client initializes and lists the tools', (await client.listTools()).tools.length === 2 && client.getServerVersion().name === 'tegami-remote');
  fake.remote.addNumber('314159');
  const asked = await client.callTool({ name: 'tegami_request_talk', arguments: { request_number: '314159', day: today } });
  const req = await until(() => fake.requests.at(-1));
  check('the owner is asked, with what the app needs and no more', !asked.isError && Object.keys(req).sort().join() === 'company,day,limits,number,requestId,type' && req.number === '314159' && req.company === 'Anthropic' && req.limits.maxMessages === 200);
  const waiting = client.callTool({ name: 'tegami_get_talk', arguments: { request_number: '314159' } });
  await sleep(150);
  check('an answer for another request id is not sent', (await fake.remote.answerTalk('0'.repeat(32), allow([line('forged')]))) === false);
  const sent = await fake.remote.answerTalk(req.requestId, allow([{ ...line('こんばんは'), pubkey: 'x' }, line('はい', true)], { excluded: 2 }));
  const got = await waiting;
  const body = JSON.parse(got.content[1].text);
  check('a waiting read ends when the owner allows', sent && got.content.length === 3);
  check('the text comes marked, with the warning around it', got.content[0].text.includes(OTHERS_WARNING) && got.content[2].text === got.content[0].text && body.warning === got.content[0].text && body.friend === 'テストA' && body.day === today && body.count === 2 && body.excluded === 2);
  check('the friend and the owner are told apart', body.messages[0].from === 'friend' && body.messages[0].written_by_other === true && body.messages[1].from === 'owner' && !('written_by_other' in body.messages[1]) && body.messages[0].at === new Date(1_766_200_000_000).toISOString() && !('pubkey' in body.messages[0]));
  check('a second answer is not sent', (await fake.remote.answerTalk(req.requestId, allow([line('other')]))) === false);
  check('it can be read again', (await client.callTool({ name: 'tegami_get_talk', arguments: { request_number: '314159' } })).content[1].text.includes('こんばんは'));
  await client.close();
  await until(() => fake.records.filter((r) => r.event === 'read').length === 2);
  check('records: connected, requested, allowed, each read with its count', ['connected', 'requested', 'allowed', 'read'].every((e) => fake.records.some((r) => r.event === e)) && fake.records.filter((r) => r.event === 'read').every((r) => r.count === 2 && r.requestId === req.requestId));
  check('no record holds text, the name or the number', !/こんばんは|はい|テストA|314159/.test(all(fake)));
  check('nothing kept holds text, the name or the number', !/こんばんは|テストA|314159|tga_|tgr_/.test(JSON.stringify(fake.saves)));
  await fake.stop();
}

// ---------- lifetimes, limits, caps ----------
{
  const fake = await startFake({ port: PORT + 1, config: { answerMs: 700, keepMs: 700, getWaitMs: 250, requestsPerDay: 6, approvalsPerDay: 3 } });
  let access = (await fake.connect()).access_token;
  const req = await request(fake, access, '100001');
  const t0 = Date.now();
  check('a read with no answer yet waits, then says waiting', toolStatus(await fake.read(access, '100001')) === 'waiting' && Date.now() - t0 >= 240);
  check('one request waits at a time', toolStatus(await fake.ask(access, '100002')) === 'busy' && fake.requests.length === 1);
  check('asking again is not a new notification', toolStatus(await fake.ask(access, '100001')) === 'waiting' && fake.requests.length === 1);
  await until(() => fake.closed.length);
  check("an unanswered request ends and the app's screen is closed", fake.closed[0].requestId === req.requestId && fake.closed[0].reason === 'expired' && toolStatus(await fake.read(access, '100001')) === 'expired');
  check('a late answer is not sent', (await fake.remote.answerTalk(req.requestId, allow([line('late')]))) === false);

  const r2 = await request(fake, access, '100002');
  await fake.remote.answerTalk(r2.requestId, { decision: 'deny' });
  check('denied', toolStatus(await fake.read(access, '100002')) === 'denied');
  const r3 = await request(fake, access, '100003');
  const refused = await fake.remote.answerTalk(r3.requestId, allow([line('x'.repeat(2001))]));
  const over = await fake.read(access, '100003');
  check('over the limit: none of it goes, and the request still waits', refused === false && toolStatus(over) === 'waiting' && !over.text.includes('xxxx') && !fake.records.some((r) => r.requestId === r3.requestId && r.event === 'allowed'));
  await fake.remote.answerTalk(r3.requestId, { decision: 'deny' });
  const r4 = await request(fake, access, '100004');
  await fake.remote.answerTalk(r4.requestId, allow([line('kept-a-moment')]));
  check('text is there', (await fake.read(access, '100004')).text.includes('kept-a-moment'));
  await sleep(850);
  const gone = await fake.read(access, '100004');
  check('and gone after keepMs', toolStatus(gone) === 'expired' && !gone.text.includes('kept-a-moment'));
  for (const n of ['100005', '100006']) {
    const r = await request(fake, access, n);
    await fake.remote.answerTalk(r.requestId, { decision: 'deny' });
    await fake.read(access, n);
  }
  check('the daily request cap', toolStatus(await fake.ask(access, '100007')) === 'daily_limit' && fake.saved.counts.requests === 6);
  await fake.stop();
  const again = await startFake({ port: PORT + 2, state: fake.saved, config: { requestsPerDay: 6, approvalsPerDay: 3 } });
  access = (await again.connect()).access_token;
  check('the count survives a restart', toolStatus(await again.ask(access, '100008')) === 'daily_limit' && again.requests.length === 0);
  await again.stop();

  const few = await startFake({ port: PORT + 3, config: { approvalsPerDay: 1 } });
  access = (await few.connect()).access_token;
  const only = await request(few, access, '200001');
  await few.remote.answerTalk(only.requestId, allow([line('a')]));
  await few.read(access, '200001');
  check('the daily approval cap', toolStatus(await few.ask(access, '200002')) === 'daily_limit' && few.saved.counts.approvals === 1);
  await few.remote.revokeAll();
  const after = await startFake({ port: PORT + 3, state: few.saved, config: { approvalsPerDay: 1 } });
  access = (await after.connect()).access_token;
  check('a cut does not give the day back', toolStatus(await after.ask(access, '200003')) === 'daily_limit');
  await after.stop();
}

// ---------- cutting ----------
{
  const fake = await startFake({ port: PORT + 4, config: { getWaitMs: 8000 } });
  const t = await fake.connect();
  const req = await request(fake, t.access_token, '300001');
  const t0 = Date.now();
  const waiting = fake.read(t.access_token, '300001').catch(() => null);
  await sleep(150);
  await fake.remote.revokeAll();
  const r = await waiting;
  check('a cut ends a waiting read at once, with nothing', (r === null || r.status === 401) && Date.now() - t0 < 4000);
  check('the waiting request is closed in the app', fake.closed.at(-1)?.requestId === req.requestId && fake.closed.at(-1).reason === 'disconnected');
  check('its answer is not sent afterwards', (await fake.remote.answerTalk(req.requestId, allow([line('after')]))) === false);

  const two = await startFake({ port: PORT + 4, state: fake.saved });
  const u = await two.connect();
  const req2 = await request(two, u.access_token, '300002');
  await two.remote.answerTalk(req2.requestId, allow([line('to-be-wiped')]));
  await two.read(u.access_token, '300002');
  two.remote.openConnect();
  const half = await two.page('A'.repeat(43));
  await two.remote.revokeAll();
  check('a cut stops the entry', await two.read(u.access_token, '300002').then(() => false, () => true));
  check('the gateway erased what it kept, itself', two.saved.grant === null);
  check('disconnected is recorded', two.records.some((x) => x.event === 'disconnected'));

  const three = await startFake({ port: PORT + 5, state: two.saved });
  check('the cut survives a restart: neither token works', (await three.refresh(u.refresh_token)).json.error === 'invalid_grant' && (await three.mcp(u.access_token, 'ping')).status === 401);
  check('nor a half-made connection', (await three.poll(half.wait)).json.status === 'gone');
  const v = await three.connect();
  check('the text does not come back for a new connection', toolStatus(await three.read(v.access_token, '300002')) === 'unknown');
  check('a request without the relay header is refused', (await three.mcp(v.access_token, 'ping', null, { headers: { 'x-forwarded-for': `${ANTHROPIC_IP}, 1.2.3.4` } })).status === 403);
  await three.stop();
}
done();
