// Updates: the installed app asks GitHub Releases (tegami-chat/tegami) for a newer version at start
// and every few hours, downloads it in the background, and installs it when Tegami quits.
// The tray then offers "restart to update". Only the packaged app checks: `npm start` never does.
const { app } = require('electron');

const EVERY = 4 * 60 * 60 * 1000;

/**
 * Starts checking. onReady(version) runs once a new version is downloaded and waits for a restart.
 * onError() runs on every error of the updater, also one from starting the installer.
 */
function startUpdates({ onReady, onError = () => {}, log = () => {} }) {
  if (!app.isPackaged || process.env.TEGAMI_TEST) return null;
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
  autoUpdater.on('update-downloaded', (info) => onReady(info?.version));
  const check = () => autoUpdater.checkForUpdates().catch((e) => log(`update check failed: ${e?.message ?? e}`));
  check();
  setInterval(check, EVERY).unref?.();
  return { restart: () => autoUpdater.quitAndInstall() };
}

module.exports = { startUpdates };
