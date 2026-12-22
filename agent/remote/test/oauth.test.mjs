// The HTTP side of connecting, against the real entry: metadata, the authorize page, the number,
// the code, and the refresh token, including every way they are meant to fail.

import { connect } from 'node:net';
import { CLIENT_ID, REDIRECT_URI } from '../config.mjs';
import { ANTHROPIC_IP, HOST, PUBLIC_URL, RESOURCE, allow, authorizeQuery, checker, line, pkce, query, sleep, startFake, toolStatus, until } from './fake-gateway.mjs';

const { check, done } = checker();
const PORT = 7590;

// ---------- metadata, headers, addresses ----------
{
  const fake = await startFake({ port: PORT });
  const pr = await fake.http('GET', '/.well-known/oauth-protected-resource');
  const pr2 = await fake.http('GET', '/.well-known/oauth-protected-resource/mcp');
  check('the protected resource metadata names /mcp and this server', pr.json.resource === RESOURCE && pr.json.authorization_servers[0] === PUBLIC_URL && pr2.text === pr.text);
  const as = (await fake.http('GET', '/.well-known/oauth-authorization-server')).json;
  check('the server metadata: S256, no client secret, client documents, no registration', as.issuer === PUBLIC_URL && as.code_challenge_methods_supported.join() === 'S256' && as.token_endpoint_auth_methods_supported.join() === 'none' && as.client_id_metadata_document_supported === true && as.authorization_response_iss_parameter_supported === true && !('registration_endpoint' in as));
  check('no caching, no sniffing, no CORS', pr.headers['cache-control'] === 'no-store' && pr.headers['x-content-type-options'] === 'nosniff' && !Object.keys(pr.headers).some((h) => h.startsWith('access-control')));
  for (const host of ['127.0.0.1', `127.0.0.1:${PORT}`, 'evil.example', `${new URL(PUBLIC_URL).host}:443`, `x.${new URL(PUBLIC_URL).host}`])
    check(`Host ${host} is refused with 421`, (await fake.http('GET', '/.well-known/oauth-authorization-server', { headers: { host } })).status === 421);
  check('an unknown path is 404', (await fake.http('GET', '/register')).status === 404 && (await fake.http('POST', '/mcp/')).status === 404);
  check('a POST to the metadata is 405', (await fake.http('POST', '/.well-known/oauth-protected-resource')).status === 405);
  for (const [method, path] of [['POST', '/authorize/wait'], ['POST', '/.well-known/oauth-protected-resource'], ['GET', '/authorize'], ['POST', '/nowhere']]) {
    const sized = await fake.http(method, path, { headers: { origin: PUBLIC_URL }, body: '{}' });
    const chunked = await fake.http(method, path, { headers: { origin: PUBLIC_URL, 'transfer-encoding': 'chunked' } });
    check(`${method} ${path} with a body is 400 and closed`, sized.status === 400 && sized.headers.connection === 'close' && chunked.status === 400);
  }
  const bigForm = await fake.token(null, { body: `grant_type=refresh_token&pad=${'x'.repeat(9000)}` });
  check('a token body over 8 KB is 413', bigForm.status === 413);

  // The IP check, on both endpoints that have it.
  const ip = async (xff, path = '/mcp') => (await fake.http('POST', path, { headers: { 'x-forwarded-for': xff }, body: '' })).status;
  check('an Anthropic address reaches the token check', (await ip(ANTHROPIC_IP)) === 401 && (await ip('153.61.216.9')) === 401 && (await ip(`::ffff:${ANTHROPIC_IP}`)) === 401);
  check('a forged left value does not help', (await ip(`${ANTHROPIC_IP}, 8.8.8.8`)) === 403 && (await ip(`${ANTHROPIC_IP}, 8.8.8.8`, '/token')) === 403);
  check('only the last value counts', (await ip(`8.8.8.8, ${ANTHROPIC_IP}`)) === 401);
  check('with several headers the last one counts', (await ip([ANTHROPIC_IP, '8.8.8.8'])) === 403 && (await ip(['8.8.8.8', ANTHROPIC_IP])) === 401);
  for (const bad of [null, '', 'garbage', `${ANTHROPIC_IP}:443`, `${ANTHROPIC_IP},`, '::1', '127.0.0.1'])
    check(`X-Forwarded-For ${JSON.stringify(bad)} is refused`, (await ip(bad)) === 403 && (await ip(bad, '/token')) === 403);
  const origin = async (o, path = '/mcp') => (await fake.http('POST', path, { headers: { origin: o }, body: '' })).status;
  check('another Origin is 403 on /mcp and /token', (await origin('https://evil.example')) === 403 && (await origin('null', '/token')) === 403 && (await origin(PUBLIC_URL)) === 403);
  check("claude.ai's Origin passes", (await origin('https://claude.ai')) === 401);

  // ---------- the authorize page ----------
  const { challenge } = pkce();
  const shut = await fake.page(challenge);
  check('with the window closed there is no number', shut.res.status === 200 && !shut.number && !shut.wait);
  fake.remote.openConnect();
  for (const [name, extra] of [
    ['another client', { client_id: 'https://claude.ai/oauth/claude-code-client-metadata' }],
    ['a client with a trailing slash', { client_id: `${CLIENT_ID}/` }],
    ['a redirect with a trailing slash', { redirect_uri: `${REDIRECT_URI}/` }],
    ['a redirect in another case', { redirect_uri: 'https://claude.ai/api/mcp/Auth_callback' }],
    ['a redirect with a query', { redirect_uri: `${REDIRECT_URI}?x=1` }],
    ['a subdomain', { redirect_uri: 'https://a.claude.ai/api/mcp/auth_callback' }],
    ['claude.ai.evil.com', { redirect_uri: 'https://claude.ai.evil.com/api/mcp/auth_callback' }],
    ['no redirect', { redirect_uri: null }],
    ['no client', { client_id: null }],
  ]) {
    const r = (await fake.page(challenge, extra)).res;
    check(`${name}: a 400 page and no redirect`, r.status === 400 && !r.headers.location);
  }
  const twice = await fake.http('GET', `/authorize?${authorizeQuery(challenge)}&redirect_uri=${encodeURIComponent('https://evil.example')}`);
  check('a parameter given twice is refused without a redirect', twice.status === 400 && !twice.headers.location);
  for (const [name, extra, error] of [
    ['response_type token', { response_type: 'token' }, 'unsupported_response_type'],
    ['PKCE missing', { code_challenge: null, code_challenge_method: null }, 'invalid_request'],
    ['PKCE plain', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['a short challenge', { code_challenge: 'abc' }, 'invalid_request'],
    ['no resource', { resource: null }, 'invalid_target'],
    ['another resource', { resource: `${RESOURCE}/` }, 'invalid_target'],
    ['another scope', { scope: 'tegami.read tegami.write' }, 'invalid_scope'],
    ['a huge state', { state: 'x'.repeat(2049) }, 'invalid_request'],
  ]) {
    const r = (await fake.page(challenge, extra)).res;
    const to = r.status === 302 ? new URL(r.headers.location) : null;
    check(`${name}: sent back with ${error} and iss`, to?.origin + to?.pathname === REDIRECT_URI && to.searchParams.get('error') === error && to.searchParams.get('iss') === PUBLIC_URL);
  }

  const page = await fake.page(challenge, { state: '"</script><script>x' });
  const csp = page.res.headers['content-security-policy'];
  check('the page shows an 8-digit number and who is asking', /^\d{8}$/.test(page.number) && page.res.text.includes('claude.ai'));
  check('the page is locked down', /default-src 'none'/.test(csp) && /script-src 'nonce-/.test(csp) && /frame-ancestors 'none'/.test(csp) && /form-action 'none'/.test(csp) && page.res.headers['referrer-policy'] === 'no-referrer' && !page.res.text.includes('</script><script>x'));
  check('Japanese for a Japanese browser', (await fake.http('GET', `/authorize?${authorizeQuery(challenge)}`, { headers: { 'accept-language': 'ja,en;q=0.8' } })).text.includes('打ち込んで'));
  check('the wait needs our Origin', (await fake.poll(page.wait, { origin: 'https://claude.ai' })).status === 403 && (await fake.http('POST', '/authorize/wait', { headers: { 'x-tegami-wait': page.wait } })).status === 403);
  check('and takes the secret from the header only', (await fake.http('POST', '/authorize/wait', { headers: { origin: PUBLIC_URL } })).status === 400 && (await fake.http('POST', `/authorize/wait?wait=${page.wait}`, { headers: { origin: PUBLIC_URL } })).status === 400);
  check('the page sends it there', page.res.text.includes("headers: { 'X-Tegami-Wait': wait }") && !page.res.text.includes('body:'));
  const en = page.res.text;
  const ja = (await fake.http('GET', `/authorize?${authorizeQuery(challenge)}`, { headers: { 'accept-language': 'ja', 'x-forwarded-for': '192.0.2.1' } })).text;
  check('the page warns about a link from someone else', en.includes('only right after you yourself added the connector') && en.includes('a link someone sent you') && ja.includes('自分がコネクタを足した直後だけ') && ja.includes('人から送られたリンク'));
  check('without the wait secret there is nothing', (await fake.poll(page.number)).json.status === 'gone' && (await fake.poll('x')).json.status === 'gone');
  check('before the number it is waiting', (await fake.poll(page.wait)).json.status === 'waiting');

  const second = await fake.page(challenge);
  check('the right number is accepted', (await fake.remote.answerNumber(page.number)).ok);
  check('the other page is dropped', (await fake.poll(second.wait)).json.status === 'gone' && !(await fake.remote.answerNumber(second.number)).ok);
  const approved = (await fake.poll(page.wait)).json;
  const to = new URL(approved.redirect);
  check('the redirect carries code, state and iss', to.origin + to.pathname === REDIRECT_URI && to.searchParams.get('code') && to.searchParams.get('state') === '"</script><script>x' && to.searchParams.get('iss') === PUBLIC_URL);
  check('the code is given once', (await fake.poll(page.wait)).json.status === 'gone');

  fake.remote.openConnect();
  const target = await fake.page(challenge);
  const wrong = String((Number(target.number) + 1) % 1e8).padStart(8, '0');
  const reasons = [];
  for (let i = 0; i < 5; i++) reasons.push((await fake.remote.answerNumber(wrong)).reason);
  check('five wrong numbers shut the window', reasons.join() === 'wrong,wrong,wrong,wrong,locked' && (await fake.remote.answerNumber(target.number)).reason === 'closed' && (await fake.poll(target.wait)).json.status === 'gone');
  fake.remote.openConnect();
  const stopped = await fake.page(challenge);
  fake.remote.closeConnect();
  check('the owner stopping ends the page', (await fake.poll(stopped.wait)).json.status === 'gone');

  // A stranger who opens the page again and again only replaces their own.
  fake.remote.openConnect();
  const from = async (xff) => {
    const res = await fake.http('GET', `/authorize?${authorizeQuery(challenge)}`, { headers: { 'x-forwarded-for': xff } });
    return res.text.match(/const wait = "([^"]+)"/)?.[1];
  };
  const mine = await from('203.0.113.5');
  const theirs = [];
  for (let i = 0; i < 6; i++) theirs.push(await from(`evil, 2001:db8:5:5::${i + 1}`));
  const states = async (list) => (await Promise.all(list.map(async (w) => (await fake.poll(w)).json.status))).join();
  check("pages are counted by the last address, IPv6 by its first 64 bits", (await states(theirs)) === 'gone,gone,gone,waiting,waiting,waiting' && (await states([mine])) === 'waiting');
  const blind = [];
  for (const xff of ['', 'garbage', 'a, b', 'x:y']) blind.push(await from(xff));
  check('no address, or one that cannot be read, shares one count', (await states(blind)) === 'gone,waiting,waiting,waiting');

  // Slow bodies must not take the lines: 50 of them, then an ordinary call.
  fake.remote.openConnect();
  const access = (await fake.connect()).access_token;
  const slow = Array.from({ length: 50 }, () => {
    const s = connect({ host: '127.0.0.1', port: PORT });
    let got = '';
    s.on('data', (d) => (got += d));
    s.on('error', () => {});
    s.write(`POST /authorize/wait HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${PUBLIC_URL}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
    return { s, closed: new Promise((r) => s.on('close', () => r(got))) };
  });
  await sleep(200);
  const ping = await fake.mcp(access, 'ping').catch(() => null);
  check('50 slow bodies do not keep /mcp from answering', ping?.status === 200);
  const answers = await Promise.race([Promise.all(slow.map((x) => x.closed)), sleep(2000)]);
  check('each was refused with 400 and closed without waiting for its body', answers?.every((a) => a.startsWith('HTTP/1.1 400')));
  slow.forEach((x) => x.s.destroy());
  await fake.stop();
}

// ---------- the token endpoint ----------
{
  const fake = await startFake({ port: PORT + 1, config: { codeMs: 400, accessMs: 900 } });
  const c = await fake.code();
  check('a JSON body is refused', (await fake.token(null, { headers: { 'content-type': 'application/json' }, body: '{}' })).json.error === 'invalid_request');
  check('an unknown grant type is refused', (await fake.token({ grant_type: 'password' })).json.error === 'unsupported_grant_type');
  const wrong = await fake.exchange(c, { code_verifier: pkce().verifier });
  check('a wrong verifier is refused', wrong.status === 400 && wrong.json.error === 'invalid_grant' && wrong.headers['cache-control'] === 'no-store');
  check('and the code is spent by it', (await fake.exchange(c)).json.error === 'invalid_grant');
  for (const [name, extra, error] of [
    ['no verifier', { code_verifier: '' }, 'invalid_grant'],
    ['another client', { client_id: 'x' }, 'invalid_grant'],
    ['another redirect', { redirect_uri: `${REDIRECT_URI}/` }, 'invalid_grant'],
    ['no resource', { resource: '' }, 'invalid_target'],
    ['another resource', { resource: PUBLIC_URL }, 'invalid_target'],
    ['a client secret', { client_secret: 'x' }, 'invalid_request'],
    ['another grant type with a code', { grant_type: 'refresh_token' }, 'invalid_request'],
  ]) {
    const code = await fake.code();
    const r = await fake.exchange(code, extra);
    check(`${name}: ${error}, and the code is spent`, r.json.error === error && (await fake.exchange(code)).status === 400);
  }
  const dup = await fake.code();
  check('a parameter given twice is refused', (await fake.token(null, { body: `${query(fake.exchangeForm(dup))}&client_id=x` })).json.error === 'invalid_request');
  const basic = await fake.code();
  check('a client authentication header is refused', (await fake.token(fake.exchangeForm(basic), { headers: { authorization: 'Basic eDp5' } })).json.error === 'invalid_request');
  const late = await fake.code();
  await sleep(450);
  check('an old code is refused', (await fake.exchange(late)).json.error === 'invalid_grant');

  const good = await fake.code();
  const res = await fake.exchange(good);
  const t1 = res.json;
  check('a token answer', res.status === 200 && /^tga_[0-9a-f]{64}$/.test(t1.access_token) && /^tgr_[0-9a-f]{32}_[0-9a-f]{64}$/.test(t1.refresh_token) && t1.token_type === 'Bearer' && t1.scope === 'tegami.read' && t1.expires_in >= 1 && res.headers['cache-control'] === 'no-store');
  check('it works on /mcp', (await fake.mcp(t1.access_token, 'ping')).status === 200);
  check('the code used again is refused', (await fake.exchange(good)).json.error === 'invalid_grant');
  check('and takes away the connection it made', (await fake.mcp(t1.access_token, 'ping')).status === 401 && (await fake.refresh(t1.refresh_token)).json.error === 'invalid_grant');
  check('which is recorded as reuse and no longer kept', fake.records.some((r) => r.event === 'reuse') && fake.saved.grant === null);

  const a = await fake.connect();
  const b = (await fake.refresh(a.refresh_token)).json;
  check('a refresh gives new tokens', b.refresh_token !== a.refresh_token && (await fake.mcp(b.access_token, 'ping')).status === 200);
  check('refresh with another resource does not rotate', (await fake.refresh(b.refresh_token, { resource: PUBLIC_URL })).json.error === 'invalid_target');
  check('refresh with no client_id', (await fake.refresh(b.refresh_token, { client_id: '' })).status === 400);
  await sleep(1000);
  const expired = await fake.mcp(b.access_token, 'ping');
  check('an expired access token is 401 invalid_token', expired.status === 401 && expired.headers['www-authenticate'].includes('error="invalid_token"'));
  const c2 = (await fake.refresh(b.refresh_token)).json;
  check('the refresh token still gets a new one', (await fake.mcp(c2.access_token, 'ping')).status === 200);
  check('an old refresh token is refused', (await fake.refresh(a.refresh_token)).json.error === 'invalid_grant');
  check('and ends the connection', (await fake.mcp(c2.access_token, 'ping')).status === 401 && (await fake.refresh(c2.refresh_token)).json.error === 'invalid_grant' && fake.saved.grant === null);

  const one = await fake.connect();
  await fake.ask(one.access_token, '123456');
  const req = await until(() => fake.requests.at(-1));
  await fake.remote.answerTalk(req.requestId, allow([line('secret')]));
  const two = await fake.connect();
  check('a new connection ends the earlier one', (await fake.mcp(one.access_token, 'ping')).status === 401 && (await fake.refresh(one.refresh_token)).json.error === 'invalid_grant');
  check("and the new one cannot read the earlier one's number", toolStatus(await fake.read(two.access_token, '123456')) === 'unknown');
  const kept = JSON.stringify(fake.saves);
  check('nothing kept holds a token or code', fake.secrets.filter((s) => s.length > 20).every((s) => !kept.includes(s)) && !/tga_|tgr_/.test(kept));
  await fake.stop();

  // ---------- restarts ----------
  const again = await startFake({ port: PORT + 2, state: fake.saved });
  check('after a restart the access token is gone', (await again.mcp(two.access_token, 'ping')).status === 401);
  const three = (await again.refresh(two.refresh_token)).json;
  check('and the refresh token still works', (await again.mcp(three.access_token, 'ping')).status === 200);
  await again.stop();

  const otherUrl = 'https://other.example.ts.net';
  const moved = await startFake({ port: PORT + 3, state: again.saved, config: { publicUrl: otherUrl } });
  const headers = { host: new URL(otherUrl).host };
  const r = await moved.token(moved.refreshForm(three.refresh_token, { resource: `${otherUrl}/mcp` }), { headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });
  check('a connection made for another address is not taken back', r.json.error === 'invalid_grant' && (await moved.mcp(three.access_token, 'ping', null, { headers })).status === 401);
  await until(() => moved.saved?.grant === null);
  check('and is no longer kept', moved.saved.grant === null);
  await moved.stop();

  const broken = await startFake({ port: PORT + 4, state: { ...again.saved, extra: 1 } });
  check('a malformed state starts with no connection', (await broken.refresh(three.refresh_token)).json.error === 'invalid_grant');
  await broken.stop();
}

// ---------- two at once, and saves that are slow or fail ----------
{
  let gate = null; // while set, keeping a connection waits for it
  let mode = 'ok';
  const fake = await startFake({
    port: PORT + 5,
    config: { saveMs: 1500 },
    save: async (s) => {
      if (!s?.grant) return;
      if (mode === 'fail') throw new Error('disk full');
      if (gate) await gate.promise;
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

  const a = await fake.connect();
  let release = hold();
  let answered = false;
  const first = fake.refresh(a.refresh_token).then((r) => ((answered = true), r));
  await sleep(150);
  check('a refresh is not answered before the gateway has kept it', !answered);
  const second = fake.refresh(a.refresh_token);
  await sleep(150);
  release();
  const both = await Promise.all([first, second]);
  check('two refreshes at once: neither gets tokens, the connection ends', both.every((r) => r.status === 400 && r.json.error === 'invalid_grant') && fake.saved.grant === null);

  const code = await fake.code();
  release = hold();
  const x = fake.exchange(code);
  await sleep(150);
  const y = fake.exchange(code);
  await sleep(150);
  release();
  const pair = await Promise.all([x, y]);
  check('two exchanges of one code at once: neither gets tokens', pair.every((r) => r.status === 400) && fake.saved.grant === null);

  const b = await fake.connect();
  release = hold();
  const pending = fake.refresh(b.refresh_token);
  const lost = pending.then((r) => r.status, () => 'closed');
  await sleep(150);
  const cut = fake.remote.revokeAll();
  await sleep(150);
  release();
  await cut;
  await sleep(100);
  check('revoke_all while a save is running: no tokens, nothing kept', (await lost) !== 200 && fake.saved.grant === null);
  await fake.stop();
}
{
  let gate = null;
  let mode = 'ok';
  const fake = await startFake({
    port: PORT + 5,
    config: { saveMs: 1500 },
    save: async (s) => {
      if (!s.grant) return;
      if (mode === 'fail') throw new Error('disk full');
      if (gate) await gate.promise;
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
  let release;

  const c = await fake.connect();
  mode = 'fail';
  const failed = await fake.refresh(c.refresh_token);
  mode = 'ok';
  check('a save that fails: 503 and the connection ends', failed.status === 503 && (await fake.mcp(c.access_token, 'ping')).status === 401 && (await fake.refresh(c.refresh_token)).json.error === 'invalid_grant');

  const d = await fake.connect();
  release = hold();
  const slow = await fake.refresh(d.refresh_token);
  release();
  await sleep(150);
  check('a save that never says so: 503 after the wait, nothing left kept', slow.status === 503 && fake.saved.grant === null);
  await fake.stop();
}
done();
