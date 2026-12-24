// Ending the app: the AI gateways stop first, then the app quits, or the new version is installed.
//
// electron-updater's quitAndInstall() starts the installer before it quits the app, so calling it
// with the gateways still running lets the installer meet them. They are stopped before it is called.
//
// This file does not need Electron: everything it acts on is given by the caller (main.js), so it
// is tested with stand-ins.

/**
 * gateways() -> the Gateways, or null before they are set up. quit() ends the app (app.quit).
 * install() starts the installer of the new version. setQuitting(bool) tells the windows whether
 * closing them ends the app. resume() starts the AI friends again after an install that failed.
 */
function makeQuit({ gateways, quit, install, setQuitting, resume }) {
  let stopping = null; // one stop of all gateways, shared by everyone who waits for it
  let stopped = false;
  let quitWaiting = false;
  let restarting = null;
  let installing = false;

  function stopOnce() {
    stopping ??= Promise.resolve(gateways()?.stopAll())
      .catch(() => {}) // a gateway that cannot be stopped must not keep the app open
      .then(() => {
        stopped = true;
      });
    return stopping;
  }

  /** For app 'before-quit': holds every quit back until the gateways have stopped, then quits. */
  function beforeQuit(e) {
    if (stopped || !gateways()) return;
    e.preventDefault();
    if (quitWaiting) return;
    quitWaiting = true;
    void stopOnce().then(() => {
      quitWaiting = false;
      quit();
    });
  }

  /** "Restart to update". Asked again while it runs, it installs once. */
  function restart() {
    if (restarting) return restarting;
    setQuitting(true);
    restarting = stopOnce().then(() => {
      installing = true;
      try {
        install();
      } catch {
        installFailed();
      }
    });
    return restarting;
  }

  /** The installer did not start: the app stays, as it was before "restart to update". */
  function installFailed() {
    if (!installing) return; // an error of a check or a download: nothing was stopped for it
    installing = false;
    restarting = null;
    stopping = null;
    stopped = false;
    setQuitting(false);
    resume();
  }

  return { beforeQuit, restart, installFailed };
}

module.exports = { makeQuit };
