import express from 'express';
import { DatabaseSync } from 'node:sqlite'; // built into Node 22.13+, no native install needed
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
// Media folder: `npm start -- /path/to/videos`, or MEDIA_DIR env var, or ~/Videos
const MEDIA_DIR = path.resolve(process.argv[2] || process.env.MEDIA_DIR || path.join(os.homedir(), 'Videos'));
// Bundled binaries (work on macOS/Windows/Linux); fall back to anything on PATH
const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || ffprobeStatic?.path || 'ffprobe';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(here, '../data'));
const PORT = process.env.PORT || 3000;
const THUMBS = path.join(DATA_DIR, 'thumbs');
const SPRITES = path.join(DATA_DIR, 'sprites');
const MARKS = path.join(DATA_DIR, 'marks');
fs.mkdirSync(MARKS, { recursive: true });
const PHOTOS = path.join(DATA_DIR, 'performers');
fs.mkdirSync(PHOTOS, { recursive: true });
fs.mkdirSync(THUMBS, { recursive: true });
fs.mkdirSync(SPRITES, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'library.db'));
db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -65536; PRAGMA mmap_size = 268435456; PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS scan_runs(id INTEGER PRIMARY KEY, started INTEGER, finished INTEGER, trigger TEXT, found INTEGER, added INTEGER, repaired INTEGER, gone INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS videos(id INTEGER PRIMARY KEY, path TEXT UNIQUE, title TEXT, size INTEGER,
  duration REAL DEFAULT 0, added INTEGER, favorite INTEGER DEFAULT 0, missing INTEGER DEFAULT 0, last_played INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS marks(id INTEGER PRIMARY KEY AUTOINCREMENT, video_id INTEGER, secs REAL, label TEXT DEFAULT '', created INTEGER);
CREATE INDEX IF NOT EXISTS marks_video ON marks(video_id);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tags(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS video_tags(video_id INTEGER, tag_id INTEGER, PRIMARY KEY(video_id, tag_id));
CREATE TABLE IF NOT EXISTS performers(id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS video_performers(video_id INTEGER, performer_id INTEGER, PRIMARY KEY(video_id, performer_id));
CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, ts INTEGER, event TEXT, ok INTEGER, ip TEXT, ua TEXT, net TEXT, place TEXT DEFAULT '', detail TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);
CREATE TABLE IF NOT EXISTS playlists(id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE IF NOT EXISTS playlist_videos(playlist_id INTEGER, video_id INTEGER, pos INTEGER, PRIMARY KEY(playlist_id, video_id));
`);
// Mark ids must never be reused (a reused id showed another video's old snapshot). Older databases used plain INTEGER PRIMARY KEY:
// rebuild the table with AUTOINCREMENT, start numbering above every snapshot file already on disk, and drop orphaned snapshots.
try {
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name='marks'").get()?.sql || '';
  if (!/AUTOINCREMENT/i.test(ddl)) {
    db.exec('BEGIN');
    db.exec("CREATE TABLE marks_new(id INTEGER PRIMARY KEY AUTOINCREMENT, video_id INTEGER, secs REAL, label TEXT DEFAULT '', created INTEGER)");
    db.exec('INSERT INTO marks_new(id,video_id,secs,label,created) SELECT id,video_id,secs,label,created FROM marks');
    db.exec('DROP TABLE marks; ALTER TABLE marks_new RENAME TO marks; CREATE INDEX IF NOT EXISTS marks_video ON marks(video_id)');
    db.exec('COMMIT');
  }
  fs.mkdirSync(MARKS, { recursive: true });
  const live = new Set(db.prepare('SELECT id FROM marks').all().map((r) => r.id));
  let top = 0;
  for (const f of fs.readdirSync(MARKS)) {
    const n = parseInt(f, 10);
    if (!Number.isFinite(n)) continue;
    top = Math.max(top, n);
    if (!live.has(n)) fs.rmSync(path.join(MARKS, f), { force: true }); // snapshot of a mark that no longer exists
  }
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='marks'").get();
  const want = Math.max(top, seq?.seq || 0, ...live);
  if (seq) { if (seq.seq < want) db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='marks'").run(want); }
  else if (want) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('marks',?)").run(want);
} catch (e) { try { db.exec('ROLLBACK'); } catch { /* no transaction open */ } console.error('marks migration skipped:', e.message); }

for (const col of ['thumb_at INTEGER DEFAULT 0', 'thumb_custom INTEGER DEFAULT 0', 'width INTEGER DEFAULT 0', 'height INTEGER DEFAULT 0', "description TEXT DEFAULT ''", 'plays INTEGER DEFAULT 0', "vr TEXT DEFAULT ''"]) {
  try { db.exec(`ALTER TABLE videos ADD COLUMN ${col}`); } catch { /* already there */ }
}
try { db.exec('ALTER TABLE performers ADD COLUMN photo_at INTEGER DEFAULT 0'); } catch { /* already there */ }

// ---------- scanning ----------
const EXT = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov', '.avi', '.wmv', '.flv', '.mpg', '.mpeg', '.3gp', '.ogv', '.m2ts', '.mts']);
const SKIP_DIRS = new Set(['@eaDir', '$RECYCLE.BIN', 'System Volume Information', '#recycle', 'lost+found']);
let scan = { running: false, phase: 'looking', found: 0, done: 0 };
let rescanRequested = false;
const failedProbes = new Set(); // videos ffprobe couldn't read: not retried on every scan, only by the manual Fix button
const failedThumbs = new Set();
const CANCELLED = new Error('Cancelled'); // thrown to unwind a scan the user stopped

// Walks every subfolder, however deep. Symlinked folders are followed (once each, so loops can't hang it),
// folders that can't be read are remembered in `skipped`, and the walk never blocks the server.
async function walk(root, seen, skipped, onFile) {
  const visit = async (dir) => {
    let real;
    try { real = await fsp.realpath(dir); } catch { skipped.push(dir); return; }
    if (seen.has(real)) return;
    seen.add(real);
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { skipped.push(dir); return; }
    for (const e of list) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const p = path.join(dir, e.name);
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try { const st = await fsp.stat(p); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } // broken link
      }
      if (isDir) await visit(p);
      else if (isFile && EXT.has(path.extname(e.name).toLowerCase())) onFile(p);
    }
  };
  await visit(root);
}

function addTag(id, name) {
  name = String(name || '').replace(/,/g, ' ').trim().toLowerCase();
  if (!name) return;
  db.prepare('INSERT OR IGNORE INTO tags(name) VALUES(?)').run(name);
  db.prepare('INSERT OR IGNORE INTO video_tags SELECT ?, id FROM tags WHERE name=?').run(id, name);
}

async function probe(f) { // duration + display resolution (rotation-aware)
  let w = 0, h = 0, dur = 0;
  try {
    const { stdout } = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f], { timeout: 120000, maxBuffer: 8 << 20 });
    const j = JSON.parse(stdout), st = (j.streams || []).find((x) => x.codec_type === 'video') || {};
    w = st.width || 0; h = st.height || 0;
    const rot = Math.abs(Number(st.tags?.rotate ?? st.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0));
    if (rot === 90 || rot === 270) [w, h] = [h, w];
    // containers (mkv/webm/ts) often carry no format duration: fall back to the stream's, then to its tag
    const tagDur = (t) => { const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(t?.DURATION || t?.duration || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0; };
    dur = parseFloat(j.format?.duration) || parseFloat(st.duration) || tagDur(st.tags) || tagDur(j.format?.tags) || 0;
  } catch { /* fall through to the decode below */ }
  if (!dur) { // last resort: let ffmpeg read through the file and report how long it was
    try {
      const { stderr } = await run(FFMPEG, ['-v', 'info', '-nostats', '-i', f, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], { timeout: 600000, maxBuffer: 16 << 20 });
      const t = [...String(stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
      if (t) dur = (+t[1]) * 3600 + (+t[2]) * 60 + parseFloat(t[3]);
    } catch (e) { const t = [...String(e.stderr || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop(); if (t) dur = (+t[1]) * 3600 + (+t[2]) * 60 + parseFloat(t[3]); }
  }
  return { duration: dur, width: w, height: h };
}

// Picks the most representative of ~48 frames after the seek point (avoids black/intro frames)
// and corrects non-square pixels. thumb_at is used to bust browser caches.
async function makeThumb(id, f, dur) {
  const out = path.join(THUMBS, `${id}.jpg`);
  try {
    await run(FFMPEG, ['-y', '-ss', String(Math.floor(dur * 0.1)), '-i', f, '-vf', 'thumbnail=48,scale=iw*sar:ih,setsar=1,scale=480:-2',
      '-frames:v', '1', '-q:v', '5', out], { timeout: 120000 });
    db.prepare('UPDATE videos SET thumb_at=? WHERE id=?').run(Date.now(), id);
    return true;
  } catch { return false; /* leave without thumbnail */ }
}

// Preview sprite: 20 evenly spaced frames tiled 5x4 (240x136 each). Built one at a time (gentle on a Pi).
const failedSprites = new Set();
let spriteChain = Promise.resolve();
function ensureSprite(id) {
  const out = path.join(SPRITES, `${id}.jpg`);
  if (fs.existsSync(out) || failedSprites.has(id)) return Promise.resolve();
  if (ensureSprite.queued?.has(id)) return ensureSprite.queued.get(id);
  if (!ensureSprite.queued) ensureSprite.queued = new Map();
  const job = spriteChain = spriteChain.then(async () => {
    const v = db.prepare('SELECT path,duration FROM videos WHERE id=? AND missing=0').get(id);
    if (!v || !v.duration) { failedSprites.add(id); return; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voomy-'));
    try {
      for (let i = 0; i < 20; i++) {
        const fr = path.join(tmp, String(i).padStart(2, '0') + '.jpg');
        try {
          await run(FFMPEG, ['-y', '-ss', String((v.duration * (i + 0.5)) / 20), '-i', v.path, '-frames:v', '1',
            '-vf', 'scale=240:136:force_original_aspect_ratio=increase,crop=240:136', '-q:v', '6', fr], { timeout: 120000 });
          if (!fs.existsSync(fr)) throw new Error('no frame');
        } catch (e) { // one unreadable spot shouldn't lose the whole preview: repeat the previous frame
          if (i === 0) throw e;
          fs.copyFileSync(path.join(tmp, String(i - 1).padStart(2, '0') + '.jpg'), fr);
        }
      }
      await run(FFMPEG, ['-y', '-i', path.join(tmp, '%02d.jpg'), '-vf', 'tile=5x4', '-q:v', '6', out], { timeout: 60000 });
    } catch { failedSprites.add(id); fs.rmSync(out, { force: true }); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }).finally(() => ensureSprite.queued.delete(id));
  ensureSprite.queued.set(id, job);
  return job;
}

async function scanOnce() {
  const fresh = [], st = { found: 0, added: 0, repaired: 0, gone: 0 };
  const dirs = getDirs();
  const files = new Map(); // file -> scan root
  const skipped = [];      // folders we couldn't read this time
  const seen = new Set();
  Object.assign(scan, { phase: 'looking', found: 0, done: 0 });
  for (const root of dirs) {
    if (!fs.existsSync(root)) continue;
    await walk(root, seen, skipped, (f) => { if (scan.cancel) throw CANCELLED; if (!files.has(f)) { files.set(f, root); scan.found = files.size; } });
  }
  scan.phase = 'importing';
  st.found = files.size;
  const get = db.prepare('SELECT id,width,duration,missing FROM videos WHERE path=?');
  const haveThumb = idsIn(THUMBS);
  const revive = db.prepare('UPDATE videos SET missing=0 WHERE path=?');
  const ins = db.prepare('INSERT INTO videos(path,title,size,added) VALUES(?,?,?,?)');
  // Importing is only the quick part: add the video, read its length and size, tag it with its folder. Thumbnails and
  // scrub previews are made afterwards in the background (repairLibrary), so a big first import isn't held up by them.
  // Videos already known are only touched if they had gone missing. Half-finished ones are picked up by repairLibrary.
  const todo = [];
  for (const [f, root] of files) {
    if (scan.cancel) throw CANCELLED;
    const known = get.get(f);
    if (known) { if (known.missing) revive.run(f); scan.done++; }
    else todo.push([f, root]);
  }
  const importOne = async ([f, root]) => {
    scan.current = path.basename(f);
    try { // one bad file must never stop the rest of the scan
      const title = path.basename(f, path.extname(f)).replace(/[._]+/g, ' ').trim();
      const id = Number(ins.run(f, title, fs.statSync(f).size, Date.now()).lastInsertRowid);
      fresh.push(id); st.added++;
      const info = await probe(f);
      if (!info.duration) failedProbes.add(id);
      db.prepare('UPDATE videos SET duration=?,width=?,height=? WHERE id=?').run(info.duration, info.width, info.height, id);
      const rel = path.relative(root, path.dirname(f));
      if (rel) addTag(id, rel.split(path.sep)[0]); // top-level folder becomes a tag
    } catch (e) { console.error('skipped file', f, e.message); }
    scan.done++;
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, todo.length) }, async () => { // a few at a time: reading lengths is light work
    while (next < todo.length) { if (scan.cancel) throw CANCELLED; await importOne(todo[next++]); }
  }));
  scan.current = '';
  // Don't hide videos whose folder is just offline (unplugged drive) or couldn't be read this time
  const hold = [...dirs.filter((d) => !fs.existsSync(d)), ...skipped];
  for (const r of db.prepare('SELECT id,path FROM videos').all())
    if (!files.has(r.path) && !hold.some((d) => r.path.startsWith(d + path.sep)))
      { db.prepare('UPDATE videos SET missing=1 WHERE id=?').run(r.id); st.gone++; }
  return { fresh, st };
}

// ---------- repair: durations (0:00), resolutions, thumbnails and hover previews ----------
// Runs by itself after every scan, and on demand from Settings. Anything ffprobe couldn't read the first time
// (drive still spinning up, file still copying, a container without a duration) is tried again here.
let repairState = { running: false, phase: '', done: 0, total: 0, durations: 0, thumbs: 0, previews: 0, stillBroken: 0, finished: 0 };
const hasThumbFile = (id) => fs.existsSync(path.join(THUMBS, `${id}.jpg`));
// One directory listing instead of one file check per video: much cheaper on a Pi's SD card or a slow disk
const idsIn = (dir) => { try { return new Set(fs.readdirSync(dir).map((n) => parseInt(n, 10))); } catch { return new Set(); } };
async function repairLibrary({ manual = false } = {}) {
  if (repairState.running) return;
  repairState = { running: true, phase: 'Reading video lengths', done: 0, total: 0, durations: 0, thumbs: 0, previews: 0, stillBroken: 0, finished: 0 };
  const R = repairState;
  try {
    if (manual) { failedSprites.clear(); failedProbes.clear(); failedThumbs.clear(); }
    // The scan has already marked anything that disappeared, so no need to touch the media drive to check each file again
    const live = () => db.prepare('SELECT id,path,duration,width FROM videos WHERE missing=0').all();
    const rows0 = live();
    const todo1 = rows0.filter((r) => (!r.duration || !r.width) && !failedProbes.has(r.id));
    const todo2 = () => { const have = idsIn(THUMBS); return live().filter((r) => !have.has(r.id) && !failedThumbs.has(r.id)); };
    const todo3 = () => { const have = idsIn(SPRITES); return live().filter((r) => r.duration && !have.has(r.id)); };
    R.total = todo1.length + todo2().length + todo3().length;
    for (const r of todo1) {
      if (R.cancel) break;
      const i = await probe(r.path);
      if (i.duration || i.width) {
        db.prepare('UPDATE videos SET duration=COALESCE(NULLIF(?,0),duration), width=COALESCE(NULLIF(?,0),width), height=COALESCE(NULLIF(?,0),height) WHERE id=?').run(i.duration, i.width, i.height, r.id);
        if (i.duration && !r.duration) {
          R.durations++;
          if (!db.prepare('SELECT 1 FROM video_tags WHERE video_id=?').get(r.id)) { // an interrupted import never got its folder tag
            const root = getDirs().find((d) => r.path.startsWith(d + path.sep));
            const rel = root && path.relative(root, path.dirname(r.path));
            if (rel) addTag(r.id, rel.split(path.sep)[0]);
          }
        }
      }
      if (!i.duration) failedProbes.add(r.id);
      R.done++;
    }
    R.phase = 'Making thumbnails';
    const thumbJobs = R.cancel ? [] : todo2();
    let ti = 0;
    await Promise.all(Array.from({ length: Math.min(2, thumbJobs.length) }, async () => { // two at a time
      while (ti < thumbJobs.length && !R.cancel) {
        const r = thumbJobs[ti++];
        const d = db.prepare('SELECT duration FROM videos WHERE id=?').get(r.id)?.duration || 0;
        if (await makeThumb(r.id, r.path, d)) R.thumbs++; else failedThumbs.add(r.id);
        R.done++;
      }
    }));
    R.phase = 'Building scrub previews';
    const sp = todo3();
    for (const r of (R.cancel ? [] : sp)) {
      if (R.cancel) break;
      await ensureSprite(r.id);
      if (fs.existsSync(path.join(SPRITES, `${r.id}.jpg`))) R.previews++;
      R.done++;
    }
    R.stillBroken = live().filter((r) => !r.duration).length;
  } catch (e) { console.error('repair failed', e); }
  R.cancelled = !!R.cancel; R.running = false; R.cancel = false; R.phase = ''; R.finished = Date.now();
}

// A scan requested while one is running (e.g. you add a folder during the startup scan) runs right after it
let scanTrigger = 'start';
async function doScan(trigger) {
  if (scan.running) { rescanRequested = true; return; }
  scanTrigger = trigger || scanTrigger;
  scan = { running: true, phase: 'looking', found: 0, done: 0 };
  const run0 = { started: Date.now(), found: 0, added: 0, repaired: 0, gone: 0, error: null };
  try {
    do { rescanRequested = false; const { st } = await scanOnce(); for (const k of ['found', 'added', 'repaired', 'gone']) run0[k] += st[k]; } while (rescanRequested);
  } catch (e) { if (e === CANCELLED) run0.error = 'Cancelled by you'; else { console.error('scan failed', e); run0.error = String(e.message || e); } }
  const cancelled = run0.error === 'Cancelled by you';
  scan.running = false; scan.cancel = false;
  try { db.prepare('INSERT INTO scan_runs(started,finished,trigger,found,added,repaired,gone,error) VALUES(?,?,?,?,?,?,?,?)').run(run0.started, Date.now(), scanTrigger, run0.found, run0.added, run0.repaired, run0.gone, run0.error); } catch { /* stats are optional */ }
  if (!cancelled) repairLibrary(); // then fix whatever is still missing a length, thumbnail or preview, in the background
}

// ---------- API ----------
const app = express();
app.set('trust proxy', 'loopback'); // behind tailscale serve / a local reverse proxy, use the real client address
app.use(express.json());

// ---------- settings + auth ----------
const getS = (k) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
const setS = (k, v) => db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
const getDirs = () => JSON.parse(getS('dirs') || '[]');
if (!getS('secret')) setS('secret', crypto.randomBytes(32).toString('hex'));

const hashPw = (pw) => { const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw) => {
  const s = getS('pw'); if (!s) return false;
  const [salt, h] = s.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(h, 'hex'));
};
const sign = (v) => crypto.createHmac('sha256', getS('secret')).update(v).digest('hex');
const DAY = 86400000;
const validToken = (t) => {
  const [exp, sig] = (t || '').split('.');
  if (!exp || !sig) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good)) && Date.now() < +exp;
};
const authed = (req) => !!getS('pw') && validToken((req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('pt='))?.slice(3));
const setCookie = (req, res) => {
  // Session cookie (no Max-Age): dropped when the browser closes. The 12h cap covers browsers that keep it around.
  const exp = String(Date.now() + 12 * 3600000);
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `pt=${exp}.${sign(exp)}; HttpOnly; SameSite=Lax; Path=/${secure}`);
};

// ---------- activity log (sign-ins, failed attempts, changes) ----------
const cleanIp = (ip) => String(ip || '').replace(/^::ffff:/, '');
const netKind = (ip) => {
  if (!ip || ip === '::1' || /^127\./.test(ip)) return 'This computer';
  if (/^(10\.|192\.168\.|169\.254\.)|^172\.(1[6-9]|2\d|3[01])\.|^f[cd][0-9a-f]{2}:|^fe80:/i.test(ip)) return 'Home network';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 'Tailscale';
  return 'Internet';
};
const geoCache = new Map();
async function lookupPlace(ip) {
  if (geoCache.has(ip)) return geoCache.get(ip);
  const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country`, { signal: AbortSignal.timeout(4000) });
  const j = await r.json();
  const place = j.status === 'success' ? [j.city, j.regionName, j.country].filter(Boolean).join(', ') : '';
  geoCache.set(ip, place); return place;
}
function logAct(req, event, ok, detail = '') {
  try {
    const ip = cleanIp(req.ip), net = netKind(ip);
    const id = db.prepare('INSERT INTO activity(ts,event,ok,ip,ua,net,detail) VALUES(?,?,?,?,?,?,?)')
      .run(Date.now(), event, ok ? 1 : 0, ip, String(req.headers['user-agent'] || '').slice(0, 300), net, detail).lastInsertRowid;
    db.prepare('DELETE FROM activity WHERE id < (SELECT MIN(id) FROM (SELECT id FROM activity ORDER BY id DESC LIMIT 1000))').run();
    if (net === 'Internet' && getS('geo') === '1') {
      lookupPlace(ip).then((p) => p && db.prepare('UPDATE activity SET place=? WHERE id=?').run(p, id)).catch(() => {});
    }
  } catch { /* logging must never break a sign-in */ }
}
const fails = new Map(); // crude brute-force throttle: 5 bad logins/min per IP
const throttled = (ip) => { const f = fails.get(ip); return f && f.n >= 5 && Date.now() - f.t < 60000; };
const noteFail = (ip) => { const f = fails.get(ip); fails.set(ip, { n: (f && Date.now() - f.t < 60000 ? f.n : 0) + 1, t: Date.now() }); };

// Start spinning up sleeping media drives early (while the password is being typed, and again at sign-in) without blocking anything:
// the reads run on the thread pool and their results don't matter.
let lastWake = 0;
function wakeDrives() {
  if (Date.now() - lastWake < 60000) return;
  lastWake = Date.now();
  for (const d of getDirs()) fs.promises.readdir(d).catch(() => {});
}
// ---------- is the media drive awake? ----------
// One cheap directory read per folder, answered within ~1.3 s. If it takes longer the drive is spinning up: we report "waking"
// and let the read finish in the background. Nothing polls this on a timer (that would keep a platter drive from ever sleeping):
// the app asks when it opens or comes back to the foreground, and then only until the drive answers.
const drive = { state: 'unknown', ms: 0, at: 0, probing: null };
function probeDrive() {
  if (drive.probing) return drive.probing;
  const dirs = getDirs();
  if (!dirs.length) { drive.state = 'awake'; drive.at = Date.now(); return Promise.resolve(); }
  const t0 = Date.now();
  drive.probing = Promise.all(dirs.map((d) => fs.promises.readdir(d).then(() => 'ok', (e) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'gone' : 'ok'))))
    .then((r) => { drive.state = r.every((x) => x === 'gone') ? 'offline' : r.includes('gone') ? 'partial' : 'awake'; drive.ms = Date.now() - t0; drive.at = Date.now(); })
    .catch(() => { drive.state = 'awake'; })
    .finally(() => { drive.probing = null; });
  return drive.probing;
}
app.get('/api/drive', async (_req, res) => {
  const p = probeDrive();
  await Promise.race([p, new Promise((r) => setTimeout(r, 1300))]);
  res.json({ state: drive.probing ? 'waking' : drive.state, ms: drive.ms });
});

app.get('/api/auth/status', (req, res) => { res.json({ setup: !getS('pw'), authed: authed(req) }); wakeDrives(); });
app.post('/api/auth/setup', (req, res) => { // only works while no password exists
  if (getS('pw')) return res.sendStatus(403);
  const pw = String(req.body.password || '');
  if (pw.length < 8) return res.status(400).json({ error: 'Use at least 8 characters' });
  setS('pw', hashPw(pw)); setCookie(req, res); logAct(req, 'setup', true, 'Password created'); res.json({ ok: true });
});
app.post('/api/auth/login', (req, res) => {
  if (throttled(req.ip)) { logAct(req, 'locked', false, 'Too many attempts'); return res.status(429).json({ error: 'Too many attempts, wait a minute' }); }
  if (!checkPw(String(req.body.password || ''))) { noteFail(req.ip); logAct(req, 'login', false, 'password'); return res.status(403).json({ error: 'Wrong password' }); }
  fails.delete(req.ip); setCookie(req, res); res.json({ ok: true }); // answer first: anything slower (logging, waking drives) happens after
  setImmediate(() => { logAct(req, 'login', true, 'password'); wakeDrives(); });
});

// ---- Face ID / Touch ID (WebAuthn passkeys). The device keeps a private key behind biometrics; we only store the public key.
const b64u = (b) => Buffer.from(b).toString('base64url');
const challenges = new Map(); // one-time challenges, 2 minutes
const newChallenge = () => { const c = b64u(crypto.randomBytes(32)); challenges.set(c, Date.now() + 120000); for (const [k, t] of challenges) if (t < Date.now()) challenges.delete(k); return c; };
const takeChallenge = (c) => { const t = challenges.get(c); challenges.delete(c); return !!t && t > Date.now(); };
const getKeys = () => { try { return JSON.parse(getS('passkeys') || '[]'); } catch { return []; } };
// checks the client data every WebAuthn message carries; returns the parsed data or null
const checkClient = (req, clientDataJSON, type) => {
  try {
    const cd = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString());
    const o = new URL(cd.origin);
    if (cd.type !== type || o.hostname !== req.hostname || !takeChallenge(cd.challenge)) return null;
    if (o.protocol !== 'https:' && o.hostname !== 'localhost') return null;
    return { rpId: o.hostname };
  } catch { return null; }
};
app.get('/api/auth/passkey/challenge', (_req, res) => res.json({ challenge: newChallenge() }));
app.post('/api/auth/passkey/login', (req, res) => {
  if (throttled(req.ip)) { logAct(req, 'locked', false, 'Too many attempts'); return res.status(429).json({ error: 'Too many attempts, wait a minute' }); }
  const fail = () => { noteFail(req.ip); logAct(req, 'login', false, 'passkey'); res.status(403).json({ error: "Face ID / Touch ID didn't match" }); };
  try {
    const { id, clientDataJSON, authenticatorData, signature } = req.body;
    const key = getKeys().find((k) => k.id === id);
    const c = key && checkClient(req, clientDataJSON, 'webauthn.get');
    if (!c) return fail();
    const ad = Buffer.from(authenticatorData, 'base64url');
    if (ad.length < 37 || !ad.subarray(0, 32).equals(crypto.createHash('sha256').update(c.rpId).digest())) return fail();
    if ((ad[32] & 0x05) !== 0x05) return fail(); // user present + user verified (biometric / device passcode)
    const data = Buffer.concat([ad, crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest()]);
    const pub = crypto.createPublicKey({ key: Buffer.from(key.spki, 'base64'), format: 'der', type: 'spki' });
    if (!crypto.verify('sha256', data, pub, Buffer.from(signature, 'base64url'))) return fail();
    fails.delete(req.ip); setCookie(req, res); logAct(req, 'login', true, 'passkey'); res.json({ ok: true });
  } catch { fail(); }
});
app.post('/api/auth/logout', (req, res) => { if (authed(req)) logAct(req, 'logout', true); res.setHeader('Set-Cookie', 'pt=; Path=/; Max-Age=0'); res.json({ ok: true }); });

// everything below (API, thumbnails, video streams) requires login
app.use(['/api', '/thumbs'], (req, res, next) => (authed(req) ? next() : res.sendStatus(401)));

app.post('/api/auth/password', (req, res) => {
  const { current = '', next = '' } = req.body;
  if (!checkPw(String(current))) { logAct(req, 'password_change', false, 'Current password was wrong'); return res.status(403).json({ error: 'Current password is wrong' }); }
  if (String(next).length < 8) return res.status(400).json({ error: 'Use at least 8 characters' });
  setS('pw', hashPw(String(next)));
  setS('secret', crypto.randomBytes(32).toString('hex')); // logs out every other session
  setCookie(req, res); logAct(req, 'password_change', true, 'Other sessions signed out'); res.json({ ok: true });
});


app.get('/api/passkeys', (_req, res) => res.json(getKeys().map(({ id, name, created }) => ({ id, name, created }))));
app.post('/api/passkeys', (req, res) => { // register this device (needs to be signed in already)
  const { id, clientDataJSON, spki, name } = req.body;
  if (!id || !spki || !checkClient(req, clientDataJSON, 'webauthn.create')) return res.status(400).json({ error: 'Could not verify this device' });
  try { crypto.createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' }); } catch { return res.status(400).json({ error: 'Unsupported key' }); }
  const keys = getKeys().filter((k) => k.id !== id);
  keys.push({ id: String(id), spki: String(spki), name: String(name || 'This device').slice(0, 60), created: Date.now() });
  setS('passkeys', JSON.stringify(keys)); logAct(req, 'passkey_add', true, String(name || 'This device').slice(0, 60)); res.json({ ok: true });
});
app.delete('/api/passkeys/:id', (req, res) => { setS('passkeys', JSON.stringify(getKeys().filter((k) => k.id !== req.params.id))); logAct(req, 'passkey_remove', true); res.json({ ok: true }); });

app.get('/api/activity', (req, res) => {
  const rows = db.prepare('SELECT id,ts,event,ok,ip,ua,net,place,detail FROM activity ORDER BY id DESC LIMIT 300').all();
  const day = Date.now() - DAY;
  res.json({
    rows, geo: getS('geo') === '1', you: { ip: cleanIp(req.ip), ua: String(req.headers['user-agent'] || '').slice(0, 300) },
    failed24h: db.prepare("SELECT COUNT(*) n FROM activity WHERE ok=0 AND event IN ('login','locked','password_change') AND ts>?").get(day).n,
    lastLogin: db.prepare("SELECT ts,ip,ua,net,place,detail FROM activity WHERE event='login' AND ok=1 ORDER BY id DESC LIMIT 1 OFFSET 1").get() || null, // the one before this session's
  });
});
app.get('/api/activity/stats', (_req, res) => {
  const one = (q, ...a) => db.prepare(q).get(...a);
  const now = Date.now(), d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const perDay = [];
  for (let i = 13; i >= 0; i--) { // imports per local day, last 14 days
    const from = d0.getTime() - i * DAY, to = from + DAY;
    perDay.push({ ts: from, n: one('SELECT COUNT(*) n FROM videos WHERE added>=? AND added<?', from, to).n });
  }
  const lib = one("SELECT COUNT(*) videos, COALESCE(SUM(size),0) bytes, COALESCE(SUM(duration),0) secs FROM videos WHERE missing=0");
  res.json({
    lib, missing: one('SELECT COUNT(*) n FROM videos WHERE missing=1').n,
    added: { day: one('SELECT COUNT(*) n FROM videos WHERE added>?', now - DAY).n, week: one('SELECT COUNT(*) n FROM videos WHERE added>?', now - 7 * DAY).n, month: one('SELECT COUNT(*) n FROM videos WHERE added>?', now - 30 * DAY).n },
    firstAdded: one('SELECT MIN(added) t FROM videos').t, lastAdded: one('SELECT MAX(added) t FROM videos').t,
    perDay, scans: one('SELECT COUNT(*) n FROM scan_runs').n,
    recent: db.prepare('SELECT started,finished,trigger,found,added,repaired,gone,error FROM scan_runs ORDER BY id DESC LIMIT 12').all(),
    recentImports: db.prepare("SELECT id,title,added FROM videos WHERE missing=0 ORDER BY added DESC LIMIT 8").all(),
    scanning: scan,
  });
});
app.post('/api/activity/geo', (req, res) => { setS('geo', req.body.on ? '1' : '0'); res.json({ ok: true }); });
app.delete('/api/activity', (_req, res) => { db.prepare('DELETE FROM activity').run(); res.json({ ok: true }); });

app.get('/api/settings', (_req, res) => res.json({ dirs: getDirs() }));
app.post('/api/settings/dirs', (req, res) => {
  let p = String(req.body.path || '').trim();
  if (p.startsWith('~')) p = path.join(os.homedir(), p.slice(1));
  p = path.resolve(p);
  let ok = false;
  try { ok = fs.statSync(p).isDirectory(); } catch { /* not found */ }
  if (!ok) return res.status(400).json({ error: `Not a folder on the server: ${p}` });
  const dirs = getDirs();
  if (!dirs.includes(p)) { dirs.push(p); setS('dirs', JSON.stringify(dirs)); }
  doScan('folders'); res.json({ dirs });
});
app.post('/api/settings/dirs/remove', (req, res) => {
  const dirs = getDirs().filter((d) => d !== req.body.path);
  setS('dirs', JSON.stringify(dirs));
  doScan('folders'); res.json({ dirs });
});

const SEL = `SELECT v.id,v.title,v.duration,v.favorite,v.size,v.added,v.thumb_at,v.width,v.height,v.description,v.plays,v.last_played,v.path,v.vr,
 (SELECT group_concat(t.name,',') FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id) AS tags,
 (SELECT group_concat(p.name,char(31)) FROM video_performers vp JOIN performers p ON p.id=vp.performer_id WHERE vp.video_id=v.id) AS performers FROM videos v`;
const shape = (r) => ({ ...r, filename: r.path ? path.basename(r.path) : undefined, path: undefined, tags: r.tags ? r.tags.split(',') : [], performers: r.performers ? r.performers.split('\u001f').sort((a, b) => a.localeCompare(b)) : [] });

// full rows for a list of ids, in that order
const byIds = (ids) => {
  if (!ids.length) return [];
  const rows = new Map(db.prepare(`${SEL} WHERE v.id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => [r.id, shape(r)]));
  return ids.map((i) => rows.get(i)).filter(Boolean);
};

app.get('/api/videos', (req, res) => {
  const { q = '', fav, playlist, sort = 'new' } = req.query;
  const tags = String(req.query.tags || req.query.tag || '').split(',').map((t) => t.trim()).filter(Boolean);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 100);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  const seed = parseInt(req.query.seed) || Date.now() % 1000003;
  const args = [], where = ['v.missing=0'];
  let join = '';
  if (playlist) { join = 'JOIN playlist_videos pv ON pv.video_id=v.id AND pv.playlist_id=?'; args.push(playlist); }
  for (const w of q.split(/\s+/).filter(Boolean)) {
    if (w.toLowerCase() === 'vr') { where.push("v.vr != ''"); continue; } // searching "vr" lists VR videos
    where.push(`(v.title LIKE ? OR v.description LIKE ? OR EXISTS(SELECT 1 FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id AND t.name LIKE ?)
      OR EXISTS(SELECT 1 FROM video_performers vp JOIN performers p ON p.id=vp.performer_id WHERE vp.video_id=v.id AND p.name LIKE ?))`);
    args.push(`%${w}%`, `%${w}%`, `%${w}%`, `%${w}%`);
  }
  const performer = String(req.query.performer || '').trim();
  if (performer) {
    where.push('EXISTS(SELECT 1 FROM video_performers vp JOIN performers p ON p.id=vp.performer_id WHERE vp.video_id=v.id AND p.name=?)');
    args.push(performer);
  }
  for (const t of tags) { // every selected tag must match
    where.push('EXISTS(SELECT 1 FROM video_tags vt JOIN tags t ON t.id=vt.tag_id WHERE vt.video_id=v.id AND t.name=?)');
    args.push(t);
  }
  if (fav) where.push('v.favorite=1');
  if (req.query.watched) where.push('v.last_played IS NOT NULL AND v.plays>0');
  const tail = `${join} WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) n FROM videos v ${tail}`).get(...args).n;
  const orderArgs = [];
  let order = playlist && sort === 'new' ? 'pv.pos'
    : { new: 'v.added DESC', name: 'v.title COLLATE NOCASE', recent: 'v.last_played DESC', long: 'v.duration DESC' }[sort] || 'v.added DESC';
  // Stable per seed, so pages don't repeat. The two factors are different linear mixes of (id, seed); their product
  // is nonlinear in id, so nearby seeds (e.g. consecutive days) give genuinely different orders, not rotations of one.
  if (sort === 'random') {
    order = '(((v.id * 2654435761 + ? * 7919) % 1000003) * ((v.id * 40503 + ? * 104729 + 17) % 1000003)) % 1000003';
    orderArgs.push(seed, seed);
  }
  // pick the page's ids first (cheap), then load tags/performers for just those rows, instead of for every video in the library
  const ids = db.prepare(`SELECT v.id FROM videos v ${tail} ORDER BY ${order}, v.id LIMIT ? OFFSET ?`).all(...args, ...orderArgs, limit, offset).map((r) => r.id);
  res.json({ items: byIds(ids), total });
});

app.get('/api/videos/:id', (req, res) => {
  const r = db.prepare(`${SEL} WHERE v.id=?`).get(req.params.id);
  r ? res.json(shape(r)) : res.sendStatus(404);
});

app.get('/api/videos/:id/sprite', (req, res) => {
  const id = Number(req.params.id), f = path.join(SPRITES, `${id}.jpg`);
  if (fs.existsSync(f)) return res.sendFile(f, { maxAge: '7d' });
  if (failedSprites.has(id)) return res.sendStatus(404);
  ensureSprite(id);
  res.sendStatus(202); // still being generated: client polls
});

// "More like this": most shared tags first, then topped up with random picks
// More like this: shared performers count most (4 points each), then shared tags (1 each), then a similar length (+1).
// Ties are shuffled so the list varies between visits; if fewer than 12 videos share anything, it is filled with random picks.
app.get('/api/videos/:id/related', (req, res) => {
  const id = Number(req.params.id);
  const me = db.prepare('SELECT duration FROM videos WHERE id=?').get(id);
  if (!me) return res.json([]);
  const score = new Map();
  const add = (rows, w) => { for (const r of rows) score.set(r.vid, (score.get(r.vid) || 0) + w * r.n); };
  add(db.prepare('SELECT b.video_id vid, COUNT(*) n FROM video_performers a JOIN video_performers b ON b.performer_id=a.performer_id AND b.video_id!=a.video_id WHERE a.video_id=? GROUP BY b.video_id').all(id), 4);
  add(db.prepare('SELECT b.video_id vid, COUNT(*) n FROM video_tags a JOIN video_tags b ON b.tag_id=a.tag_id AND b.video_id!=a.video_id WHERE a.video_id=? GROUP BY b.video_id').all(id), 1);
  const ids = [...score.keys()];
  const dur = new Map(), live = new Set();
  for (let i = 0; i < ids.length; i += 500) { // chunked to stay under SQLite's variable limit
    const part = ids.slice(i, i + 500);
    for (const r of db.prepare(`SELECT id, duration FROM videos WHERE missing=0 AND id IN (${part.map(() => '?').join(',')})`).all(...part)) { live.add(r.id); dur.set(r.id, r.duration || 0); }
  }
  const ranked = ids.filter((v) => live.has(v)).map((v) => {
    const d = dur.get(v), close = me.duration > 0 && d > 0 && Math.abs(d - me.duration) / me.duration < 0.3 ? 1 : 0;
    return { v, s: score.get(v) + close, r: Math.random() };
  }).sort((x, y) => y.s - x.s || x.r - y.r).slice(0, 12).map((x) => x.v);
  if (ranked.length < 12) {
    const skip = [id, ...ranked];
    ranked.push(...db.prepare(`SELECT id FROM videos WHERE missing=0 AND id NOT IN (${skip.map(() => '?').join(',')}) ORDER BY RANDOM() LIMIT ?`).all(...skip, 12 - ranked.length).map((r) => r.id));
  }
  res.json(byIds(ranked));
});

const inLibrary = (p) => getDirs().some((d) => { const root = path.resolve(d); return path.resolve(p).startsWith(root + path.sep); });
const BAD_NAME = /[\\/:*?"<>|\u0000-\u001f]/;

app.patch('/api/videos/:id', (req, res) => {
  const { favorite, title, description } = req.body;
  const id = Number(req.params.id);
  let newPath = null;
  if (typeof req.body.filename === 'string') { // rename the file on disk (extension stays)
    const row = db.prepare('SELECT path FROM videos WHERE id=? AND missing=0').get(id);
    if (!row) return res.status(404).json({ error: 'Video not found' });
    const ext = path.extname(row.path), base = req.body.filename.trim().replace(new RegExp(ext.replace(/\./g, '\\.') + '$', 'i'), '').trim();
    if (!base || base.startsWith('.') || base.endsWith('.') || base.length > 200 || BAD_NAME.test(base)) return res.status(400).json({ error: 'That file name has characters that are not allowed (\\ / : * ? " < > |)' });
    const target = path.join(path.dirname(row.path), base + ext);
    if (target !== row.path) {
      if (!inLibrary(row.path)) return res.status(403).json({ error: 'This file is outside your library folders' });
      if (fs.existsSync(target) || db.prepare('SELECT 1 FROM videos WHERE path=?').get(target)) return res.status(409).json({ error: 'A file with that name already exists in this folder' });
      try { fs.renameSync(row.path, target); } catch (e) { return res.status(500).json({ error: "Couldn't rename the file: " + (e.code || e.message) }); }
      newPath = target;
    }
  }
  if (typeof req.body.vr === 'string') { // '' = normal video, otherwise "projection/layout[/swap]", e.g. 180/sbs, 360/mono, 360/tb/swap
    if (req.body.vr !== '' && !/^(180|360|flat)\/(mono|sbs|tb)(\/swap)?$/.test(req.body.vr)) return res.status(400).json({ error: 'Unknown VR format' });
    db.prepare('UPDATE videos SET vr=? WHERE id=?').run(req.body.vr, id);
  }
  db.prepare('UPDATE videos SET favorite=COALESCE(?,favorite), title=COALESCE(?,title), description=COALESCE(?,description), path=COALESCE(?,path) WHERE id=?')
    .run(favorite === undefined ? null : +!!favorite, (typeof title === 'string' && title.trim()) || null,
      typeof description === 'string' ? description.trim().slice(0, 5000) : null, newPath, id);
  res.json({ ok: true });
});


// ---------- duplicate finder ----------
const sampleHash = async (p, size) => { // size + three 64 KB samples (start, middle, end): cheap, and a reliable "same file" test
  const fh = await fsp.open(p, 'r');
  try {
    const h = crypto.createHash('sha1').update(String(size));
    for (const at of [0, Math.max(0, Math.floor(size / 2) - 32768), Math.max(0, size - 65536)]) {
      const b = Buffer.alloc(65536), { bytesRead } = await fh.read(b, 0, 65536, at);
      h.update(b.subarray(0, bytesRead));
    }
    return h.digest('hex');
  } finally { await fh.close(); }
};
const NOISE = new Set(['copy', 'final', 'hd', 'uhd', 'fhd', '4k', '8k', '1080p', '720p', '480p', '2160p', '1080', '720', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'webrip', 'webdl', 'bluray', 'brrip', 'mp4', 'mkv', 'the', 'a', 'and']);
const tokens = (t) => new Set(String(t || '').toLowerCase().replace(/\(\d+\)|\bcopy( of)?\b|\[[^\]]*\]/g, ' ').split(/[^\p{L}\p{N}]+/u).filter((w) => w && !NOISE.has(w)));
const jaccard = (a, b) => { if (!a.size || !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);
const LEVELS = { strict: 80, balanced: 55, loose: 40 };
const hashMemo = new Map(); // `${id}:${size}:${mtime}` -> hash

app.get('/api/duplicates', async (req, res) => {
  const min = LEVELS[req.query.level] || LEVELS.balanced;
  const rows = db.prepare('SELECT id,path,title,size,duration,width,height,favorite,plays,last_played,thumb_at FROM videos WHERE missing=0').all();
  const ignored = new Set(JSON.parse(getS('dupignore') || '[]'));
  const meta = new Map(rows.map((r) => [r.id, { ...r, tk: tokens(r.title), fk: tokens(path.basename(r.path, path.extname(r.path))) }]));
  // candidate pairs: same size, or durations within about a second
  const cand = new Set();
  const add = (a, b) => { if (a !== b) cand.add(pairKey(a, b)); };
  const bySize = new Map(), byDur = new Map();
  for (const r of rows) {
    if (r.size > 0) (bySize.get(r.size) || bySize.set(r.size, []).get(r.size)).push(r.id);
    if (r.duration > 0) { const k = Math.round(r.duration); (byDur.get(k) || byDur.set(k, []).get(k)).push(r.id); }
  }
  for (const g of bySize.values()) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) add(g[i], g[j]);
  for (const [k, g] of byDur) for (const other of [g, byDur.get(k + 1) || []]) for (let i = 0; i < g.length; i++) for (let j = other === g ? i + 1 : 0; j < other.length; j++) add(g[i], other[j]);
  const edges = [];
  for (const key of cand) {
    if (ignored.has(key)) continue;
    const [x, y] = key.split('-').map(Number), a = meta.get(x), b = meta.get(y);
    const durClose = a.duration > 0 && b.duration > 0 && Math.abs(a.duration - b.duration) <= Math.max(1, 0.005 * Math.max(a.duration, b.duration));
    const sizeEq = a.size > 0 && a.size === b.size;
    const sim = Math.max(jaccard(a.tk, b.tk), jaccard(a.fk, b.fk), jaccard(a.tk, b.fk), jaccard(a.fk, b.tk));
    let score = (sizeEq ? 50 : 0) + (durClose ? 30 : 0) + sim * 40 + (a.width && a.width === b.width && a.height === b.height ? 5 : 0);
    let reason = [];
    if (sizeEq && durClose && score >= LEVELS.strict - 1) { // confirm with a content sample
      try {
        const hh = async (m) => { const st = await fsp.stat(m.path), k = `${m.id}:${m.size}:${st.mtimeMs}`; if (!hashMemo.has(k)) hashMemo.set(k, await sampleHash(m.path, m.size)); return hashMemo.get(k); };
        if ((await hh(a)) === (await hh(b))) { score = 100; reason.push('identical file'); }
      } catch { /* unreadable: keep the estimate */ }
    }
    if (score < min) continue;
    if (!reason.length) { if (sizeEq) reason.push('same size'); if (durClose) reason.push('same length'); if (sim >= 0.5) reason.push(sim >= 0.99 ? 'same title' : 'similar title'); if (!reason.length) reason.push('similar'); }
    edges.push({ x, y, score, reason });
  }
  // group connected pairs
  const parent = new Map(); const find = (i) => { while (parent.get(i) !== i) { parent.set(i, parent.get(parent.get(i))); i = parent.get(i); } return i; };
  for (const e of edges) { for (const i of [e.x, e.y]) if (!parent.has(i)) parent.set(i, i); parent.set(find(e.x), find(e.y)); }
  const groups = new Map();
  for (const i of parent.keys()) { const r = find(i); (groups.get(r) || groups.set(r, { ids: [], score: 1000, reasons: new Set() }).get(r)).ids.push(i); }
  for (const e of edges) { const g = groups.get(find(e.x)); g.score = Math.min(g.score, e.score); /* a group is only as certain as its weakest link */ e.reason.forEach((r) => g.reasons.add(r)); }
  const tagN = db.prepare('SELECT COUNT(*) n FROM video_tags WHERE video_id=?'), perfN = db.prepare('SELECT COUNT(*) n FROM video_performers WHERE video_id=?');
  const out = [...groups.values()].map((g) => {
    const items = g.ids.map((id) => { const m = meta.get(id); return { id, title: m.title, filename: path.basename(m.path), folder: path.dirname(m.path), size: m.size, duration: m.duration, width: m.width, height: m.height, favorite: m.favorite, plays: m.plays, last_played: m.last_played, thumb_at: m.thumb_at, tags: tagN.get(id).n, performers: perfN.get(id).n }; });
    // suggested keeper: sharpest picture, then biggest file, then most-used
    items.sort((p, q) => (q.height || 0) - (p.height || 0) || q.size - p.size || (q.favorite - p.favorite) || (q.plays || 0) - (p.plays || 0) || p.id - q.id);
    const confidence = g.score >= 100 ? 'identical' : g.score >= 80 ? 'very likely' : g.score >= 55 ? 'likely' : 'possible';
    return { key: items.map((i) => i.id).sort((a, b) => a - b).join('-'), score: Math.round(g.score), confidence, reasons: [...g.reasons], keep: items[0].id, items, reclaim: items.slice(1).reduce((t, i) => t + (i.size || 0), 0) };
  }).sort((a, b) => b.score - a.score || b.reclaim - a.reclaim);
  res.json({ groups: out, scanned: rows.length });
});

app.post('/api/duplicates/dismiss', (req, res) => { // "these aren't duplicates": remember every pair in the group
  const ids = (req.body.ids || []).map(Number).filter(Boolean), cur = new Set(JSON.parse(getS('dupignore') || '[]'));
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) cur.add(pairKey(ids[i], ids[j]));
  setS('dupignore', JSON.stringify([...cur])); res.json({ ok: true });
});
app.delete('/api/duplicates/dismissed', (_req, res) => { setS('dupignore', '[]'); res.json({ ok: true }); });

function removeVideoRecords(id) {
  for (const m of db.prepare('SELECT id FROM marks WHERE video_id=?').all(id)) fs.rmSync(path.join(MARKS, `${m.id}.jpg`), { force: true });
  for (const t of ['marks', 'video_tags', 'video_performers', 'playlist_videos']) db.prepare(`DELETE FROM ${t} WHERE video_id=?`).run(id);
  db.prepare('DELETE FROM videos WHERE id=?').run(id);
  fs.rmSync(path.join(THUMBS, `${id}.jpg`), { force: true }); fs.rmSync(path.join(SPRITES, `${id}.jpg`), { force: true });
}
// Deletes the chosen videos AND their files on disk. Optionally folds their tags, performers, favorite and play counts into `keep`.
app.post(['/api/duplicates/delete', '/api/videos/delete'], (req, res) => { // also used by Edit video and bulk edit
  const ids = [...new Set((req.body.ids || []).map(Number).filter(Boolean))], keep = Number(req.body.keep) || 0;
  if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });
  if (keep && ids.includes(keep)) return res.status(400).json({ error: 'The video you keep cannot be in the delete list' });
  const out = { deleted: [], failed: [] };
  for (const id of ids) {
    const v = db.prepare('SELECT id,path,size,favorite,plays,last_played FROM videos WHERE id=?').get(id);
    if (!v) { out.failed.push({ id, error: 'Not found' }); continue; }
    if (!inLibrary(v.path)) { out.failed.push({ id, error: 'File is outside your library folders' }); continue; }
    try { fs.unlinkSync(v.path); } catch (e) { if (e.code !== 'ENOENT') { out.failed.push({ id, error: "Couldn't delete the file: " + (e.code || e.message) }); continue; } }
    if (keep && req.body.merge !== false && db.prepare('SELECT 1 FROM videos WHERE id=?').get(keep)) {
      db.prepare('INSERT OR IGNORE INTO video_tags SELECT ?, tag_id FROM video_tags WHERE video_id=?').run(keep, id);
      db.prepare('INSERT OR IGNORE INTO video_performers SELECT ?, performer_id FROM video_performers WHERE video_id=?').run(keep, id);
      db.prepare('UPDATE videos SET favorite=MAX(favorite,?), plays=plays+?, last_played=MAX(last_played,?) WHERE id=?').run(v.favorite || 0, v.plays || 0, v.last_played || 0, keep);
    }
    removeVideoRecords(id); out.deleted.push(id);
  }
  db.prepare('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM video_tags)').run();
  prunePerformers();
  res.json(out);
});

// which playlists contain this video
app.get('/api/videos/:id/playlists', (req, res) =>
  res.json(db.prepare('SELECT playlist_id id FROM playlist_videos WHERE video_id=?').all(req.params.id).map((r) => r.id)));

// marked moments ("scenes"): timestamp + optional label + small frame grab
app.get('/api/videos/:id/marks', (req, res) =>
  res.json(db.prepare('SELECT id, secs AS time, label, created AS v FROM marks WHERE video_id=? ORDER BY secs').all(req.params.id)));
app.post('/api/videos/:id/marks', express.raw({ type: 'image/*', limit: '2mb' }), (req, res) => {
  const id = Number(req.params.id), secs = Number(req.query.time);
  if (!Number.isFinite(secs) || secs < 0 || !db.prepare('SELECT 1 FROM videos WHERE id=?').get(id)) return res.sendStatus(400);
  const mid = Number(db.prepare('INSERT INTO marks(video_id,secs,created) VALUES(?,?,?)').run(id, secs, Date.now()).lastInsertRowid);
  const mf = path.join(MARKS, `${mid}.jpg`);
  if (Buffer.isBuffer(req.body) && req.body.length) fs.writeFileSync(mf, req.body); else fs.rmSync(mf, { force: true }); // never inherit a stale file
  res.json({ id: mid, time: secs });
});
app.get('/api/marks/:mid/thumb', (req, res) => {
  const f = path.join(MARKS, `${Number(req.params.mid)}.jpg`);
  fs.existsSync(f) ? res.sendFile(f, { maxAge: '7d' }) : res.sendStatus(404);
});
app.patch('/api/marks/:mid', (req, res) => {
  db.prepare('UPDATE marks SET label=? WHERE id=?').run(String(req.body.label || '').trim().slice(0, 100), req.params.mid);
  res.json({ ok: true });
});
app.delete('/api/marks/:mid', (req, res) => {
  fs.rmSync(path.join(MARKS, `${Number(req.params.mid)}.jpg`), { force: true });
  db.prepare('DELETE FROM marks WHERE id=?').run(req.params.mid);
  res.json({ ok: true });
});

app.post('/api/videos/:id/played', (req, res) => {
  // count=1 marks a new viewing (the first play after opening the video); later plays only refresh the timestamp
  db.prepare('UPDATE videos SET last_played=?, plays=plays+? WHERE id=?').run(Date.now(), req.query.count === '1' ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

// bulk edit: one request changes many videos. Everything is optional.
// { ids, addTags[], removeTags[], addPerformers[], removePerformers[], favorite: true|false, playlist: id }
app.post('/api/videos/bulk', (req, res) => {
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger))].slice(0, 5000);
  if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });
  const names = (x, clean) => [...new Set((Array.isArray(x) ? x : []).map(clean).filter(Boolean))].slice(0, 100);
  const tagN = (n) => String(n || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 60);
  const addT = names(b.addTags, tagN), remT = names(b.removeTags, tagN), addP = names(b.addPerformers, cleanName), remP = names(b.removePerformers, cleanName);
  const live = ids.filter((i) => db.prepare('SELECT 1 FROM videos WHERE id=?').get(i));
  db.exec('BEGIN');
  try {
    for (const id of live) {
      for (const t of addT) addTag(id, t);
      for (const t of remT) db.prepare('DELETE FROM video_tags WHERE video_id=? AND tag_id=(SELECT id FROM tags WHERE name=?)').run(id, t);
      for (const n of addP) {
        db.prepare('INSERT OR IGNORE INTO performers(name) VALUES(?)').run(n);
        db.prepare('INSERT OR IGNORE INTO video_performers SELECT ?, id FROM performers WHERE name=?').run(id, n);
      }
      for (const n of remP) db.prepare('DELETE FROM video_performers WHERE video_id=? AND performer_id=(SELECT id FROM performers WHERE name=?)').run(id, n);
      if (typeof b.favorite === 'boolean') db.prepare('UPDATE videos SET favorite=? WHERE id=?').run(+b.favorite, id);
      if (b.playlist && db.prepare('SELECT 1 FROM playlists WHERE id=?').get(b.playlist)) {
        const pos = db.prepare('SELECT COALESCE(MAX(pos),0)+1 p FROM playlist_videos WHERE playlist_id=?').get(b.playlist).p;
        db.prepare('INSERT OR IGNORE INTO playlist_videos VALUES(?,?,?)').run(b.playlist, id, pos);
      }
    }
    if (remT.length) db.prepare('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM video_tags)').run();
    if (remP.length) prunePerformers();
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* none open */ } console.error('bulk edit failed', e); return res.status(500).json({ error: 'Bulk edit failed' }); }
  res.json({ ok: true, changed: live.length });
});
app.post('/api/videos/:id/tags', (req, res) => { addTag(req.params.id, req.body.name); res.json({ ok: true }); });
app.delete('/api/videos/:id/tags/:name', (req, res) => {
  db.prepare('DELETE FROM video_tags WHERE video_id=? AND tag_id=(SELECT id FROM tags WHERE name=?)').run(req.params.id, req.params.name);
  db.prepare('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM video_tags)').run();
  res.json({ ok: true });
});

// performers: people who appear in a video (separate from tags)
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f,]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
app.post('/api/videos/:id/performers', (req, res) => {
  const name = cleanName(req.body.name), id = Number(req.params.id);
  if (!name || !db.prepare('SELECT 1 FROM videos WHERE id=?').get(id)) return res.sendStatus(400);
  db.prepare('INSERT OR IGNORE INTO performers(name) VALUES(?)').run(name);
  db.prepare('INSERT OR IGNORE INTO video_performers SELECT ?, id FROM performers WHERE name=?').run(id, name);
  res.json({ ok: true });
});
// performers that no longer appear in any video are forgotten, along with their photo
const prunePerformers = () => {
  for (const r of db.prepare('SELECT id FROM performers WHERE id NOT IN (SELECT performer_id FROM video_performers)').all()) fs.rmSync(path.join(PHOTOS, `${r.id}.jpg`), { force: true });
  db.prepare('DELETE FROM performers WHERE id NOT IN (SELECT performer_id FROM video_performers)').run();
};
app.delete('/api/videos/:id/performers/:name', (req, res) => {
  db.prepare('DELETE FROM video_performers WHERE video_id=? AND performer_id=(SELECT id FROM performers WHERE name=?)').run(req.params.id, req.params.name);
  prunePerformers();
  res.json({ ok: true });
});
// A performer's picture is the photo saved for them (a frame grabbed in Edit video → Performer photo). Until one is saved
// it falls back to a video thumbnail: a favorite video if there is one, otherwise the earliest added.
app.get('/api/performers', (_req, res) => {
  const rows = db.prepare(
    `SELECT p.id, p.name, p.photo_at, v.id vid, v.thumb_at FROM performers p JOIN video_performers vp ON vp.performer_id=p.id
     JOIN videos v ON v.id=vp.video_id AND v.missing=0 ORDER BY p.name COLLATE NOCASE, v.favorite DESC, v.id`).all();
  const out = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last.id === r.id) last.n++;
    else out.push({ id: r.id, name: r.name, n: 1, vid: r.vid, thumb_at: r.thumb_at, photo_at: fs.existsSync(path.join(PHOTOS, `${r.id}.jpg`)) ? r.photo_at || 1 : 0 });
  }
  res.json(out);
});
app.get('/api/performers/:id/photo', (req, res) => {
  const f = path.join(PHOTOS, `${Number(req.params.id)}.jpg`);
  fs.existsSync(f) ? res.sendFile(f, { maxAge: '7d' }) : res.sendStatus(404);
});
app.post('/api/performers/photo', express.raw({ type: 'image/*', limit: '4mb' }), (req, res) => {
  const p = db.prepare('SELECT id FROM performers WHERE name=?').get(cleanName(req.query.name));
  if (!p) return res.sendStatus(404);
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.sendStatus(400);
  fs.writeFileSync(path.join(PHOTOS, `${p.id}.jpg`), req.body);
  db.prepare('UPDATE performers SET photo_at=? WHERE id=?').run(Date.now(), p.id);
  res.json({ ok: true });
});
app.delete('/api/performers/photo', (req, res) => { // back to the automatic thumbnail
  const p = db.prepare('SELECT id FROM performers WHERE name=?').get(cleanName(req.query.name));
  if (!p) return res.sendStatus(404);
  fs.rmSync(path.join(PHOTOS, `${p.id}.jpg`), { force: true });
  db.prepare('UPDATE performers SET photo_at=0 WHERE id=?').run(p.id);
  res.json({ ok: true });
});

// Tags A–Z. With ?selected=a,b (and optionally ?fav=1) each count is how many videos in that selection also carry the tag,
// so picking a tag narrows every other tag's number; tags no remaining video shares are left out.
app.get('/api/tags', (req, res) => {
  const sel = String(req.query.selected || '').split(',').map((t) => t.trim()).filter(Boolean);
  const where = ['v.missing=0'], args = [];
  if (req.query.fav) where.push('v.favorite=1');
  for (const t of sel) { where.push('EXISTS(SELECT 1 FROM video_tags x JOIN tags xt ON xt.id=x.tag_id WHERE x.video_id=v.id AND xt.name=?)'); args.push(t); }
  const rows = db.prepare(`SELECT t.name, COUNT(*) n FROM tags t JOIN video_tags vt ON vt.tag_id=t.id JOIN videos v ON v.id=vt.video_id WHERE ${where.join(' AND ')} GROUP BY t.id ORDER BY t.name COLLATE NOCASE`).all(...args);
  for (const t of sel) if (!rows.some((r) => r.name === t)) rows.push({ name: t, n: 0 }); // a selected tag always stays listed so it can be unselected
  res.json(rows.sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base' })));
});

app.get('/api/playlists', (_req, res) => {
  const rows = db.prepare('SELECT p.id, p.name, COUNT(v.id) n FROM playlists p LEFT JOIN playlist_videos pv ON pv.playlist_id=p.id LEFT JOIN videos v ON v.id=pv.video_id AND v.missing=0 GROUP BY p.id ORDER BY p.name COLLATE NOCASE').all();
  const cov = db.prepare('SELECT v.id, v.thumb_at t FROM playlist_videos pv JOIN videos v ON v.id=pv.video_id AND v.missing=0 WHERE pv.playlist_id=? ORDER BY pv.pos LIMIT 4');
  res.json(rows.map((r) => ({ ...r, covers: cov.all(r.id) }))); // up to 4 videos whose thumbnails make the tile's collage
});
app.post('/api/playlists', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.sendStatus(400);
  res.json({ id: Number(db.prepare('INSERT INTO playlists(name) VALUES(?)').run(name).lastInsertRowid), name });
});
app.delete('/api/playlists/:id', (req, res) => {
  db.prepare('DELETE FROM playlist_videos WHERE playlist_id=?').run(req.params.id);
  db.prepare('DELETE FROM playlists WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
app.post('/api/playlists/:id/videos', (req, res) => {
  const pos = db.prepare('SELECT COALESCE(MAX(pos),0)+1 p FROM playlist_videos WHERE playlist_id=?').get(req.params.id).p;
  db.prepare('INSERT OR IGNORE INTO playlist_videos VALUES(?,?,?)').run(req.params.id, req.body.videoId, pos);
  res.json({ ok: true });
});
app.post('/api/playlists/:id/videos/remove', (req, res) => { // bulk remove
  const ids = (Array.isArray(req.body.videoIds) ? req.body.videoIds : []).map(Number).filter(Number.isFinite);
  if (ids.length) db.prepare(`DELETE FROM playlist_videos WHERE playlist_id=? AND video_id IN (${ids.map(() => '?').join(',')})`).run(req.params.id, ...ids);
  res.json({ ok: true, removed: ids.length });
});
app.delete('/api/playlists/:id/videos/:vid', (req, res) => {
  db.prepare('DELETE FROM playlist_videos WHERE playlist_id=? AND video_id=?').run(req.params.id, req.params.vid);
  res.json({ ok: true });
});

app.post('/api/videos/:id/thumb', express.raw({ type: 'image/*', limit: '8mb' }), (req, res) => {
  const id = Number(req.params.id);
  if (!Buffer.isBuffer(req.body) || !req.body.length || !db.prepare('SELECT 1 FROM videos WHERE id=?').get(id)) return res.sendStatus(400);
  fs.writeFileSync(path.join(THUMBS, `${id}.jpg`), req.body);
  db.prepare('UPDATE videos SET thumb_at=?, thumb_custom=1 WHERE id=?').run(Date.now(), id);
  res.json({ ok: true });
});

let rebuild = { running: false, done: 0, total: 0 };
app.get('/api/thumbs/status', (_req, res) => res.json(rebuild));
app.post('/api/thumbs/rebuild', (_req, res) => { // skips thumbnails the user picked by hand
  if (!rebuild.running) (async () => {
    const rows = db.prepare('SELECT id,path,duration FROM videos WHERE missing=0 AND thumb_custom=0').all();
    rebuild = { running: true, done: 0, total: rows.length };
    for (const r of rows) { await makeThumb(r.id, r.path, r.duration); rebuild.done++; }
    rebuild.running = false;
  })();
  res.json({ ok: true });
});

app.get('/api/scan', (_req, res) => res.json({ ...scan, repair: repairState.running ? { phase: repairState.phase, done: repairState.done, total: repairState.total } : null }));
app.post('/api/scan', (_req, res) => { doScan('manual'); res.json({ started: true }); });
app.post('/api/scan/cancel', (_req, res) => { if (scan.running) { scan.cancel = true; rescanRequested = false; } res.json({ ok: true }); });
app.post('/api/repair/cancel', (_req, res) => { if (repairState.running) repairState.cancel = true; res.json({ ok: true }); });
app.get('/api/repair', (_req, res) => {
  const n = (q) => db.prepare(q).get().n;
  res.json({ ...repairState, need: {
    durations: n("SELECT COUNT(*) n FROM videos WHERE missing=0 AND (duration IS NULL OR duration=0)"),
    thumbs: (() => { const have = idsIn(THUMBS); return db.prepare('SELECT id FROM videos WHERE missing=0').all().filter((r) => !have.has(r.id)).length; })(),
    previews: (() => { const have = idsIn(SPRITES); return db.prepare('SELECT id FROM videos WHERE missing=0 AND duration>0').all().filter((r) => !have.has(r.id)).length; })() } });
});
app.post('/api/repair', (_req, res) => { repairLibrary({ manual: true }); res.json({ started: true }); });

// sendFile handles HTTP Range requests, so seeking works
app.get('/api/stream/:id', (req, res) => {
  const r = db.prepare('SELECT path FROM videos WHERE id=? AND missing=0').get(req.params.id);
  r ? res.sendFile(r.path) : res.sendStatus(404);
});

app.use('/thumbs', express.static(THUMBS, { maxAge: '7d' }));
const dist = path.join(here, '../web/dist');
app.use(express.static(dist));
app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));

// Optional HTTPS: point HTTPS_CERT / HTTPS_KEY at a certificate, or drop cert.pem + key.pem into the data folder.
// A secure address is what lets a phone keep voomy's launch screen available when the server can't be reached.
const certFile = process.env.HTTPS_CERT || path.join(DATA_DIR, 'cert.pem');
const keyFile = process.env.HTTPS_KEY || path.join(DATA_DIR, 'key.pem');
let tlsOpts = null;
try { if (fs.existsSync(certFile) && fs.existsSync(keyFile)) tlsOpts = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }; }
catch (e) { console.warn('Could not read the HTTPS certificate, serving plain HTTP:', e.message); }
(tlsOpts ? https.createServer(tlsOpts, app) : http.createServer(app)).listen(PORT, '0.0.0.0', () => {
  console.log(`voomy: ${tlsOpts ? 'https' : 'http'}://localhost:${PORT}  (default media folder: ${MEDIA_DIR})`);
  // first run: seed the scan list from the CLI arg / MEDIA_DIR / ~/Videos; afterwards Settings owns it
  if (getS('dirs') === undefined && fs.existsSync(MEDIA_DIR)) setS('dirs', JSON.stringify([MEDIA_DIR]));
  if (process.env.APP_PASSWORD && !getS('pw')) setS('pw', hashPw(process.env.APP_PASSWORD)); // optional headless setup
  setImmediate(() => { try { for (const t of ['videos', 'video_tags', 'tags', 'video_performers', 'performers', 'playlist_videos']) db.prepare(`SELECT COUNT(*), MAX(rowid) FROM ${t}`).get(); db.prepare('SELECT SUM(LENGTH(title)+LENGTH(path)) FROM videos').get(); } catch { /* warming is optional */ } }); // pull the database into memory now, not on the first slow click
  if (!getDirs().length) console.warn('No scan folders yet: add one in Settings.');
  else if (process.env.SCAN_ON_START === '1') doScan('start'); // opt-in (headless setups); normally scanning is manual
  else console.log('Scanning is manual: press “Scan now” in Settings to look for new videos.');
  if (!getS('pw')) console.log('No password set yet: open the app to create one.');
  if (!tlsOpts) console.log('Tip: phones only keep voomy\'s launch screen for offline use on an https address (see the README).');
});
