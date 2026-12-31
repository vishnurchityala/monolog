// Keeps the recordings. main.js starts this as a process of its own when Monolog opens, and passes on what the page asks for.
//
// It gets the LOGS folder in MONOLOG_LOGS, and in MONOLOG_TOKEN a secret that every request has to carry, so that
// nothing else on the computer can read the videos. It answers with the port it's listening on.
//
// However Monolog ends, even in a crash, the line between the two closes. Then this finishes any recording that was
// left open, and ends too.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pipeline } = require('node:stream');

const { MONOLOG_LOGS: LOGS, MONOLOG_TOKEN: TOKEN } = process.env;
const TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm' };
const FINAL_NAME = /^[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,180}\.(mp4|webm)$/;
const PART_NAME = /^rec-[0-9]{10,16}\.(mp4|webm)\.part$/;
const STALE_AFTER = 120_000; // a .part file that has been quiet this long has nobody recording into it
const live = new Set(); // the .part files being recorded into

// ---------- files ----------
function freePath(name) {
  const { name: stem, ext } = path.parse(name);
  let dest = path.join(LOGS, name);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(LOGS, `${stem} (${n})${ext}`);
  return dest;
}
function startOf(file) {
  const fd = fs.openSync(file), head = Buffer.alloc(1 << 16);
  try { return head.subarray(0, fs.readSync(fd, head)); } finally { fs.closeSync(fd); }
}
// Turn what a crash or a quit left behind into a normal log.
function recover(part) {
  const src = path.join(LOGS, part), { size, mtime } = fs.statSync(src);
  if (!size) return;
  if (part.endsWith('.mp4.part') && !startOf(src).includes('moof')) return fs.unlinkSync(src); // stopped before any picture was written
  const day = [mtime.getFullYear(), mtime.getMonth() + 1, mtime.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  fs.renameSync(src, freePath(`Video Log ${day} - Recovered.${part.match(PART_NAME)[1]}`));
}
function listLogs() {
  if (!fs.existsSync(LOGS)) return []; // it is made when you record something
  for (const f of fs.readdirSync(LOGS)) if (PART_NAME.test(f) && !live.has(f) && Date.now() - fs.statSync(path.join(LOGS, f)).mtimeMs > STALE_AFTER) recover(f);
  const found = fs.readdirSync(LOGS).filter(f => FINAL_NAME.test(f)).map(name => { const st = fs.statSync(path.join(LOGS, name)); return { name, size: st.size, mtime: Math.floor(st.mtimeMs) }; });
  return found.sort((a, b) => b.mtime - a.mtime);
}

// ---------- answering main.js ----------
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
}

function sendVideo(res, name, range) {
  const file = path.join(LOGS, name), st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) return json(res, 404, { error: 'not found' });
  const { size } = st, headers = { 'Content-Type': TYPES[path.extname(name)], 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
  if (m) { // part of a video, so you can jump around in it
    if (m[1]) { start = +m[1]; end = Math.min(m[2] ? +m[2] : end, end); } else start = Math.max(size - +m[2], 0);
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }).end();
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
  if (!size) return res.end();
  pipeline(fs.createReadStream(file, { start, end }), res, () => {}); // the page drops these whenever you seek
}

async function answer(req, res) {
  if (req.headers['x-monolog'] !== TOKEN) return json(res, 403, { error: 'not allowed' });
  const url = new URL(req.url, 'http://localhost'), where = decodeURIComponent(url.pathname);
  if (req.method === 'GET') {
    if (where === '/api/ping') return json(res, 200, { ok: true, recording: live.size > 0 });
    if (where === '/api/logs') return json(res, 200, { logs: listLogs() });
    const name = where.startsWith('/LOGS/') ? where.slice(6) : '';
    return FINAL_NAME.test(name) ? sendVideo(res, name, req.headers.range) : json(res, 404, { error: 'not found' });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'not allowed' });
  const pieces = [];
  for await (const piece of req) pieces.push(piece);

  const part = url.searchParams.get('part') || '', src = path.join(LOGS, part);
  if (!PART_NAME.test(part)) return json(res, 403, { error: 'not allowed' });
  if (where === '/api/chunk') { // an empty one still says that somebody is recording
    live.add(part);
    fs.mkdirSync(LOGS, { recursive: true });
    fs.appendFileSync(src, Buffer.concat(pieces));
    fs.utimesSync(src, new Date(), new Date());
    return json(res, 200, { ok: true });
  }
  if (where === '/api/finish') {
    const name = url.searchParams.get('name') || '';
    if (!FINAL_NAME.test(name)) return json(res, 400, { error: 'bad name' });
    if (!fs.existsSync(src)) return json(res, 404, { error: 'nothing recorded' });
    const dest = freePath(name);
    fs.renameSync(src, dest);
    live.delete(part);
    return json(res, 200, { ok: true, name: path.basename(dest) });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- starting and ending with the app ----------
process.on('SIGINT', () => {}); // Ctrl+C in the terminal is for the app, which then closes the line
process.on('disconnect', () => {
  for (const part of live) try { recover(part); } catch (e) { console.error(e); }
  process.exit();
});
const server = http.createServer((req, res) => answer(req, res).catch((e) => {
  console.error(e);
  if (res.headersSent) res.destroy(); else json(res, 500, { error: String(e) });
}));
server.listen(0, '127.0.0.1', () => process.send(server.address().port)); // any free port
