// The pure classes with a clock the test moves, and the shape checks.

import { createHash } from 'node:crypto';
import { OTHERS_WARNING as LIB_WARNING } from '../../lib.mjs';
import { CLIENT_ID, DEFAULTS, OTHERS_WARNING, REDIRECT_URI, ipGroup, loadConfig, validState } from '../config.mjs';
import { OAuth } from '../oauth.mjs';
import { Talks } from '../talks.mjs';
import { PUBLIC_URL, RESOURCE, allow, checker, line, pkce, today } from './fake-gateway.mjs';

const { check, done } = checker();
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

check("the warning is the same as lib.mjs's", OTHERS_WARNING === LIB_WARNING);

// ---------- settings ----------
const base = { publicUrl: PUBLIC_URL };
check('off by default', DEFAULTS.enabled === false && loadConfig(base).enabled === false);
check("the README's numbers are the defaults", (() => {
  const c = loadConfig(base);
  return c.maxMessages === 200 && c.maxChars === 100_000 && c.maxTextChars === 2000 && c.requestsPerDay === 20 && c.approvalsPerDay === 10 && c.answerMs === 600_000 && c.keepMs === 600_000 && c.getWaitMs === 20_000;
})());
for (const [name, bad] of [
  ['an unknown setting', { ...base, maxMessage: 5 }],
  ['a __proto__ setting', JSON.parse(`{"publicUrl":"${PUBLIC_URL}","__proto__":{"enabled":true}}`)],
  ['http', { publicUrl: 'http://a.example' }],
  ['a path', { publicUrl: `${PUBLIC_URL}/x` }],
  ['a trailing slash', { publicUrl: `${PUBLIC_URL}/` }],
  ['no publicUrl', {}],
  ['zero', { ...base, keepMs: 0 }],
  ['a fraction', { ...base, maxMessages: 1.5 }],
  ['a huge number', { ...base, maxChars: 1e9 }],
  ['enabled as a string', { ...base, enabled: 'true' }],
  ['an empty IP list', { ...base, ipRanges: [] }],
  ['no IP list at all', { ...base, ipRanges: null }],
  ['more than 200 waiting pages', { ...base, maxPending: 201 }],
  ['more than 10 pages per address', { ...base, maxPendingPerIp: 11 }],
  ['a number that lasts over an hour', { ...base, numberMs: 3_600_001 }],
  ['a /0 range', { ...base, ipRanges: ['0.0.0.0/0'] }],
])
  check(`config refuses ${name}`, throws(() => loadConfig(bad)));
const counts = { day: today, requests: 0, approvals: 0 };
check('a state with an extra key is not valid', validState({ version: 1, grant: null, counts }) && !validState({ version: 1, grant: null, counts, x: 1 }) && !validState({ version: 1, grant: { id: 'x' }, counts }));

check('the page limits and the number time', (() => {
  const c = loadConfig(base);
  return c.maxPending === 200 && c.maxPendingPerIp === 3 && c.numberMs === 600_000;
})());
const dated = (ahead) => ({ version: 1, grant: { id: 'a'.repeat(32), company: 'Anthropic', resource: RESOURCE, refreshHash: 'b'.repeat(64), createdAt: Date.now() + ahead, refreshedAt: Date.now() + ahead }, counts });
check('a state dated over 5 minutes ahead is not valid', validState(dated(0)) && validState(dated(4 * 60_000)) && !validState(dated(6 * 60_000)) && !validState(dated(9e15 - Date.now())));
for (const key of ['createdAt', 'refreshedAt']) {
  const g = { ...dated(0).grant, [key]: Date.now() + 6 * 60_000 };
  check(`the connection's rules refuse a ${key} ahead too`, new OAuth({ config: loadConfig(base), grant: g }).grant === null);
}
check('an IPv4 address is its own group', ipGroup('1.2.3.4') === '1.2.3.4' && ipGroup('1.2.3.5') !== ipGroup('1.2.3.4'));
check('IPv6 addresses go by their first 64 bits', ipGroup('2001:db8:1:2::1') === ipGroup('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff') && ipGroup('2001:db8::1') === ipGroup('2001:db8:0:0:9::') && ipGroup('2001:db8:1:3::1') !== ipGroup('2001:db8:1:2::1') && ipGroup('::1') === '0:0:0:0' && ipGroup('fe80::1%eth0') === 'fe80:0:0:0');
check('what cannot be read is one group', ipGroup('') === 'unknown' && ipGroup('garbage') === 'unknown' && ipGroup('1.2.3.4:80') === 'unknown');

// ---------- the connection's rules, with a fake clock ----------
let t = 1_000_000_000_000;
const now = () => t;
const config = loadConfig(base);
const drops = [];
const oauth = new OAuth({ config, now, onDrop: (g, event) => drops.push(event) });
check('no window, no number', oauth.startConnect({}).refused === 'closed' && oauth.pending.size === 0);
oauth.openWindow();
const { verifier, challenge } = pkce();
const params = { challenge, resource: RESOURCE, state: 's' };
const pages = Array.from({ length: 200 }, (_, i) => oauth.startConnect(params, `g${i}`));
check('200 pages get 200 different 8-digit numbers', new Set(pages.map((p) => p.number)).size === 200 && pages.every((p) => /^\d{8}$/.test(p.number)));
check('one more from a new address is told to come later', oauth.startConnect(params, 'new').refused === 'full' && oauth.pending.size === 200);
oauth.openWindow();
const owner = oauth.startConnect(params, 'owner');
const flood = Array.from({ length: 500 }, () => oauth.startConnect(params, 'stranger'));
check('one address keeps three pages, the newest', oauth.pending.size === 4 && flood.slice(-3).every((p) => oauth.poll(p.wait).status === 'waiting') && oauth.poll(flood.at(-4).wait).status === 'gone');
check("and never pushes out another's", oauth.poll(owner.wait).status === 'waiting');
for (let i = 0; i < 300; i++) oauth.startConnect(params, `x${i}`);
check('nor do many addresses, once full', oauth.pending.size === 200 && oauth.poll(owner.wait).status === 'waiting');
oauth.openWindow();
const alone = oauth.startConnect(params, '2001:db8:9:0');
for (let i = 0; i < 300; i++) oauth.startConnect(params, `2001:db8:1:${i}`);
check('one IPv6 net keeps ten pages, however many addresses it has', oauth.pending.size === 11 && oauth.poll(alone.wait).status === 'waiting');
for (let i = 0; i < 9; i++) for (let k = 0; k < 3; k++) oauth.startConnect(params, `2001:db8:9:${i + 1}`);
check('and a neighbour in the same net does not push out a page', oauth.pending.size === 20 && oauth.poll(alone.wait).status === 'waiting');
for (let i = 0; i < 67; i++) for (let k = 0; k < 3; k++) oauth.startConnect(params, `y${i}`);
const late = oauth.startConnect(params, 'late');
check('full: the net with the most gives one up for a newcomer', oauth.pending.size === 200 && !!late.number && oauth.poll(alone.wait).status === 'waiting');
oauth.openWindow();
Object.assign(pages, Array.from({ length: 3 }, () => oauth.startConnect(params, 'owner')));
[...oauth.pending.values()][0].approved = true;
oauth.startConnect(params, 'owner');
check('an approved page is not the one replaced', oauth.poll(pages[1].wait).status === 'gone' && oauth.poll(pages[0].wait).status === 'approved');
oauth.openWindow();
pages.splice(0, pages.length, oauth.startConnect(params, 'a'), oauth.startConnect(params, 'b'));
check('the number is not the wait secret', oauth.poll(pages[0].number).status === 'gone');
check('the right number is accepted', oauth.enterNumber(pages[1].number).ok);
check('the other pages are gone and the window is shut', oauth.poll(pages[0].wait).status === 'gone' && oauth.startConnect(params).refused === 'closed');
const got = oauth.poll(pages[1].wait);
check('the code is made once', got.status === 'approved' && oauth.poll(pages[1].wait).status === 'gone');
t += config.codeMs;
const form = { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, verifier, resource: RESOURCE };
check('a code past 60 seconds is refused', oauth.exchange({ ...form, codes: [got.code] }).error === 'invalid_grant');

const codeFor = () => {
  oauth.openWindow();
  const p = oauth.startConnect(params);
  oauth.enterNumber(p.number);
  return oauth.poll(p.wait).code;
};
const first = oauth.exchange({ ...form, codes: [codeFor()] });
check('a good exchange gives tokens', !!first.tokens && oauth.checkAccess(first.tokens.access_token) === first.grantId);
t += config.accessMs;
check('the access token ends at 15 minutes', oauth.checkAccess(first.tokens.access_token) === null);
t += config.refreshIdleMs;
check('a refresh token unused for 30 days is dead', oauth.refresh({ token: first.tokens.refresh_token, clientId: CLIENT_ID, resource: RESOURCE }).error === 'invalid_grant' && !oauth.grant);
let tokens = oauth.exchange({ ...form, codes: [codeFor()] }).tokens;
let days = 0;
while (days < 100) {
  t += 20 * 86_400_000;
  days += 20;
  const r = oauth.refresh({ token: tokens.refresh_token, clientId: CLIENT_ID, resource: RESOURCE });
  if (r.error) break;
  tokens = r.tokens;
}
check('90 days after connecting it ends however much it was used', days === 100);
const a = oauth.exchange({ ...form, codes: [codeFor()] }).tokens;
const b = oauth.refresh({ token: a.refresh_token, clientId: CLIENT_ID, resource: RESOURCE }).tokens;
const c = oauth.refresh({ token: b.refresh_token, clientId: CLIENT_ID, resource: RESOURCE }).tokens;
check('a refresh keeps the previous access token and ends older ones', !oauth.checkAccess(a.access_token) && !!oauth.checkAccess(b.access_token) && !!oauth.checkAccess(c.access_token));
check('an unknown grant id takes nothing away', oauth.refresh({ token: `tgr_${'0'.repeat(32)}_${'0'.repeat(64)}`, clientId: CLIENT_ID, resource: RESOURCE }).error === 'invalid_grant' && !!oauth.grant);
const kept = oauth.snapshot();
check('what is kept has the hash, not the token', kept.refreshHash === createHash('sha256').update(c.refresh_token.split('_')[2]).digest('hex'));
check('a kept grant for another address is not taken back', new OAuth({ config: loadConfig({ publicUrl: 'https://other.example' }), now, grant: kept }).grant === null);
oauth.openWindow();
for (let i = 0; i < 4; i++) oauth.enterNumber('x');
const last = oauth.startConnect(params);
check('four wrong numbers leave the window open, the fifth shuts it', !!last.number && oauth.enterNumber('x').reason === 'locked' && oauth.poll(last.wait).status === 'gone' && oauth.enterNumber(last.number).reason === 'closed');
oauth.openWindow();
const slow = oauth.startConnect(params);
t += config.connectMs;
check('a page ends after ten minutes', oauth.poll(slow.wait).status === 'gone' && oauth.enterNumber(slow.number).reason === 'closed');

// ---------- requests, with a fake clock ----------
const sent = [];
const records = [];
const talks = new Talks({ config, now, send: (m) => sent.push(m), record: (event, requestId) => records.push({ event, requestId }) });
check('a request is waiting', (await talks.request('g1', '111111', today)).status === 'waiting' && sent.at(-1).type === 'talk_request');
check('the same request again asks no one again', (await talks.request('g1', '111111', today)).status === 'waiting' && sent.length === 1);
check('a second waiting request is refused', (await talks.request('g1', '222222', today)).refused === 'busy');
check('the same number for another day is refused', (await talks.request('g1', '111111', '2026-12-19')).refused === 'number_used');
await talks.result({ type: 'talk_result', requestId: sent[0].requestId, ...allow([line('こんにちは')]) });
const mine = await talks.get('g1', '111111');
const other = await talks.get('g2', '111111');
const never = await talks.get('g2', '999999');
check('the owner of the request reads it', mine.status === 'ready' && mine.talk.messages[0].text === 'こんにちは');
check('another grant gets the very same answer as for a number never seen', JSON.stringify(other) === JSON.stringify(never) && other.status === 'unknown');
await talks.result({ type: 'talk_result', requestId: sent[0].requestId, decision: 'deny' });
check('a second answer changes nothing', (await talks.get('g1', '111111')).status === 'ready');
t += config.keepMs;
check('after keepMs the clock alone refuses the text and it is deleted', (await talks.get('g1', '111111')).status === 'expired' && talks.items.get('111111').talk === null);

await talks.request('g1', '333333', today);
t += config.answerMs;
await talks.result({ type: 'talk_result', requestId: sent.at(-1).requestId, ...allow([line('late')]) });
check('a late answer is dropped', (await talks.get('g1', '333333')).status === 'expired' && sent.at(-1).type === 'talk_closed' && records.at(-1).event === 'expired');

let n = 400_000;
const answer = async (extra, messages = [line('a')]) => {
  const number = String(++n);
  await talks.request('g1', number, today);
  await talks.result({ type: 'talk_result', requestId: sent.at(-1).requestId, ...allow(messages, extra) });
  return (await talks.get('g1', number)).status;
};
for (const [name, extra, messages] of [
  ['201 messages', {}, Array.from({ length: 201 }, () => line('a'))],
  ['a 2001-character message', {}, [line('a'.repeat(2001))]],
  ['more than 100,000 characters', {}, Array.from({ length: 51 }, () => line('a'.repeat(2000)))],
  ['an empty message', {}, [line('')]],
  ['a message with another key', {}, [{ ...line('a'), from: 'x' }]],
  ['a time that is not an integer', {}, [{ ...line('a'), at: '1' }]],
  ['a long name', { friend: 'x'.repeat(61) }],
  ['a negative excluded', { excluded: -1 }],
  ['an extra key', { more: 1 }],
])
  check(`${name}: the whole answer is thrown away`, (await answer(extra, messages)) === 'failed');
check('the entry records none of what the gateway records', records.every((r) => r.event === 'read' || r.event === 'expired'));
await talks.request('g1', '555555', today);
talks.result({ type: 'talk_result', requestId: sent.at(-1).requestId, decision: 'unknown' });
check('a number the gateway does not know ends as unknown', (await talks.get('g1', '555555')).status === 'unknown' && (await talks.request('g1', '555555', today)).status === 'unknown');
await talks.request('g1', '555556', today);
talks.result({ type: 'talk_result', requestId: sent.at(-1).requestId, decision: 'failed' });
check('one the gateway could not keep ends as failed', (await talks.get('g1', '555556')).status === 'failed');
let refused;
for (let i = 0; i < 25 && !refused; i++) {
  const r = await talks.request('g1', String(600_000 + i), today);
  if (r.refused) refused = r.refused;
  else await talks.result({ type: 'talk_result', requestId: sent.at(-1).requestId, decision: 'deny' });
}
check('20 requests a day, then refused', refused === 'daily_limit' && talks.counts.requests === 20);
t += 86_400_000;
check('a new day counts from zero', (await talks.request('g1', '700000', today)).status === 'waiting' && talks.counts.requests === 1);
const before = sent.length;
talks.drop('g1');
check('a dropped grant closes the waiting request and wipes text', sent.length === before + 1 && sent.at(-1).reason === 'disconnected' && [...talks.items.values()].every((i) => !i.talk));
const timed = new Talks({ config: loadConfig({ publicUrl: PUBLIC_URL, keepMs: 100 }), send: (m) => sent.push(m), record: () => {} });
await timed.request('g1', '800000', today);
await timed.result({ type: 'talk_result', requestId: sent.at(-1).requestId, ...allow([line('a')]) });
const held = !!timed.items.get('800000').talk;
await new Promise((r) => setTimeout(r, 250));
check('the timer deletes the text though no one reads', held && timed.items.get('800000').talk === null);
check('no record holds text, a name or a number', !/こんにちは|テストA|111111/.test(JSON.stringify(records)));
done();
