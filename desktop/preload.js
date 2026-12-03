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
  // Shows the AI friends screen: 'home' (the list) or 'add' (the form to add one).
  openAi: (which) => ipcRenderer.invoke('desktop:open-ai', which).catch(() => {}),
  // Tells the shell which accounts this device has ({ current: this view's account, ids: accounts with a key }).
  reportAccounts: (state) => ipcRenderer.invoke('desktop:accounts', state).catch(() => {}),
  // This account was removed from this device: the shell drops its view and its key from memory.
  accountRemoved: (id) => ipcRenderer.invoke('desktop:account-removed', id).catch(() => {}),
  // The bundle: secret keys of the open accounts live only in the shell's memory while the app runs.
  // One account was unlocked here: { accountId, pubkey, skHex }.
  secretReady: (entry) => ipcRenderer.invoke('desktop:secret-ready', entry).catch(() => {}),
  // The keys opened with the bundle at launch, for the other accounts: { [accountId]: { pubkey, skHex } }.
  secrets: (map) => ipcRenderer.invoke('desktop:secrets', map).catch(() => {}),
  // The key the shell holds for this view's account ({ pubkey, skHex }) or null. Asked once by a locked view.
  takeSecret: (accountId) => ipcRenderer.invoke('desktop:take-secret', accountId).catch(() => null),
  // Calls cb({ pubkey, skHex }) when a key for this view's account arrives later. Returns the unsubscribe function.
  onSecret: (cb) => on('desktop:secret', cb),
  // This view holds the key of the bundle: returns the keys now in memory and calls cb with the full map on each change.
  // cb({ [accountId]: { pubkey, skHex } }). Returns { unsubscribe, initial }.
  holdBundle: (cb) => {
    const off = on('desktop:bundle-map', cb);
    return ipcRenderer.invoke('desktop:bundle-holder').then(
      (initial) => ({ unsubscribe: off, initial }),
      () => ({ unsubscribe: off, initial: {} }),
    );
  },
});
