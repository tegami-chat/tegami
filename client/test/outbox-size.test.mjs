// Unit tests for a message the relay can never take (src/lib/outbox.ts, publishKept): it is not tried
// again and again, and what waits behind it goes. With the real pool of nostr-tools and a small relay
// of this file on a port of its own choosing.
// Run:  node test/outbox-size.test.mjs   (Node 24 strips the TypeScript types)

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import { WebSocketServer } from 'ws';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  return next(spec, ctx);
}`),
);
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 };

const outbox = await import('../src/lib/outbox.ts');

const author = generateSecretKey();
const envelope = (content) => finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [], content }, author);
const entry = (id, ...wraps) => ({ id, peer: 'p', at: 0, wraps, done: [] });

/** Like the relay: a message over 128 KB gets a NOTICE and no OK. `refuse` answers OK false with that reason. */
async function relay() {
  const r = { got: [], long: 0, refuse: null };
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  server.on('connection', (ws) =>
    ws.on('message', (data) => {
      const text = String(data);
      if (text.length > 128 * 1024) return r.long++, ws.send(JSON.stringify(['NOTICE', 'error: message too large']));
      const [type, ev] = JSON.parse(text);
      if (type !== 'EVENT') return;
      const why = r.refuse?.(ev);
      if (!why) r.got.push(ev.content.slice(0, 8));
      if (!r.hold?.()) ws.send(JSON.stringify(['OK', ev.id, !why, why ?? '']));
    }),
  );
  await new Promise((res) => server.on('listening', res));
  r.url = `ws://127.0.0.1:${server.address().port}`;
  r.close = () => (server.clients.forEach((c) => c.terminate()), server.close());
  return r;
}

/** One round of sendRound over `list`, each envelope sent as tegami.tsx sends a kept one. */
async function round(r, list) {
  const pool = new SimplePool();
  const given = new Set();
  const sent = [];
  const attempt = async (item) => {
    if (outbox.tooLarge?.(item.wraps)) return 'never';
    for (const wrap of item.wraps) {
      const how = await outbox.publishKept(pool, [r.url], wrap, undefined, 500);
      if (how !== 'sent') return how;
    }
    sent.push(item.id);
    return 'sent';
  };
  const ok = await outbox.sendRound(() => list.filter((o) => !sent.includes(o.id)), () => given, attempt, (id) => given.add(id));
  pool.destroy();
  return { ok, sent, never: [...given] };
}

const tests = {
  async 'a message over the limit of the relay is not sent, and the one behind it goes'() {
    const r = await relay();
    const out = await round(r, [entry('long', envelope('a'.repeat(128 * 1024))), entry('short', envelope('short'))]);
    r.close();
    assert.deepEqual(out, { ok: true, sent: ['short'], never: ['long'] });
    assert.equal(r.long, 0);
  },
  async 'nothing of a message goes when one of its envelopes is over the limit'() {
    const r = await relay();
    const out = await round(r, [entry('group', envelope('first'), envelope('a'.repeat(128 * 1024)))]);
    r.close();
    assert.deepEqual(out.never, ['group']);
    assert.deepEqual(r.got, []);
  },
  async 'what the relay calls invalid is not tried again, and the one behind it goes'() {
    const r = await relay();
    r.refuse = (ev) => (ev.content === 'bad' ? 'invalid: expired' : null);
    const out = await round(r, [entry('bad', envelope('bad')), entry('short', envelope('short'))]);
    r.close();
    assert.deepEqual(out, { ok: true, sent: ['short'], never: ['bad'] });
  },
  async 'a rate limit is tried again later'() {
    const r = await relay();
    r.refuse = () => 'rate-limited: slow down';
    const out = await round(r, [entry('one', envelope('one')), entry('two', envelope('two'))]);
    r.close();
    assert.deepEqual(out, { ok: false, sent: [], never: [] });
  },
  async 'no connection is tried again later'() {
    const r = await relay();
    r.close();
    const out = await round(r, [entry('one', envelope('one'))]);
    assert.deepEqual(out, { ok: false, sent: [], never: [] });
  },
  async 'the connection closed while a send waits for its answer: the same envelope goes again, once on the relay'() {
    const r = await relay();
    // The first answer to the send is lost with the connection, although the relay took the envelope.
    const stored = new Set();
    let quiet = true;
    r.refuse = (ev) => (stored.add(ev.id), null);
    r.hold = () => quiet;
    const pool = new SimplePool();
    const wrap = envelope('mid');
    const first = outbox.publishKept(pool, [r.url], wrap, undefined, 5000);
    while (!stored.size) await new Promise((res) => setTimeout(res, 10));
    const from = Date.now();
    pool.close([r.url]);
    assert.equal(await first, 'later');
    assert.ok(Date.now() - from < 1000, 'waited for the time limit');
    quiet = false;
    assert.equal(await outbox.publishKept(pool, [r.url], wrap, undefined, 5000), 'sent');
    pool.destroy();
    r.close();
    assert.deepEqual([...stored], [wrap.id]);
  },
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  try {
    await test();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').join('\n     ')}`);
  }
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exitCode = failed ? 1 : 0;
