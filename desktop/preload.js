// Marks the page as the desktop app's window, so the web app shows what the public browser version hides.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tegamiDesktop', {
  desktop: true,
  // The pairing code of the link the app itself opened for "connect in Tegami" (once), or ''.
  ownPairCode: () => ipcRenderer.invoke('desktop:own-pair-code').catch(() => ''),
});
