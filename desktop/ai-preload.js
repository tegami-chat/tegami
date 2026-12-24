// What the AI friends screen may ask the app (ai-main.js checks every call again).
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (arg) => ipcRenderer.invoke(channel, arg);

contextBridge.exposeInMainWorld('tegamiAi', {
  discover: call('ai:discover'),
  friends: call('ai:friends'),
  create: call('ai:create'),
  choose: call('ai:choose'),
  start: call('ai:start'),
  stop: call('ai:stop'),
  autostart: call('ai:autostart'),
  detail: call('ai:detail'),
  instructions: call('ai:instructions'),
  settings: call('ai:settings'),
  connect: call('ai:connect'),
  tryOnce: call('ai:try'),
  login: call('ai:login'),
  install: call('ai:install'),
  remove: call('ai:remove'),
  qr: call('ai:qr'),
  account: call('ai:account'),
  rename: call('ai:rename'),
  picture: call('ai:picture'),
  choosePicture: call('ai:picture-choose'),
  resetPicture: call('ai:picture-reset'),
  oldTasks: call('ai:oldtasks'),
  removeOldTasks: call('ai:oldtasks-remove'),
  // Back to the chats; and the shell asking this screen to open the form to add one ('add').
  back: () => ipcRenderer.invoke('ai:back').catch(() => {}),
  // Whether the account rail shows to the left of this screen (then the screen has no way back of its own).
  onRail: (cb) => {
    ipcRenderer.on('ai:rail', (_e, beside) => cb(!!beside));
    ipcRenderer.invoke('ai:rail-get').then((b) => cb(!!b), () => {});
  },
  onShow: (cb) => ipcRenderer.on('ai:show', (_e, which) => cb(which)),
  // Whether someone can see this screen right now.
  onSeen: (cb) => {
    ipcRenderer.on('ai:seen', (_e, on) => cb(!!on));
    ipcRenderer.invoke('ai:seen-get').then((on) => cb(!!on), () => {});
  },
});
