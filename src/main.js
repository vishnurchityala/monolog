// The app for Mac, Windows and Ubuntu: a window around web/index.html, plus what server.py does when you use it in a browser.
const { app, BrowserWindow, Menu, desktopCapturer, dialog, protocol, session, shell, systemPreferences } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const MAC = process.platform === 'darwin', WINDOWS = process.platform === 'win32';
const HOME = 'monolog://app/';
const WEB = path.join(__dirname, 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain', '.mp4': 'video/mp4', '.webm': 'video/webm' };
const FINAL_NAME = /^[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,180}\.(mp4|webm)$/;
const PART_NAME = /^rec-[0-9]{10,16}\.(mp4|webm)\.part$/;
const STALE_AFTER = 120_000; // a .part file that has been quiet this long has nobody recording into it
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
  } catch { dialog.showMessageBox(win, { message: 'Monolog can’t save in that folder', detail: 'Choose a different one.' }); }
}
// The folder in words: its name, and the last places on the way to it.
function whereLogs() {
  const home = app.getPath('home'), cloud = path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs'), dir = path.dirname(logs);
  const under = (root) => dir === root || dir.startsWith(root + path.sep) ? dir.slice(root.length).split(path.sep).filter(Boolean) : null;
  const cloudy = under(cloud), way = (cloudy ? ['iCloud Drive', ...cloudy] : under(home) || under('/Volumes') || dir.split(path.sep).filter(Boolean)).slice(-2);
  return { path: logs, name: path.basename(logs), place: way.length ? `In ${way.join(' › ')}` : 'In your home folder' };
}

function freePath(name, folder = logs) {
  const { name: stem, ext } = path.parse(name);
  let dest = path.join(folder, name);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(folder, `${stem} (${n})${ext}`);
  return dest;
}

// Turn what a crash or a quit left behind into a normal log.
const live = new Set(), downloads = new Set();
function startOf(file) {
  const fd = fs.openSync(file), head = Buffer.alloc(1 << 16);
  try { return head.subarray(0, fs.readSync(fd, head)); } finally { fs.closeSync(fd); }
}
function recover(part) {
  const src = path.join(logs, part), { size, mtime } = fs.statSync(src);
  if (!size) return;
  if (part.endsWith('.mp4.part') && !startOf(src).includes('moof')) return fs.unlinkSync(src); // stopped before any picture was written
  const day = [mtime.getFullYear(), mtime.getMonth() + 1, mtime.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  fs.renameSync(src, freePath(`Video Log ${day} - Recovered.${part.match(PART_NAME)[1]}`));
}

// ---------- answering the page ----------
const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-cache' } });

function sendFile(file, range) {
  let size;
  try { const st = fs.statSync(file); if (!st.isFile()) throw 0; size = st.size; } catch { return new Response('Not found', { status: 404 }); }
  const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
  if (m) { // part of a video, so you can jump around in it
    if (m[1]) { start = +m[1]; end = Math.min(m[2] ? +m[2] : end, end); } else start = Math.max(size - +m[2], 0);
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  return new Response(size ? Readable.toWeb(fs.createReadStream(file, { start, end })) : null, { status, headers });
}

async function answer(request) {
  const url = new URL(request.url), where = decodeURIComponent(url.pathname);
  if (request.method === 'GET') {
    if (where === '/api/ping') return json(200, { ok: true });
    if (where === '/api/folder') return json(200, whereLogs());
    if (where === '/api/choices') return json(200, choices.map(c => ({ id: c.id, name: c.name, picture: c.thumbnail.isEmpty() ? '' : c.thumbnail.toDataURL() })));
    if (where === '/api/logs') {
      if (!fs.existsSync(logs)) return json(200, { logs: [] }); // it is made when you record something
      for (const f of fs.readdirSync(logs)) if (PART_NAME.test(f) && !live.has(f) && Date.now() - fs.statSync(path.join(logs, f)).mtimeMs > STALE_AFTER) recover(f);
      const found = fs.readdirSync(logs).filter(f => FINAL_NAME.test(f)).map(name => { const st = fs.statSync(path.join(logs, name)); return { name, size: st.size, mtime: Math.floor(st.mtimeMs) }; });
      return json(200, { logs: found.sort((a, b) => b.mtime - a.mtime) });
    }
    const inLogs = where.startsWith('/LOGS/'), root = inLogs ? logs : WEB;
    const file = path.join(root, inLogs ? where.slice(6) : where === '/' ? 'index.html' : where);
    return file.startsWith(root + path.sep) ? sendFile(file, request.headers.get('Range')) : json(403, { error: 'not allowed' });
  }
  if (request.method !== 'POST') return json(405, { error: 'not allowed' });
  if (where === '/api/pick') { picked = url.searchParams.get('id'); return json(200, { ok: true }); }
  if (where === '/api/finder') { fs.mkdirSync(logs, { recursive: true }); const problem = await shell.openPath(logs); return json(problem ? 500 : 200, { ok: !problem }); }
  if (where === '/api/folder') {
    if (live.size) return json(409, { error: 'recording' });
    await chooseLogs();
    return json(200, whereLogs());
  }
  const part = url.searchParams.get('part') || '';
  if (!PART_NAME.test(part)) return json(403, { error: 'not allowed' });
  const src = path.join(logs, part);
  if (where === '/api/chunk') {
    live.add(part);
    fs.mkdirSync(logs, { recursive: true });
    await fs.promises.appendFile(src, Buffer.from(await request.arrayBuffer()));
    await fs.promises.utimes(src, new Date(), new Date());
    return json(200, { ok: true });
  }
  if (where === '/api/finish') {
    const name = url.searchParams.get('name') || '';
    if (!FINAL_NAME.test(name)) return json(400, { error: 'bad name' });
    if (!fs.existsSync(src)) return json(404, { error: 'nothing recorded' });
    const dest = freePath(name);
    fs.renameSync(src, dest);
    live.delete(part);
    return json(200, { ok: true, name: path.basename(dest) });
  }
  return json(404, { error: 'not found' });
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
  app.on('will-quit', () => { for (const part of live) try { recover(part); } catch {} });
  app.whenReady().then(() => {
    findLogs();
    protocol.handle('monolog', (request) => answer(request).catch(e => { console.error(e); return json(500, { error: String(e) }); }));
    allowCapture(session.defaultSession);
    // the page falls back to a download when LOGS can't be written to
    session.defaultSession.on('will-download', (_, item) => {
      item.setSavePath(freePath(item.getFilename(), app.getPath('downloads')));
      const done = new Promise(r => item.once('done', r));
      downloads.add(done);
      done.then(() => downloads.delete(done));
    });
    buildMenu();
    openWindow();
  });
}
