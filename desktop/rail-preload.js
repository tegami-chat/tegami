// What the left rail may ask the app (main.js checks every call again).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tegamiRail', {
  select: (which) => ipcRenderer.invoke('rail:select', which),
  onState: (cb) => {
    ipcRenderer.on('rail:state', (_e, state) => cb(state));
    return ipcRenderer.invoke('rail:state').then(cb, () => {});
  },
});
