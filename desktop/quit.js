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
 * closing them ends the app. resume(ids) starts again, after an install that failed, the AI friends
 * that were running before the stop.
 *
 * An installer can fail in two ways. It says nothing and the app is never asked to quit: after
 * installLimit ms the app is put back as it was. Or its error comes after install() returned, and the
 * updater asks the app to quit anyway (electron-updater on Windows): that one quit is turned down,
 * for refuseFor ms only.
 */
function makeQuit({ gateways, quit, install, setQuitting, resume, installLimit = 30_000, refuseFor = 1_000 }) {
  let stopping = null; // one stop of all gateways, shared by everyone who waits for it
  let stopped = false;
  let quitWaiting = false;
  let restarting = null;
  let installing = false;
  let running = []; // what the stop ended
  let calling = false; // inside install()
  let watchdog = null;
  let refuseUntil = 0;

  function stopOnce() {
    if (stopping) return stopping;
    running = gateways()?.wanted() ?? [];
    stopping = Promise.resolve(gateways()?.stopAll())
      .catch(() => {}) // a gateway that cannot be stopped must not keep the app open
      .then(() => {
        stopped = true;
      });
    return stopping;
  }

  /** For app 'before-quit': holds every quit back until the gateways have stopped, then quits. */
  function beforeQuit(e) {
    if (Date.now() < refuseUntil) {
      refuseUntil = 0;
      e.preventDefault();
      return;
    }
    if (stopped || !gateways()) {
      clearTimeout(watchdog); // this quit goes through: ending may take long, and nothing is to be started again
      return;
    }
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
      watchdog = setTimeout(restore, installLimit);
      watchdog.unref?.();
      calling = true;
      try {
        install();
      } catch {
        restore();
      } finally {
        calling = false;
      }
    });
    return restarting;
  }

  /** The updater reported an error. */
  function installFailed() {
    if (!installing) return; // an error of a check or a download: nothing was stopped for it
    // Reported from inside install(), no quit follows; reported later, one does.
    if (!calling) refuseUntil = Date.now() + refuseFor;
    restore();
  }

  /** The installer did not start: the app stays, as it was before "restart to update". */
  function restore() {
    if (!installing) return;
    clearTimeout(watchdog);
    installing = false;
    restarting = null;
    stopping = null;
    stopped = false;
    setQuitting(false);
    resume(running);
  }

  return { beforeQuit, restart, installFailed };
}

module.exports = { makeQuit };
