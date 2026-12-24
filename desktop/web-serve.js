// Answers every request to the web app's address (https://app.tegami.chat) from the files that ship
// inside the desktop app, so nothing is fetched from that server. The address stays the same on
// purpose: passkeys are tied to the page's origin, and the data stored for that origin stays readable.
//
// This file does not need Electron: the caller gives `file(path)` (a Response for a local file) and
// `other(request)` (the real network, for every other host), so it is tested with stand-ins.

const fs = require('node:fs');
const path = require('node:path');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

/** The security headers the web app's host sends (client/public/_headers, first block), minus the ones that mean nothing here. */
const KEEP = new Set(['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy']);
function readHeaders(webDir) {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(path.join(webDir, '_headers'), 'utf8');
  } catch {
    return out;
  }
  let inFirst = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (!/^\s/.test(raw)) {
      if (inFirst) break; // the first block only (/*)
      inFirst = true;
      continue;
    }
    const i = raw.indexOf(':');
    if (i < 0) continue;
    const name = raw.slice(0, i).trim().toLowerCase();
    if (KEEP.has(name)) out[name] = raw.slice(i + 1).trim();
  }
  return out;
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The file for a request path: { file } or { status }. Never outside webDir. */
function resolveFile(webDir, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return { status: 400 };
  }
  if (rel.includes('\0') || rel.includes('\\')) return { status: 404 };
  const root = path.resolve(webDir);
  const inside = (p) => p === root || p.startsWith(root + path.sep);
  const f = path.resolve(root, `.${rel}`);
  if (!inside(f)) return { status: 404 };
  const index = path.join(root, 'index.html');
  if (f === root) return { file: index };
  if (isFile(f)) return { file: f };
  if (isFile(`${f}.html`)) return { file: `${f}.html` }; // /i -> i.html
  const ext = path.extname(f);
  if (ext && ext !== '.html') return { status: 404 }; // a missing script or image is missing, not the first page
  return { file: index }; // a path of the app (single page application)
}

function errorPage(ja) {
  const title = ja ? 'Tegamiを開けません' : 'Tegami cannot open';
  const body = ja
    ? 'このアプリに入っているウェブアプリのファイルが見つかりません。Tegamiを入れ直してください。'
    : 'The web app files that come with this app are missing. Reinstall Tegami.';
  return `<!doctype html><html lang="${ja ? 'ja' : 'en'}"><meta charset="utf-8"><title>${title}</title><body style="font:16px/1.6 system-ui,'Yu Gothic UI',sans-serif;margin:48px"><h1 style="font-size:20px">${title}</h1><p>${body}</p></body></html>`;
}

/**
 * webDir: the folder with the web app. host: the address answered here. headers: added to every answer.
 * file(path) -> Response of that local file. other(request) -> Response from the network.
 * onEvent('local' | 'other', url) lets tests count what was answered where.
 */
function makeWebHandler({ webDir, host, headers = {}, ja = false, file, other, onEvent }) {
  return async (req) => {
    const url = new URL(req.url);
    if (url.hostname !== host) {
      onEvent?.('other', req.url);
      return other(req);
    }
    onEvent?.('local', req.url);
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD', 'content-type': 'text/plain' } });
    }
    // Without its security policy the web app is not served at all.
    if (!isFile(path.join(webDir, 'index.html')) || !headers['content-security-policy']) {
      return new Response(errorPage(ja), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    const r = resolveFile(webDir, url.pathname);
    if (!r.file) return new Response(r.status === 400 ? 'Bad Request' : 'Not Found', { status: r.status, headers: { 'content-type': 'text/plain' } });
    const res = await file(r.file);
    const type = TYPES[path.extname(r.file).toLowerCase()] ?? 'application/octet-stream';
    return new Response(method === 'HEAD' ? null : res.body, { status: res.status, headers: { ...headers, 'content-type': type } });
  };
}

module.exports = { makeWebHandler, readHeaders, resolveFile };
