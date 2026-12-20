const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('seventhSealDesktop', {
  pickSaveDir: currentPath => ipcRenderer.invoke('pick-save-dir', currentPath),
  getWindowedMode: () => ipcRenderer.invoke('get-windowed-mode'),
  setWindowedMode: windowed => ipcRenderer.invoke('set-windowed-mode', Boolean(windowed)),
  quitGame: () => ipcRenderer.invoke('quit-game'),
});
