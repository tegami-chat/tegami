// Marks the page as the desktop app's window, so the web app shows what the public browser version hides.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('tegamiDesktop', { desktop: true });
