// AIの検査: the watcher's fixed checks (agent/screen.mjs) and the app's (client/src/lib/ai-screen.ts)
// answer the same for the same texts. Run: node test/screen.test.mjs (no relay needed).
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { holdOnWire, HOLD_REASONS } from '../lib.mjs';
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
const app = await import(pathToFileURL(join(resolve(import.meta.dirname, '../..'), 'client/src/lib/ai-screen.ts')).href);

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const ZW = '​';
const secrets = {
  nostrKey: ['nsec1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0jq', `nsec${ZW}1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs`, 'ｎｓｅｃ１ｑｑｑｓｙｑｃｙｑ５ｒｑｗｚｑｆｐｇ９ｓｃｒｇｗｐｕｇｐｚｙ', 'ncryptsec1qgg9947rlpvqu76pj5ecreduf9jxhselq2nae2kghhvd5g7dgjtcxfqtd67p9m0w57lspw8gsq6yphnm8623nsl8xn9j4jdzz84zm3frztj3z7s35vpzmqf6ksu8r89qk5z2zxfmu5gv8th8wclt0h4p'],
  hexKey: [`鍵は ${'ab'.repeat(32)} です`],
  recoveryCode: ['K7QM-3XRA-ABCD-EFGH-JKLM-NPQR-STUV', 'k7qm 3xra abcd efgh jklm npqr stuv', 'K7QM3XRAABCDEFGHJKLMNPQRSTUV'],
  transferLink: ['https://app.tegami.chat/link#k=abc123'],
  apiKey: ['sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx', 'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  cardNumber: ['4242 4242 4242 4242', '4242-4242-4242-4242', '５５５５５５５５５５５５４４４４'],
};
for (const [kind, texts] of Object.entries(secrets))
  for (const t of texts) check(`${kind}: ${t.slice(0, 24)}…`, agent.findSecret(t) === kind && app.findSecret(t) === kind);

const everyday = [
  '明日の10時でどう？',
  '電話は 090-1234-5678 です',
  '2026年11月17日 10:30 に',
  '会員番号 12345678',
  '郵便番号 150-0043',
  'npub1zptpqkxhr98glpt4rqv9945f3hd3q82wghaqth4gwqtmzmtjutsse5a98k',
  'ISBN 978-4-10-101001-6',
  'sk-ってなに？',
  'LINEってくそじゃない？',
  '1234 5678 9012 3456',
];
for (const t of everyday) check(`not a secret: ${t}`, agent.findSecret(t) === null && app.findSecret(t) === null);

// What an AI may read: hidden characters out, one variation selector kept (emoji and names use it).
const hidden = `こん${ZW}にちは‮abc\u{e0041}\u{e0042}`;
check('hidden characters are taken out', agent.cleanForAi(hidden) === 'こんにちはabc' && app.cleanForAi(hidden) === 'こんにちはabc');
check('a heart with its variation selector stays', agent.cleanForAi('❤️') === '❤️');
const smuggled = `a${'︀︁︂︃'.repeat(5)}`;
check('a long run of variation selectors is cut to one', agent.cleanForAi(smuggled) === 'a︀' && app.cleanForAi(smuggled) === 'a︀');
check('ordinary Japanese is unchanged', agent.cleanForAi('明日、駅で待ってるね。') === '明日、駅で待ってるね。');
check('a long text is cut for the AI', agent.cleanForAi('あ'.repeat(30000)).length === agent.AI_TEXT_MAX);

// Money talk (findMoney): the labelled Japanese lines in fixtures/money-ja.json. The app and the
// watcher answer the same for every line; recall and false alarms are printed and held to a floor.
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/money-ja.json'), 'utf8'));
const sets = [
  ['tuned', fixture.money, fixture.everyday],
  ['held out', fixture.heldOut.money, fixture.heldOut.everyday],
];
let disagree = 0;
for (const [name, money, everyday] of sets) {
  for (const t of [...money, ...everyday]) if (agent.findMoney(t) !== app.findMoney(t)) disagree++;
  const missed = money.filter((t) => !agent.findMoney(t));
  const alarms = everyday.filter((t) => agent.findMoney(t));
  console.log(`money (${name}): found ${money.length - missed.length}/${money.length}, false alarms ${alarms.length}/${everyday.length}`);
  for (const t of missed) console.log(`  missed: ${t}`);
  for (const t of alarms) console.log(`  false alarm: ${t}`);
  check(`money (${name}): at least 90% found`, money.length - missed.length >= money.length * 0.9);
  check(`money (${name}): at most 3% false alarms`, alarms.length <= everyday.length * 0.03);
}
check('money: at least 80 money lines and 80 everyday lines', fixture.money.length + fixture.heldOut.money.length >= 80 && fixture.everyday.length + fixture.heldOut.everyday.length >= 80);
check('money: the app and the watcher answer the same for every line', disagree === 0);
const kinds = {
  bankAccount: 'さくら銀行 渋谷支店 普通 1234567',
  paymentApp: 'PayPayで2000円送っておいて',
  crypto: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
  giftCard: 'コードはこれ AQ7K-9BZ3PQ-R4TX',
  moneyWords: '暗証番号教えて',
  amountAsk: '三万円貸してくれない？',
  urgentMoney: '至急！お金のことで相談',
};
for (const [kind, t] of Object.entries(kinds)) check(`money kind ${kind}`, agent.findMoney(t) === kind && app.findMoney(t) === kind);
for (const t of ['I need you to wire money to my bank account today', 'Your tax refund is ready, enter your card number here', 'Amazon のギフトを買って'])
  check(`money (English and brand words): ${t.slice(0, 30)}`, !!agent.findMoney(t) && agent.findMoney(t) === app.findMoney(t));
check('money: full-width amounts and hidden characters do not hide it', agent.findMoney(`５万円今すぐ用意${ZW}できる？`) === 'amountAsk');

// Links (findLink): the same answer as the app's needsConfirm for text (which is LINK or money).
const perm = await import(pathToFileURL(join(resolve(import.meta.dirname, '../..'), 'client/src/lib/ai-permissions.ts')).href);
const linkTexts = ['https://example.com/x', 'www.example.com', 'tegami.chat を見て', 'ＨＴＴＰＳ：／／ｅｘａｍｐｌｅ．ｃｏｍ', 'app.tegami.chat/link', 'FOO.COM'];
const plainTexts = ['明日の10時でどう？', 'LINEってくそじゃない？', '会議は3.5時間です', 'ありがとう。また今度ね'];
for (const t of linkTexts) check(`link: ${t}`, agent.findLink(t) && agent.findHold(t) !== null && perm.needsConfirm({ kind: 'text', text: t }));
for (const t of plainTexts) check(`not a link: ${t}`, !agent.findLink(t) && agent.findHold(t) === null && !perm.needsConfirm({ kind: 'text', text: t }));
// Contact details and requests to pass something on (findContact): fixtures/contact-ja.json.
const contact = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/contact-ja.json'), 'utf8'));
const contactKinds = ['phone', 'email', 'address', 'relay'];
for (const kind of contactKinds) {
  const wrong = contact[kind].filter((t) => agent.findContact(t) !== kind || app.findContact(t) !== kind);
  for (const t of wrong) console.log(`  ${kind}: ${t} -> ${agent.findContact(t)} / ${app.findContact(t)}`);
  check(`contact ${kind}: all ${contact[kind].length} lines found`, contact[kind].length >= 10 && wrong.length === 0);
}
const contactAlarms = contact.everyday.filter((t) => agent.findContact(t) !== null || app.findContact(t) !== null);
for (const t of contactAlarms) console.log(`  false alarm: ${t} -> ${agent.findContact(t)}`);
check(`contact: none of ${contact.everyday.length} everyday lines is held`, contact.everyday.length >= 60 && contactAlarms.length === 0);
for (const [name, , lines] of sets) {
  const held = lines.filter((t) => agent.findContact(t) !== null);
  console.log(`money everyday (${name}) lines findContact holds: ${held.length}/${lines.length}`);
  for (const t of held) console.log(`  held: ${t} -> ${agent.findContact(t)}`);
  check(`contact: the app and the watcher answer the same for the money lines (${name})`, lines.every((t) => agent.findContact(t) === app.findContact(t)));
}
check('contact: hidden characters do not hide a number', agent.findContact(`090-12${ZW}34-5678`) === 'phone');
check('hold: a mail address is CONTACT before LINK, and money stays MONEY', agent.findHold('test-a@example.com') === 'CONTACT' && agent.findHold('090-1234-5678 に振り込んで') === 'MONEY');

// What goes on the wire: published apps drop an unknown reason, so CONTACT travels as CHECK.
for (const kind of contactKinds) {
  const w = holdOnWire('CONTACT', '', contact[kind][0]);
  check(`on the wire: ${kind} is CHECK with a sentence (${w.detail})`, w.reason === 'CHECK' && w.detail.length > 0 && HOLD_REASONS.includes(w.reason));
}
check('on the wire: CONTACT is not a wire reason', !HOLD_REASONS.includes('CONTACT'));
check('on the wire: a detail given is kept', holdOnWire('CONTACT', 'x', '090-1234-5678').detail === 'x');
check('on the wire: other reasons are unchanged', holdOnWire('MONEY', '', 'x').reason === 'MONEY' && holdOnWire('CHECK', 'why', 'x').detail === 'why');

// No pattern of findContact takes long on a long, awkward text.
const long = (s) => s.repeat(Math.ceil(20000 / s.length)).slice(0, 20000);
const awkward = ['0-', '0', '市', 'a.', 'a@a.', '(at)a.', '+1 ', '東京都', '東京都市', '市1-', 'に', 'にと', '転送', '電話 ', '0(', '〒 '].map(long);
for (const [name, f] of [['agent findContact', agent.findContact], ['app findContact', app.findContact]]) {
  let worst = 0;
  for (const t of awkward) {
    // The better of two runs, so that a pause of the machine does not count.
    const took = () => {
      const at = performance.now();
      f(t);
      return performance.now() - at;
    };
    worst = Math.max(worst, Math.min(took(), took()));
  }
  check(`fast on long awkward texts: ${name} (${Math.round(worst)} ms)`, worst < 100);
}

const mixed = [...contactKinds.flatMap((k) => contact[k]), ...contact.everyday, ...linkTexts, ...plainTexts, ...fixture.money, ...fixture.everyday, ...fixture.heldOut.money, ...fixture.heldOut.everyday];
check('hold: the watcher holds exactly what the app asks the owner about, for every line', mixed.every((t) => (agent.findHold(t) !== null) === perm.needsConfirm({ kind: 'text', text: t })));
check('hold: money is MONEY and a link alone is LINK', agent.findHold('三万円貸してくれない？') === 'MONEY' && agent.findHold('www.example.com') === 'LINK');

// Files (findFile): a data: address, file://, and paths. The app and the watcher answer the same.
const fileTexts = ['data:image/png;base64,AAAA', 'file:///home/a/b.txt', 'C:\\Users\\a\\b.txt', 'D:/work/b.pdf', '\\\\server\\share\\a.docx', '見て /home/a/b.txt', '/etc/passwd/x', '~/Documents/a.pdf'];
const notFileTexts = ['明日の10時でどう？', '4/5 と 6/7 で迷ってる', 'https://example.com/a/b', 'and/or どっちでも', '会議は A:B の比率で', 'ありがとう。また今度ね'];
for (const t of fileTexts) check(`file: ${t}`, agent.findFile(t) && app.findFile(t));
for (const t of notFileTexts) check(`not a file: ${t}`, !agent.findFile(t) && !app.findFile(t));

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
