// Updates: the installed app asks GitHub Releases (tegami-chat/tegami) for a newer version at start
// and every few hours, downloads it in the background, and installs it when Tegami quits.
// The tray then offers "restart to update". Only the packaged app checks: `npm start` never does.
const { app } = require('electron');

const EVERY = 4 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/**
 * Tells about a version that waits for a restart at once, and then once a day while it waits (the app
 * can stay in the tray for weeks; it never restarts by itself). The updater reports the same version
 * again at every check. clock: { now, setInterval }, given by the tests.
 */
function daily(tell, clock) {
  let version;
  let told = 0;
  let watching = false;
  const again = () => {
    if (clock.now() - told < 24 * HOUR) return;
    told = clock.now();
    tell(version);
  };
  return (ready) => {
    if (watching && ready === version) return again();
    version = ready;
    told = clock.now();
    tell(version);
    if (watching) return;
    watching = true;
    // By the clock, hourly: a timer of a whole day falls behind while the PC sleeps.
    clock.setInterval(again, HOUR)?.unref?.();
  };
}

/**
 * Starts checking. onReady(version) runs once a new version is downloaded and waits for a restart,
 * and again once a day while it waits.
 * onError() runs on every error of the updater, also one from starting the installer.
 */
function startUpdates({ onReady, onError = () => {}, log = () => {}, clock = { now: Date.now, setInterval } }) {
  if (!app.isPackaged) return null;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    log(`updater unavailable: ${e?.message ?? e}`);
    return null;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (e) => {
    log(`update error: ${e?.message ?? e}`);
    onError();
  });
  const ready = daily(onReady, clock);
  autoUpdater.on('update-downloaded', (info) => ready(info?.version));
  const check = () => autoUpdater.checkForUpdates().catch((e) => log(`update check failed: ${e?.message ?? e}`));
  check();
  setInterval(check, EVERY).unref?.();
  return {
    restart: () => {
      autoUpdater.quitAndInstallCalled = false; // left true by an installer that could not start: it would be ignored
      autoUpdater.quitAndInstall();
    },
  };
}

module.exports = { startUpdates };
