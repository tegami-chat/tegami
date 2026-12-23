// "Start at login" of this app: one place to read it and to write it.
//
// The app registers itself with --hidden (it starts in the tray). Windows answers openAtLogin only
// for the same arguments as the registration, so a read without them always says "off", and the
// person could then never turn it off. Both sides must pass the same arguments.

const ARGS = ['--hidden'];

const startsAtLogin = (app) => app.getLoginItemSettings({ args: ARGS }).openAtLogin;

const setStartsAtLogin = (app, on) => app.setLoginItemSettings({ openAtLogin: on, args: ARGS });

module.exports = { startsAtLogin, setStartsAtLogin };
