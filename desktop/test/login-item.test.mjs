// "Start at login" (login-item.js) with a stand-in app that answers like Windows: the registration
// counts as on only when it is asked for with the same arguments it was made with.
import { createRequire } from 'node:module';

const { startsAtLogin, setStartsAtLogin } = createRequire(import.meta.url)('../login-item.js');

let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

let registered = null; // the arguments of the registration, or null
const app = {
  getLoginItemSettings: (options = {}) => ({ openAtLogin: registered !== null && JSON.stringify(options.args ?? []) === JSON.stringify(registered) }),
  setLoginItemSettings: ({ openAtLogin, args = [] }) => {
    registered = openAtLogin ? [...args] : null;
  },
};

check('off before anything was set', startsAtLogin(app) === false);
setStartsAtLogin(app, true);
check('on after it was turned on', startsAtLogin(app) === true);
check('registered to start hidden', JSON.stringify(registered) === '["--hidden"]');
setStartsAtLogin(app, false);
check('off after it was turned off', startsAtLogin(app) === false && registered === null);

process.exit(failures ? 1 : 0);
