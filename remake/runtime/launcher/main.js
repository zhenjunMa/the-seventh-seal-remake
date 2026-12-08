const {app, BrowserWindow, Menu, dialog, screen} = require('electron');
const {spawn} = require('node:child_process');
const {mkdirSync} = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {windowTitle, titleBarHeight} = require('./package.json');

const port = 48767;
const origin = `http://127.0.0.1:${port}`;
const profile = path.resolve(app.commandLine.getSwitchValue('user-data-dir') ||
  path.join(app.getPath('appData'), 'SeventhSeal'));
mkdirSync(profile, {recursive: true});
app.setPath('userData', profile);

let server;
let gameWindow;
let quitting = false;

function fail(error) {
  console.error(error);
  dialog.showErrorBox('第七封印启动失败', error.message);
  app.quit();
}

function focusGameWindow() {
  if (!gameWindow || quitting) return;
  if (gameWindow.isMinimized()) gameWindow.restore();
  if (!gameWindow.isVisible()) return;
  app.focus({steal: true});
  gameWindow.focus();
  gameWindow.webContents.focus();
}

function startServer() {
  const runtime = path.join(process.resourcesPath, 'runtime');
  const python = path.join(process.resourcesPath, 'python', 'bin', 'python3.12');
  const child = spawn(python, ['-I', '-B', path.join(runtime, 'serve.py'),
    '--port', String(port), '--save-dir', path.join(profile, 'saves'), '--exit-on-stdin-close'], {
    cwd: runtime,
    stdio: ['pipe', 'pipe', 'pipe'],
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
      const message = stderr.includes('Address already in use')
        ? `本地端口 ${port} 已被占用，请关闭占用该端口的程序后重试。`
        : `本地游戏服务已退出（${code ?? signal}）。\n${stderr.trim()}`;
      const error = new Error(message);
      if (ready) fail(error);
      else reject(error);
    });
  });
}

async function start() {
  app.dock.setIcon(path.join(process.resourcesPath, 'runtime', 'web', 'desktop-icon.png'));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label: '第七封印', submenu: [{role: 'quit', label: '退出第七封印'}]},
    {label: '显示', submenu: [{role: 'togglefullscreen', label: '切换全屏', accelerator: 'Command+Control+F'}]},
  ]));
  await startServer();
  const {width, height} = screen.getPrimaryDisplay().workAreaSize;
  gameWindow = new BrowserWindow({
    width: Math.min(1280, width), height: Math.min(960 + titleBarHeight, height),
    minWidth: 480, minHeight: 360 + titleBarHeight, show: false,
    title: windowTitle, titleBarStyle: 'hiddenInset', backgroundColor: '#000000',
    webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true},
  });
  const frameHeight = gameWindow.getSize()[1] - gameWindow.getContentSize()[1];
  const size = Math.floor(Math.min(320, width / 4, (height - frameHeight - titleBarHeight) / 3));
  gameWindow.setContentSize(size * 4, size * 3 + titleBarHeight);
  gameWindow.center();
  const contents = gameWindow.webContents;
  const updateFullscreen = enabled => {
    contents.executeJavaScript(`document.documentElement.toggleAttribute('data-native-fullscreen', ${enabled})`)
      .catch(console.error);
  };
  gameWindow.on('enter-full-screen', () => updateFullscreen(true));
  gameWindow.on('leave-full-screen', () => updateFullscreen(false));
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
  focusGameWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusGameWindow);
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
