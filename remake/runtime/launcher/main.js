const {app, BrowserWindow, Menu, dialog, ipcMain, screen} = require('electron');
const {spawn} = require('node:child_process');
const {mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {windowTitle, titleBarHeight} = require('./package.json');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const reservedTitleBar = isMac ? titleBarHeight : 0;

const port = 48767;
const origin = `http://127.0.0.1:${port}`;
const profile = path.resolve(app.commandLine.getSwitchValue('user-data-dir') ||
  path.join(app.getPath('appData'), 'SeventhSeal'));
mkdirSync(profile, {recursive: true});
app.setPath('userData', profile);
const windowModeConfig = path.join(profile, 'window_mode.json');

let server;
let gameWindow;
let quitting = false;
let windowedMode = true;

function readWindowedMode() {
  try {
    const data = JSON.parse(readFileSync(windowModeConfig, 'utf8'));
    if (typeof data?.windowed === 'boolean') return data.windowed;
  } catch {}
  return true;
}

function writeWindowedMode(windowed) {
  try {
    writeFileSync(windowModeConfig, JSON.stringify({windowed: Boolean(windowed)}) + '\n', 'utf8');
  } catch (error) {
    console.error(error);
  }
}

function fail(error) {
  console.error(error);
  dialog.showErrorBox('第七封印启动失败', error.message);
  app.quit();
}

function focusGameWindow() {
  if (!gameWindow || quitting) return;
  if (gameWindow.isMinimized()) gameWindow.restore();
  if (!gameWindow.isVisible()) return;
  if (isMac) app.focus({steal: true});
  gameWindow.focus();
  gameWindow.webContents.focus();
}

function startServer() {
  const runtime = path.join(process.resourcesPath, 'runtime');
  const python = isWin
    ? path.join(process.resourcesPath, 'python', 'python.exe')
    : path.join(process.resourcesPath, 'python', 'bin', 'python3.12');
  const child = spawn(python, ['-I', '-B', path.join(runtime, 'serve.py'),
    '--port', String(port), '--save-dir', path.join(profile, 'saves'),
    '--save-config', path.join(profile, 'save_location.json'), '--exit-on-stdin-close'], {
    cwd: runtime,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server = child;
  child.stdin.on('error', () => child.kill());

  return new Promise((resolve, reject) => {
    let stderr = '';
    let ready = false;
    const timeout = setTimeout(() => reject(new Error('本地游戏服务启动超时。')), 12000);
    const lines = readline.createInterface({input: child.stdout});
    lines.on('line', line => {
      if (line !== `Seventh Seal runtime: ${origin}/`) return;
      clearTimeout(timeout);
      ready = true;
      resolve();
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
    child.once('error', error => {
      clearTimeout(timeout);
      if (!child.pid) server = undefined;
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      server = undefined;
      if (quitting) return app.quit();
      const message = stderr.includes('Address already in use') || stderr.includes('10048')
        ? `本地端口 ${port} 已被占用，请关闭占用该端口的程序后重试。`
        : `本地游戏服务已退出（${code ?? signal}）。\n${stderr.trim()}`;
      const error = new Error(message);
      if (ready) fail(error);
      else reject(error);
    });
  });
}

async function start() {
  const iconPath = path.join(process.resourcesPath, 'runtime', 'web', 'desktop-icon.png');
  app.dock?.setIcon(iconPath);
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {label: '第七封印', submenu: [{role: 'quit', label: '退出第七封印'}]},
      {label: '显示', submenu: [{role: 'togglefullscreen', label: '切换全屏', accelerator: 'Command+Control+F'}]},
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  windowedMode = readWindowedMode();
  await startServer();
  const {width, height} = screen.getPrimaryDisplay().workAreaSize;
  gameWindow = new BrowserWindow({
    width: Math.min(1280, width), height: Math.min(960 + reservedTitleBar, height),
    minWidth: 480, minHeight: 360 + reservedTitleBar, show: false,
    title: windowTitle,
    icon: isWin ? path.join(process.resourcesPath, 'SeventhSeal.ico') : iconPath,
    ...(isMac ? {titleBarStyle: 'hiddenInset'} : {autoHideMenuBar: true}),
    backgroundColor: '#000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  const frameHeight = gameWindow.getSize()[1] - gameWindow.getContentSize()[1];
  const size = Math.floor(Math.min(320, width / 4, (height - frameHeight - reservedTitleBar) / 3));
  gameWindow.setContentSize(size * 4, size * 3 + reservedTitleBar);
  gameWindow.center();
  const contents = gameWindow.webContents;
  const updateFullscreen = enabled => {
    contents.executeJavaScript(`document.documentElement.toggleAttribute('data-native-fullscreen', ${enabled})`)
      .catch(console.error);
  };
  gameWindow.on('enter-full-screen', () => updateFullscreen(true));
  gameWindow.on('leave-full-screen', () => updateFullscreen(false));
  contents.on('did-finish-load', () => {
    if (gameWindow && !gameWindow.isDestroyed()) updateFullscreen(gameWindow.isFullScreen());
  });
  contents.setWindowOpenHandler(() => ({action: 'deny'}));
  contents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  contents.on('before-input-event', (event, input) => {
    if (input.key !== 'F11') return;
    event.preventDefault();
    if (input.type === 'keyDown' && !input.isAutoRepeat) gameWindow.setFullScreen(!gameWindow.isFullScreen());
  });
  gameWindow.once('closed', () => { gameWindow = undefined; });
  await gameWindow.loadURL(origin);
  gameWindow?.show();
  if (!windowedMode && gameWindow && !gameWindow.isDestroyed()) {
    gameWindow.setFullScreen(true);
  }
  focusGameWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusGameWindow);
  ipcMain.handle('get-windowed-mode', () => windowedMode);
  ipcMain.handle('set-windowed-mode', (_event, enabled) => {
    windowedMode = Boolean(enabled);
    writeWindowedMode(windowedMode);
    if (gameWindow && !gameWindow.isDestroyed()) {
      const wantFullscreen = !windowedMode;
      if (gameWindow.isFullScreen() !== wantFullscreen) gameWindow.setFullScreen(wantFullscreen);
      focusGameWindow();
    }
    return windowedMode;
  });
  ipcMain.handle('quit-game', () => {
    setImmediate(() => app.quit());
  });
  ipcMain.handle('pick-save-dir', async (_event, currentPath) => {
    const defaultPath = typeof currentPath === 'string' && currentPath.trim()
      ? currentPath.trim()
      : path.join(profile, 'saves');
    const result = await dialog.showOpenDialog(gameWindow, {
      title: '选择存档位置',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    focusGameWindow();
    if (result.canceled || !result.filePaths.length) return {cancelled: true, path: null};
    return {cancelled: false, path: result.filePaths[0]};
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!server) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const child = server;
    child.stdin.end();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.once('close', () => clearTimeout(timeout));
  });
  app.whenReady().then(start).catch(fail);
}
