// The handler that answers app.tegami.chat from files (web-serve.js), with stand-ins for the files and the network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { makeWebHandler, readHeaders } = createRequire(import.meta.url)('../web-serve.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m);
};

const root = mkdtempSync(join(tmpdir(), 'tegami-web-'));
const web = join(root, 'web');
mkdirSync(join(web, '_expo'), { recursive: true });
writeFileSync(join(web, 'index.html'), '<title>index</title>');
writeFileSync(join(web, 'i.html'), '<title>invite</title>');
writeFileSync(join(web, '_expo', 'app.js'), 'console.log(1)');
writeFileSync(join(web, '_headers'), "/*\n  Content-Security-Policy: default-src 'self'\n  Strict-Transport-Security: max-age=1\n  X-Content-Type-Options: nosniff\n\n/other\n  X-Other: 1\n");
writeFileSync(join(root, 'secret.txt'), 'secret');

const events = [];
const handler = (dir = web) =>
  makeWebHandler({
    webDir: dir,
    host: 'app.tegami.chat',
    headers: readHeaders(dir),
    file: async (p) => ({ status: 200, body: `file:${p}` }),
    other: async (req) => new Response(`network:${req.url}`),
    onEvent: (k, u) => events.push([k, u]),
  });
const get = (url, method = 'GET') => handler()(new Request(url, { method }));

await test('a file is answered from the folder, with its type and the security headers (not HSTS, not the next block)', async () => {
  const r = await get('https://app.tegami.chat/_expo/app.js');
  assert(r.status === 200 && (await r.text()).startsWith('file:') && r.headers.get('content-type').startsWith('text/javascript'), `${r.status}`);
  assert(r.headers.get('content-security-policy') === "default-src 'self'" && r.headers.get('x-content-type-options') === 'nosniff', 'headers');
  assert(!r.headers.get('strict-transport-security') && !r.headers.get('x-other'), 'extra headers');
});

await test('/ and an app path give index.html; /i gives i.html', async () => {
  assert((await (await get('https://app.tegami.chat/')).text()).endsWith('index.html'), '/');
  assert((await (await get('https://app.tegami.chat/chat/abc')).text()).endsWith('index.html'), 'app path');
  assert((await (await get('https://app.tegami.chat/i#npub')).text()).endsWith('i.html'), '/i');
});

await test('a missing script or image is 404, not the first page', async () => {
  assert((await get('https://app.tegami.chat/_expo/nope.js')).status === 404, 'js');
});

await test('nothing outside the folder is answered (.., encoded .., backslash)', async () => {
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt', '/..%2fsecret.txt', '/%5c..%5csecret.txt', '/a%00b']) {
    const r = await get(`https://app.tegami.chat${p}`);
    const body = await r.text();
    assert(r.status === 404 || r.status === 400 || !body.includes(root), `${p}: ${r.status} ${body}`);
    assert(!body.includes('secret.txt'), `${p} reached the secret: ${body}`);
  }
  assert((await get('https://app.tegami.chat/%2e%2e%2fsecret.txt')).status === 404, 'encoded slash escape');
});

await test('only GET and HEAD are answered here: POST is 405; HEAD has no body', async () => {
  assert((await get('https://app.tegami.chat/', 'POST')).status === 405, 'POST');
  assert((await get('https://app.tegami.chat/', 'PUT')).status === 405, 'PUT');
  const h = await get('https://app.tegami.chat/', 'HEAD');
  assert(h.status === 200 && (await h.text()) === '', 'HEAD');
});

await test('other hosts go to the network; app.tegami.chat never does', async () => {
  events.length = 0;
  const r = await get('https://relay.tegami.chat/push/key');
  assert((await r.text()) === 'network:https://relay.tegami.chat/push/key', 'relay');
  await get('https://app.tegami.chat/');
  await get('https://app.tegami.chat/', 'POST');
  assert(events.filter(([k]) => k === 'other').length === 1 && events.filter(([k, u]) => k === 'other' && /app\.tegami\.chat/.test(u)).length === 0, JSON.stringify(events));
});

await test('no index.html: a clear error page, not the internet', async () => {
  const empty = join(root, 'empty');
  mkdirSync(empty);
  const r = await handler(empty)(new Request('https://app.tegami.chat/'));
  assert(r.status === 503 && /<title>/.test(await r.text()), `${r.status}`);
});

await test('no security policy (_headers missing, or without one): the error page, never the web app without it', async () => {
  for (const [name, headers] of [['bare', null], ['nocsp', '/*\n  X-Content-Type-Options: nosniff\n']]) {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'index.html'), '<title>index</title>');
    writeFileSync(join(dir, 'app.js'), '1');
    if (headers) writeFileSync(join(dir, '_headers'), headers);
    for (const path of ['/', '/app.js']) {
      const r = await handler(dir)(new Request(`https://app.tegami.chat${path}`));
      assert(r.status === 503 && !(await r.text()).startsWith('file:'), `${name} ${path}: ${r.status}`);
    }
  }
});

rmSync(root, { recursive: true, force: true });
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
