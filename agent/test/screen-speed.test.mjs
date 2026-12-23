// AIの検査 on long, awkward texts: no fixed check may take long, or a message could freeze the
// watcher or the app. Run: node test/screen-speed.test.mjs (no relay needed).
import { register } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as agent from '../screen.mjs';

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
const lib = (name) => import(pathToFileURL(join(resolve(import.meta.dirname, '../..'), 'client/src/lib', name)).href);
const app = await lib('ai-screen.ts');
const perm = await lib('ai-permissions.ts');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const LEN = 20_000;
const LIMIT = 300;
const long = (s, len = LEN) => s.repeat(Math.ceil(len / s.length)).slice(0, len);
const singles = ['0', 'a', 'A', 'x', '〇', '一', '十', '万', 'あ', 'ア', '漢', ' ', '　', '\n', '-', '.', ',', '@', '(', '+', '_', '/', '¥', '\\', ':', 'ﷺ'];
const groups = ['0-', '0 ', '0,', '1.', 'a.', 'a-', 'a@', '1,', '0(', 'A1-', '県市', '市あ', '一十', '十一', 'a@a.', '(at)a.', '+1 ', '東京都', '市1-', 'に', 'にと', '転送', '電話 ', '〒 ', '/link#', 'data:', 'file:', '\\\\a', 'line ', '口座 ', 'sk-', 'nsec1'];
// A word that opens a pattern, then a long run.
const opened = ['口座', '普通', '記号', '電話', 'tel', '携帯番号', '〒', '郵便番号', 'line', 'ギフト', 'wire', '/link#', 'sk-', 'data:', '東京都', '〒:'].flatMap((w) =>
  [' ', '\n', '0', 'a', '-', '.', '十'].map((r) => (w + long(r)).slice(0, LEN)),
);
const awkward = [...[...singles, ...groups].map((s) => long(s)), ...opened];

const checks = [
  ...['findSecret', 'cleanForAi', 'findMoney', 'findLink', 'findHold', 'findContact', 'findFile'].map((n) => [`agent ${n}`, agent[n]]),
  ...['findSecret', 'cleanForAi', 'findMoney', 'findContact', 'findFile'].map((n) => [`app ${n}`, app[n]]),
  ['app needsConfirm', (text) => perm.needsConfirm({ kind: 'text', text })],
];
for (const [name, f] of checks) {
  let worst = 0;
  let at = '';
  for (const t of awkward) {
    const took = () => {
      const from = performance.now();
      f(t);
      return performance.now() - from;
    };
    let ms = took();
    // A slow run is tried once more, so that a pause of the machine does not count.
    if (ms > LIMIT / 3) ms = Math.min(ms, took());
    if (ms > worst) [worst, at] = [ms, t.slice(0, 12)];
  }
  check(`fast on long awkward texts: ${name} (${Math.round(worst)} ms, ${JSON.stringify(at)})`, worst < LIMIT);
}

// What stands at the end of a long run is still found.
const ending = (run, tail) => long(run, LEN - tail.length) + tail;
const opening = (head, run, tail) => head + long(run, LEN - head.length - tail.length) + tail;
const money = [
  [ending('0', '円ください'), 'amountAsk'],
  [ending('1,', '000円ください'), 'amountAsk'],
  [ending(',', '5,,円ください'), 'amountAsk'],
  [opening('5', ',', '円ください'), 'amountAsk'],
  [ending('十', '万円貸して'), 'amountAsk'],
  [ending('一十', '円貸して'), 'amountAsk'],
  [ending('0', ' usd please'), 'amountAsk'],
  [opening('口座', ' ', '1234567'), 'bankAccount'],
  [opening('普通', ' ', ': no. 1234567'), 'bankAccount'],
  [opening('記号', ' ', '12345番号00000000'), 'bankAccount'],
];
money.forEach(([t, kind], i) => check(`money at the end of a long run ${i + 1}: ${kind}`, agent.findMoney(t) === kind && app.findMoney(t) === kind));
const links = [ending('0-', ' example.com'), ending('a-', '.com'), ending('a', '.jp'), ending('-', 'a-.io'), ending('a.', 'b.net')];
links.forEach((t, i) => check(`link at the end of a long run ${i + 1}`, agent.findLink(t) && perm.needsConfirm({ kind: 'text', text: t })));
const phone = opening('電話', ' ', ': 0312345678');
check('a telephone number after many spaces', agent.findContact(phone) === 'phone' && app.findContact(phone) === 'phone');
const postal = opening('〒', ' ', ': 150-0043');
check('a postal code after many spaces', agent.findContact(postal) === 'address' && app.findContact(postal) === 'address');
for (const t of [ending('/link#', 'k=abc'), opening('/link#', 'a', '/link#k=abc'), opening('/link#k=', 'a', '')])
  check(`a transfer link in a long run: ${t.slice(0, 16)}`, agent.findSecret(t) === 'transferLink' && app.findSecret(t) === 'transferLink');

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
