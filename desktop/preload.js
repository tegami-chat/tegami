// Marks the page as the desktop app's window, so the web app shows what the public browser version hides.
// Every account has its own view of the web app; each one gets this same preload (main.js checks every call).
const { contextBridge, ipcRenderer } = require('electron');

/** Subscribes to a channel main sends to; returns the function that unsubscribes. */
function on(channel, cb) {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('tegamiDesktop', {
  desktop: true,
  // The pairing code of the link the app itself opened for "connect in Tegami" (once), or ''.
  ownPairCode: () => ipcRenderer.invoke('desktop:own-pair-code').catch(() => ''),
  // Shows the view of this account (accounts open side by side, one view each).
  showAccount: (id) => ipcRenderer.invoke('desktop:show', id).catch(() => {}),
  // Calls cb({ [accountId]: unread count }) now and whenever a count changes. Returns the unsubscribe function.
  unreadByAccount: (cb) => {
    const off = on('desktop:unread', cb);
    ipcRenderer.invoke('desktop:unread-get').then(cb, () => {});
    return off;
  },
  // Calls cb(true or false): an AI friend is in trouble or signed out. Returns the unsubscribe function.
  aiWarning: (cb) => {
    const off = on('desktop:ai-warning', cb);
    ipcRenderer.invoke('desktop:ai-warning-get').then(cb, () => {});
    return off;
  },
  // Calls cb(true or false): the AI friends screen shows beside the rail. Returns the unsubscribe function.
  aiShown: (cb) => {
    const off = on('desktop:ai-shown', cb);
    ipcRenderer.invoke('desktop:ai-shown-get').then(cb, () => {});
    return off;
  },
  // Shows the AI friends screen: 'home' (the list) or 'add' (the form to add one).
  openAi: (which) => ipcRenderer.invoke('desktop:open-ai', which).catch(() => {}),
  // Puts the AI friends screen inside the web app's settings screen (rect: its place in CSS px), or takes it away (null).
  placeAi: (rect) => ipcRenderer.invoke('desktop:place-ai', rect).catch(() => {}),
  // Tells the shell the light or dark the person chose in the web app ('light', 'dark', or null to follow the computer).
  setTheme: (mode) => ipcRenderer.invoke('desktop:theme', mode ?? null).catch(() => {}),
  // Tells the shell which accounts this device has ({ current: this view's account, ids: accounts with a key }).
  reportAccounts: (state) => ipcRenderer.invoke('desktop:accounts', state).catch(() => {}),
  // This account was removed from this device: the shell drops its view and its key from memory.
  accountRemoved: (id) => ipcRenderer.invoke('desktop:account-removed', id).catch(() => {}),
  // This view tells the shell whether its account is locked (true) or unlocked (false).
  reportLocked: (locked) => ipcRenderer.invoke('desktop:locked', !!locked).catch(() => {}),
  // Calls cb({ [accountId]: true when that account is locked }) now and whenever one changes. Returns the unsubscribe function.
  lockedByAccount: (cb) => {
    const off = on('desktop:locked-map', cb);
    ipcRenderer.invoke('desktop:locked-get').then(cb, () => {});
    return off;
  },
});
