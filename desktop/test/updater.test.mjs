// The update notice (updater.js) with stand-ins for Electron, the updater and the clock. electron-updater
// says "downloaded" again at every check while the new version waits. Run: node test/updater.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const HOUR = 60 * 60 * 1000;
const autoUpdater = Object.assign(new EventEmitter(), { checkForUpdates: async () => {}, quitAndInstall() {} });
const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'electron') return { app: { isPackaged: true } };
  if (name === 'electron-updater') return { autoUpdater };
  return load.call(this, name, ...rest);
};
const { startUpdates } = createRequire(import.meta.url)('../updater.js');

test('a waiting update is told once, then once a day, also with no further check that finds it', () => {
  let now = 1_000_000;
  const timers = [];
  const clock = { now: () => now, setInterval: (fn, ms) => (timers.push({ fn, ms, next: now + ms }), {}) };
  const told = [];
  startUpdates({ onReady: (v) => told.push([v, (now - 1_000_000) / HOUR]), clock });
  const pass = (hours) => {
    for (let h = 0; h < hours; h++) {
      now += HOUR;
      for (const t of timers) if (now >= t.next) ((t.next += t.ms), t.fn());
    }
  };
  autoUpdater.emit('update-downloaded', { version: '2.0.0' });
  for (let i = 0; i < 6; i++) {
    pass(4);
    autoUpdater.emit('update-downloaded', { version: '2.0.0' }); // the check every 4 hours
  }
  assert.deepEqual(told, [['2.0.0', 0], ['2.0.0', 24]]);
  autoUpdater.removeAllListeners('update-downloaded'); // offline from here on: only the clock
  pass(48);
  assert.deepEqual(told.map((t) => t[1]), [0, 24, 48, 72]);
});

test('"restart to update" asks the updater again after an installer that failed', () => {
  const asked = [];
  autoUpdater.quitAndInstall = () => asked.push(autoUpdater.quitAndInstallCalled);
  const updates = startUpdates({ onReady() {}, clock: { now: Date.now, setInterval: () => ({}) } });
  autoUpdater.quitAndInstallCalled = true; // left so by electron-updater after an installer that could not start
  updates.restart();
  assert.deepEqual(asked, [false]);
});

test('the installed app does not read the settings meant for tests', async (t) => {
  t.after(() => delete process.env.TEGAMI_TEST);
  process.env.TEGAMI_TEST = '1';
  assert(startUpdates({ onReady() {}, clock: { now: Date.now, setInterval: () => ({}) } }), 'TEGAMI_TEST turned updates off');
  const { testSettings } = createRequire(import.meta.url)('../test-settings.js');
  const env = { TEGAMI_TEST: '1', TEGAMI_WEB_DIR: 'somewhere' };
  assert.deepEqual(testSettings(true, env), { test: false, webDir: '' });
  assert.deepEqual(testSettings(false, env), { test: true, webDir: 'somewhere' });
  assert.deepEqual(testSettings(false, {}), { test: false, webDir: '' });
});
