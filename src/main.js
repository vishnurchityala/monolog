// The app for Mac, Windows and Ubuntu: a window around web/index.html, and server.js running behind it to keep the recordings.
const { app, BrowserWindow, Menu, desktopCapturer, dialog, protocol, session, shell, systemPreferences } = require('electron');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAC = process.platform === 'darwin', WINDOWS = process.platform === 'win32';
const HOME = 'monolog://app/';
const WEB = path.join(__dirname, 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain' };
const PRETEND = app.commandLine.hasSwitch('use-fake-device-for-media-stream'); // tests use a pretend camera

protocol.registerSchemesAsPrivileged([{ scheme: 'monolog', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
// Keep recording at full speed when another window covers this one.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
if (WINDOWS) app.setAppUserModelId('local.monolog.recorder'); // the same id as the installer's shortcut, so the taskbar keeps them together

// ---------- where the recordings live ----------
const settingsFile = () => path.join(app.getPath('userData'), 'folder.json');
let logs;
function findLogs() {
  try { logs = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).logs; } catch {}
  logs ||= path.join(app.getPath('videos'), 'LOGS');
}
// You pick where the LOGS folder goes. Pick LOGS itself, or a folder that has video logs in it, and that one is used.
async function chooseLogs() {
  const { filePaths: [picked] } = await dialog.showOpenDialog(win, { title: 'Where should your LOGS folder be?', message: 'Where should your LOGS folder be?', buttonLabel: 'Keep Logs Here', defaultPath: path.dirname(logs), properties: ['openDirectory', 'createDirectory'] });
  if (!picked) return;
  try {
    const itself = path.basename(picked) === 'LOGS' || fs.readdirSync(picked).some(f => /^Video Log .*\.(mp4|webm)$/.test(f));
    const next = itself ? picked : path.join(picked, 'LOGS');
    fs.mkdirSync(next, { recursive: true });
    fs.accessSync(next, fs.constants.W_OK);
    fs.writeFileSync(settingsFile(), JSON.stringify({ logs: next }));
    logs = next;
    const old = server;
    startServer(); // a new one, for the new folder
    stopServer(old);
  } catch { dialog.showMessageBox(win, { message: 'Monolog can’t save in that folder', detail: 'Choose a different one.' }); }
}
// The folder in words: its name, and the last places on the way to it.
function whereLogs() {
  const home = app.getPath('home'), cloud = path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs'), dir = path.dirname(logs);
  const under = (root) => dir === root || dir.startsWith(root + path.sep) ? dir.slice(root.length).split(path.sep).filter(Boolean) : null;
  const cloudy = under(cloud), way = (cloudy ? ['iCloud Drive', ...cloudy] : under(home) || under('/Volumes') || dir.split(path.sep).filter(Boolean)).slice(-2);
  return { path: logs, name: path.basename(logs), place: way.length ? `In ${way.join(' › ')}` : 'In your home folder' };
}

// ---------- server.js, which keeps the recordings ----------
// A process of its own that starts when the app opens and ends when the app does.
let server;
function startServer() {
  const token = crypto.randomUUID(); // so that only this app can ask it for your videos
  const child = fork(path.join(__dirname, 'server.js'), { env: { ...process.env, MONOLOG_LOGS: logs, MONOLOG_TOKEN: token } });
  const me = server = { child, token, stopping: false };
  me.url = new Promise((ready, fail) => {
    child.once('message', (port) => { me.ran = true; ready(`http://127.0.0.1:${port}`); });
    child.once('error', fail);
    child.once('exit', (code, signal) => fail(new Error(`server.js stopped (${signal || code})`)));
  });
  me.url.catch((e) => {
    if (me.stopping) return;
    console.error(e);
    dialog.showMessageBox(win, { type: 'error', message: 'Monolog can’t reach your logs', detail: 'Quit it and open it again. If that doesn’t help, install it again.' });
  });
  child.once('exit', () => { if (me.ran && !me.stopping) startServer(); }); // it crashed, so carry on with a new one
}
// Closing the line tells it to finish up and end. That also happens by itself if the app crashes.
function stopServer(which) {
  if (!which) return;
  which.stopping = true;
  if (which.child.connected) which.child.disconnect();
}
async function askServer(where, { headers, ...options } = {}) {
  const { url, token } = server;
  return fetch(await url + where, { ...options, headers: { ...headers, 'X-Monolog': token } });
}

// ---------- answering the page ----------
const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-cache' } });

async function answer(request) {
  const url = new URL(request.url), where = decodeURIComponent(url.pathname);
  if (request.method === 'GET') {
    if (where === '/api/folder') return json(200, whereLogs());
    if (where === '/api/choices') return json(200, choices.map(c => ({ id: c.id, name: c.name, picture: c.thumbnail.isEmpty() ? '' : c.thumbnail.toDataURL() })));
    if (where.startsWith('/api/') || where.startsWith('/LOGS/')) {
      const range = request.headers.get('Range'); // part of a video, so you can jump around in it
      return askServer(url.pathname, { headers: range ? { Range: range } : {} });
    }
    const file = path.join(WEB, where === '/' ? 'index.html' : where);
    if (!file.startsWith(WEB + path.sep) || !fs.existsSync(file)) return json(404, { error: 'not found' });
    return new Response(await fs.promises.readFile(file), { headers: { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' } });
  }
  if (request.method !== 'POST') return json(405, { error: 'not allowed' });
  if (where === '/api/pick') { picked = url.searchParams.get('id'); return json(200, { ok: true }); }
  if (where === '/api/finder') { fs.mkdirSync(logs, { recursive: true }); const problem = await shell.openPath(logs); return json(problem ? 500 : 200, { ok: !problem }); }
  if (where === '/api/folder') {
    if ((await (await askServer('/api/ping')).json()).recording) return json(409, { error: 'recording' });
    await chooseLogs();
    return json(200, whereLogs());
  }
  return askServer(url.pathname + url.search, { method: 'POST', body: await request.arrayBuffer() });
}

// ---------- camera, microphone and screen ----------
function allowCapture(s) {
  const ours = (url) => String(url).startsWith(HOME.slice(0, -1));
  // macOS asks you about each app. Windows has one switch for all desktop apps, and Ubuntu has none.
  const allowed = (kind) => {
    if (PRETEND || !(MAC || WINDOWS)) return true;
    const status = systemPreferences.getMediaAccessStatus(kind);
    return MAC ? status === 'granted' : !['denied', 'restricted'].includes(status);
  };
  const ask = (kind) => MAC && !PRETEND ? systemPreferences.askForMediaAccess(kind) : allowed(kind);
  s.setPermissionCheckHandler((_, what, origin, { mediaType }) => {
    if (!ours(origin)) return false;
    if (what === 'media') return mediaType === 'audio' ? allowed('microphone') : allowed('camera');
    return ['screen-wake-lock', 'display-capture', 'fullscreen'].includes(what);
  });
  s.setPermissionRequestHandler(async (_, what, reply, details) => {
    if (!ours(details.requestingUrl)) return reply(false);
    if (what !== 'media') return reply(['screen-wake-lock', 'display-capture', 'fullscreen'].includes(what));
    for (const type of details.mediaTypes || []) { // macOS asks you the first time
      if (!await ask(type === 'audio' ? 'microphone' : 'camera')) return reply(false);
    }
    reply(true);
  });

  // macOS 15 and later has its own picker for windows and screens. Electron's switch for it leaves out the
  // computer's sound, so ask for the same picker by its id and add the sound. The id has to be new each time.
  const [major] = process.getSystemVersion().split('.').map(Number);
  let n = 0;
  if (!MAC) {
    s.setDisplayMediaRequestHandler(async (request, reply) => {
      const video = await pickSource().catch(console.error);
      reply(video ? { video, ...(request.audioRequested && { audio: 'loopback' }) } : null);
    });
  } else if (major >= 15 && s._setDisplayMediaRequestHandler) {
    s._setDisplayMediaRequestHandler((request, reply) => reply({ video: { id: `window:-4:${-1000 - n++}`, name: '' }, ...(request.audioRequested && { audio: 'loopback' }) }), { useSystemPicker: true });
  } else {
    s.setDisplayMediaRequestHandler(async (request, reply) => {
      const [screen] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
      reply(screen ? { video: screen } : null);
    });
  }
}

// Windows and Ubuntu: our own picker (web/pick.html) for screens and windows.
let choices = [], picked;
async function pickSource() {
  const mine = win.getMediaSourceId().split(':')[1];
  const found = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 480, height: 270 } });
  if (process.env.WAYLAND_DISPLAY && process.env.XDG_SESSION_TYPE === 'wayland') return found[0]; // Ubuntu has already shown you its own picker
  choices = found.filter(c => c.id.split(':')[1] !== mine || c.id.startsWith('screen:'));
  picked = null;
  const box = new BrowserWindow({ parent: win, modal: true, width: 780, height: 560, minimizable: false, maximizable: false, show: false, title: 'Share your screen', backgroundColor: '#2c2f2e', autoHideMenuBar: true });
  box.once('ready-to-show', () => box.show());
  box.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  box.webContents.on('will-navigate', (e) => e.preventDefault());
  box.loadURL(`${HOME}pick.html`);
  await new Promise(r => box.once('closed', r));
  const choice = choices.find(c => c.id === picked);
  choices = [];
  return choice;
}

// ---------- window ----------
let win;
const downloads = new Set();
function freePath(folder, name) {
  const { name: stem, ext } = path.parse(name);
  let dest = path.join(folder, name);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(folder, `${stem} (${n})${ext}`);
  return dest;
}
const BAR = { color: '#373a39', symbolColor: '#f0f2f0', height: 37 }; // Windows and Ubuntu: the window buttons, drawn over the page's top strip
function openWindow() {
  win = new BrowserWindow({
    width: 1440, height: 880, minWidth: 1040, minHeight: 660, show: false, title: 'Monolog', backgroundColor: '#2c2f2e',
    titleBarStyle: 'hidden', ...(MAC ? { trafficLightPosition: { x: 14, y: 12 } } : { titleBarOverlay: BAR, autoHideMenuBar: true, icon: path.join(__dirname, '../packaging/icon.png') }),
    webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (e) => e.preventDefault());
  // the page says which finish it's wearing, and the window buttons match it
  if (!MAC) win.webContents.on('did-change-theme-color', (_, color) => { if (color) win.setTitleBarOverlay({ ...BAR, color, symbolColor: parseInt(color.slice(1, 3), 16) > 127 ? '#191b1a' : '#f0f2f0' }); });
  // the strip that holds the window buttons goes away in full screen, along with the buttons
  const strip = (on) => win.webContents.executeJavaScript(`document.documentElement.classList.toggle('mac', ${on})`);
  win.on('enter-full-screen', () => strip(false));
  win.on('leave-full-screen', () => strip(true));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-prevent-unload', async () => { // closing in the middle of a recording
    const choice = dialog.showMessageBoxSync(win, { message: 'You’re still recording', detail: 'Your recording will be saved to your logs before Monolog quits.', buttons: ['Keep Recording', 'Save and Quit'], defaultId: 0, cancelId: 0 });
    if (choice !== 1) return;
    await win.webContents.executeJavaScript('stopAndSave()').catch(console.error);
    await new Promise(r => setTimeout(r, 300));
    await Promise.all(downloads);
    app.quit();
  });
  win.on('closed', () => { win = null; });
  win.loadURL(HOME);
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Monolog', submenu: [
      { label: 'Choose LOGS Folder…', click: () => win?.webContents.executeJavaScript('chooseFolder()') },
      { label: MAC ? 'Open LOGS in Finder' : 'Open LOGS Folder', click: () => { fs.mkdirSync(logs, { recursive: true }); shell.openPath(logs); } },
      { type: 'separator' }, ...(MAC ? [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }] : []), { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, ...(MAC ? [{ role: 'zoom' }] : []), { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'close' }] },
  ]));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => stopServer(server));
  app.whenReady().then(() => {
    findLogs();
    startServer();
    protocol.handle('monolog', (request) => answer(request).catch(e => { console.error(e); return json(500, { error: String(e) }); }));
    allowCapture(session.defaultSession);
    // the page falls back to a download when LOGS can't be written to
    session.defaultSession.on('will-download', (_, item) => {
      item.setSavePath(freePath(app.getPath('downloads'), item.getFilename()));
      const done = new Promise(r => item.once('done', r));
      downloads.add(done);
      done.then(() => downloads.delete(done));
    });
    buildMenu();
    openWindow();
  });
}
