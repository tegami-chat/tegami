// What package.json tells electron-builder (nothing is built here). Run: node test/package.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const { build } = JSON.parse(read('package.json'));

test('every file the app loads goes into the build', () => {
  const todo = ['main.js'];
  for (const file of todo) {
    assert(build.files.includes(file), `${file} is not in build.files`);
    for (const [, name] of read(file).matchAll(/require\('\.\/([\w-]+)'\)/g)) if (!todo.includes(`${name}.js`)) todo.push(`${name}.js`);
  }
});

test('the built app cannot be run as plain Node or be debugged from outside (Electron fuses)', () => {
  assert.deepEqual(build.electronFuses, { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, resetAdHocDarwinSignature: true });
});

test('after the fuses are set, the unsigned Mac build is given its local signature again (or it does not start)', () => {
  assert.equal(build.electronFuses.resetAdHocDarwinSignature, true);
});

test('the Mac build has the zip the updater installs from', () => {
  const zip = build.mac.target.find((t) => t.target === 'zip');
  assert.deepEqual(zip?.arch, ['universal']);
});

test('the web app is not taken into the build when no CSP can be read from its headers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tegami-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  // The real script over a stand-in for the client's build, which writes the given _headers.
  put('desktop/scripts/build-web.mjs', readFileSync(join(DESKTOP, 'scripts', 'build-web.mjs'), 'utf8'));
  put('desktop/web-serve.js', readFileSync(join(DESKTOP, 'web-serve.js'), 'utf8'));
  const build = (headers) => {
    put('client/scripts/build-web.mjs', `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/index.html', '');\nwriteFileSync('dist/_headers', ${JSON.stringify(headers)});\n`);
    return spawnSync(process.execPath, [join(root, 'desktop', 'scripts', 'build-web.mjs')], { encoding: 'utf8' }).status;
  };
  assert.equal(build("/*\n  Content-Security-Policy: default-src 'self'\n"), 0);
  assert.notEqual(build('/*\n  X-Content-Type-Options: nosniff\n'), 0);
  assert.notEqual(build("/*\n  X-Content-Type-Options: nosniff\n/other\n  Content-Security-Policy: default-src 'self'\n"), 0);
});
