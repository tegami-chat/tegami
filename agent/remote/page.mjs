// The pages the owner's browser sees while connecting. Japanese or English by Accept-Language.

const WORDS = {
  ja: {
    title: 'Tegami とつなぐ',
    ask: (host) => `${host} が、Tegami のトークを読むためのつなぎ込みを求めています。`,
    type: 'この番号を Tegami アプリに打ち込んでください。',
    mine: 'claude.ai で自分がコネクタを足した直後だけ、番号を打ち込んでください。人から送られたリンクでこの画面を開いた時は、番号を打ち込まずに閉じてください。',
    gone: 'この番号は使えなくなりました。Tegami アプリで「つなぐ」を押して、最初からやり直してください。',
    closed: 'Tegami アプリで「つなぐ」を押してから、もう一度開いてください。',
    full: '今は受け付けられません。しばらくしてから、もう一度開いてください。',
    bad: 'この接続の依頼は受け付けられません。',
  },
  en: {
    title: 'Connect to Tegami',
    ask: (host) => `${host} is asking to connect so that it can read Tegami chats.`,
    type: 'Type this number into the Tegami app.',
    mine: 'Type the number only right after you yourself added the connector in claude.ai. If you opened this page from a link someone sent you, close it without typing the number.',
    gone: 'This number no longer works. Press connect in the Tegami app and start again.',
    closed: 'Press connect in the Tegami app, then open this page again.',
    full: 'This cannot be accepted right now. Open the page again a little later.',
    bad: 'This connection request cannot be accepted.',
  },
};

export const language = (acceptLanguage) => (/^\s*ja\b/i.test(acceptLanguage ?? '') ? 'ja' : 'en');

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Inside a script, "<" could end the element.
const literal = (s) => JSON.stringify(s).replace(/</g, '\\u003c');

function frame(lang, nonce, body, script = '') {
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(WORDS[lang].title)}</title>
<style nonce="${escape(nonce)}">body{font:16px/1.7 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem}
.n{font-size:2.6rem;letter-spacing:.15em;font-variant-numeric:tabular-nums}</style></head>
<body><h1>${escape(WORDS[lang].title)}</h1>${body}${script}</body></html>`;
}

/** kind: 'closed' | 'full' | 'bad'. */
export const noticePage = (lang, nonce, kind) => frame(lang, nonce, `<p>${escape(WORDS[lang][kind])}</p>`);

export function connectPage(lang, nonce, { number, wait, host }) {
  const w = WORDS[lang];
  const body = `<div id="box"><p>${escape(w.ask(host))}</p><p>${escape(w.type)}</p>
<p class="n">${escape(number.slice(0, 4))} ${escape(number.slice(4))}</p><p>${escape(w.mine)}</p></div>`;
  const script = `<script nonce="${escape(nonce)}">
const wait = ${literal(wait)};
const gone = ${literal(w.gone)};
async function poll() {
  try {
    const r = await fetch('/authorize/wait', { method: 'POST', headers: { 'X-Tegami-Wait': wait } });
    const v = await r.json();
    if (v.status === 'approved') return location.replace(v.redirect);
    if (v.status === 'gone') return (document.getElementById('box').textContent = gone);
  } catch {}
  setTimeout(poll, 2000);
}
poll();
</script>`;
  return frame(lang, nonce, body, script);
}
