const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('seventhSealDesktop', {
  pickSaveDir: currentPath => ipcRenderer.invoke('pick-save-dir', currentPath),
});
