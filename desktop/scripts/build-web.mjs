// Builds the web app (client/scripts/build-web.mjs: the public build for app.tegami.chat, with the
// relay checked) and copies client/dist to desktop/web, where the app answers app.tegami.chat from.
// The desktop window shows the AI screens through its preload mark, so this is not the messaging-only variant.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readHeaders } from '../web-serve.js';

const DESKTOP = resolve(import.meta.dirname, '..');
const CLIENT = join(DESKTOP, '..', 'client');

execFileSync(process.execPath, [join(CLIENT, 'scripts', 'build-web.mjs')], { cwd: CLIENT, stdio: 'inherit' });
if (!existsSync(join(CLIENT, 'dist', 'index.html'))) {
  console.error('client/dist/index.html is missing after the build.');
  process.exit(1);
}
rmSync(join(DESKTOP, 'web'), { recursive: true, force: true });
cpSync(join(CLIENT, 'dist'), join(DESKTOP, 'web'), { recursive: true });
// Read the way the app reads it: without the CSP it would answer the web app with none.
if (!readHeaders(join(DESKTOP, 'web'))['content-security-policy']) {
  console.error('No Content-Security-Policy can be read from desktop/web/_headers.');
  process.exit(1);
}
console.log('\nOK: desktop/web is ready.');
