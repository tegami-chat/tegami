// The environment variables that only the tests use. The installed app does not read them: whoever can
// set the environment must not be able to swap the web app or read what the app did.

/** app.isPackaged, process.env -> { test: the tests are running, webDir: another web app to serve, or '' } */
const testSettings = (isPackaged, env) =>
  isPackaged ? { test: false, webDir: '' } : { test: !!env.TEGAMI_TEST, webDir: env.TEGAMI_WEB_DIR || '' };

module.exports = { testSettings };
