'use strict';

// Browserversion von KabelBox TV: holt die Sender per RTSP/RTP von der FRITZ!Box, wandelt sie mit ffmpeg
// in HLS um und liefert Weboberfläche, Senderlisten und Programmführer aus. Browser können weder RTSP
// noch (meist) MPEG-2/MP2 abspielen, deshalb läuft pro Sender ein ffmpeg im Container.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { openStream, describeTuners, Epg, parseM3U } = require('../service/epg');

const FRITZ_HOST = process.env.FRITZBOX_HOST || '192.168.177.1';
const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const HLS_DIR = process.env.HLS_DIR || path.join(os.tmpdir(), 'kabelbox-hls');
const MAX_STREAMS = Number(process.env.MAX_STREAMS) || 3; // die Box hat 4 Tuner, einer bleibt für EPG und andere Geräte

const LISTS = ['tvhd', 'tvsd', 'radio'];
const IDLE_MS = 30000;          // so lange ohne Abruf, dann wird der Tuner frei
const NO_DATA_MS = 15000;       // so lange ohne Daten von der Box gilt der Stream als tot
const START_TIMEOUT_MS = 25000;
const MAX_BUFFERED = 16 * 1024 * 1024; // mehr Rückstau zu ffmpeg verwirft Daten statt den Speicher zu füllen
const PROBE_MAX_BYTES = 16 * 1024 * 1024;
const SEGMENTS_BEFORE_START = 2;
const EPG_DWELL_MS = 12000;
const EPG_INTERVAL_MS = 6 * 3600000;
const EPG_RETRY_MS = 10 * 60000; // nach einem Abbruch wegen belegter Tuner

const ROOT = path.join(__dirname, '..');
const STATIC_ROOTS = [
  ['/logos/', path.join(ROOT, 'webos-app', 'logos')],
  ['/branding/', path.join(ROOT, 'branding')],
  ['/js/logos.js', path.join(ROOT, 'webos-app', 'js', 'logos.js')],
  ['/vendor/hls.min.js', path.join(path.dirname(require.resolve('hls.js/package.json')), 'dist', 'hls.min.js')],
  ['/', path.join(__dirname, 'public')]
];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml',
  '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t'
};

const logLines = [];
const sessions = new Map(); // id -> Sitzung
let epgRetry = null;

function note(msg) {
  logLines.push(`${new Date().toISOString()} ${msg}`);
  if (logLines.length > 60) logLines.shift();
  console.log(msg);
}

// ---------- Senderlisten ----------

// Senderlisten kommen als UTF-8; falls nicht (ungültige Bytes), als Latin-1 lesen statt Ersatzzeichen
function decodeText(buf) {
  const s = buf.toString('utf8');
  return s.includes('�') ? buf.toString('latin1') : s;
}

function fetchText(url, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve(decodeText(Buffer.concat(chunks))));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('Zeitüberschreitung')));
    req.on('error', reject);
  });
}

const listCache = new Map(); // Liste -> { channels, fetched }

async function fetchList(list) {
  const c = listCache.get(list);
  if (c && Date.now() - c.fetched < 10 * 60000) return c.channels;
  try {
    const channels = parseM3U(await fetchText(`http://${FRITZ_HOST}/dvb/m3u/${list}.m3u`, 6000));
    listCache.set(list, { channels, fetched: Date.now() });
    return channels;
  } catch (e) {
    if (c) return c.channels; // Box kurz nicht erreichbar: alte Liste ist besser als keine
    throw e;
  }
}

async function fetchAllChannels() {
  const all = [];
  for (const list of LISTS) all.push(...await fetchList(list));
  return all;
}

// ---------- Programmführer ----------

fs.mkdirSync(DATA_DIR, { recursive: true });

const epg = new Epg({
  fetchAllChannels,
  dwellMs: EPG_DWELL_MS,
  intervalMs: EPG_INTERVAL_MS,
  canScan: () => ![...sessions.values()].some((s) => !s.running), // keinen Tuner nehmen, während ein Sender startet
  cacheFile: path.join(DATA_DIR, 'epg.json'),
  log: note
});

function retryEpgLater() {
  clearTimeout(epgRetry);
  epgRetry = setTimeout(() => epg.scanAll(), EPG_RETRY_MS);
}

function epgStatus() {
  return { scanning: epg.scanning, updated: epg.updated, channels: epg.channelKey.size };
}

const brief = (e) => e && { title: e.title, start: e.start, end: e.end };

// ---------- ffmpeg ----------

function pickAudio(streams) {
  const audio = streams.filter((s) => s.codec_type === 'audio' && s.channels > 0);
  return audio.find((s) => !(s.disposition && s.disposition.visual_impaired)) || audio[0] || null;
}

function isInterlaced(video) {
  return !!video.field_order && !['progressive', 'unknown'].includes(video.field_order);
}

// Liest aus den ersten Daten des Streams, was gesendet wird. Die Chunks bekommt danach ffmpeg.
function probeStream(session) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffprobe', ['-v', 'error', '-f', 'mpegts', '-analyzeduration', '3000000', '-probesize', '8000000',
      '-i', 'pipe:0', '-show_streams', '-of', 'json'], { stdio: ['pipe', 'pipe', 'pipe'] });
    session.proc = ff;
    let out = '';
    ff.stdout.on('data', (d) => { out += d; });
    ff.stderr.resume();
    ff.stdin.on('error', () => {});
    ff.on('error', reject);
    ff.on('close', () => {
      session.probeSink = null;
      try {
        resolve(JSON.parse(out).streams || []);
      } catch {
        reject(new Error('Stream nicht lesbar'));
      }
    });
    session.probeSink = (chunk) => ff.stdin.write(chunk);
  });
}

function ffmpegArgs(streams, dir) {
  const video = streams.find((s) => s.codec_type === 'video' && s.width > 0);
  const audio = pickAudio(streams);
  if (!video && !audio) throw new Error('Kein Bild und kein Ton im Stream (verschlüsselter Sender?)');

  const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt',
    '-f', 'mpegts', '-analyzeduration', '2000000', '-probesize', '4000000', '-i', 'pipe:0'];
  let mode = 'nur Ton';
  if (video) {
    args.push('-map', `0:${video.index}`);
    if (video.codec_name === 'h264' && !isInterlaced(video)) {
      mode = `${video.codec_name} ${video.width}x${video.height} kopiert`;
      args.push('-c:v', 'copy');
    } else {
      // Browser zeigen Halbbilder ungefiltert oder gar nicht. SD läuft mit 50 Vollbildern, das ist
      // für Sport deutlich ruhiger. Bei HD reichen dem Prozessor 25, sonst wird es zu knapp für Echtzeit.
      const sd = video.height <= 576;
      const filter = isInterlaced(video) ? (sd ? 'yadif=mode=send_field' : 'yadif') : null;
      mode = `${video.codec_name} ${video.width}x${video.height} ${video.field_order || '?'} transkodiert`;
      if (filter) args.push('-vf', filter);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
        '-crf', '23', '-maxrate', sd ? '3500k' : '8000k', '-bufsize', sd ? '7000k' : '16000k',
        '-force_key_frames', 'expr:gte(t,n_forced*1)');
    }
  }
  if (audio) {
    args.push('-map', `0:${audio.index}`, '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '160k', '-af', 'aresample=async=1000');
  }
  args.push('-f', 'hls', '-hls_time', '1', '-hls_list_size', '10',
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist', '-hls_segment_type', 'mpegts',
    '-hls_segment_filename', path.join(dir, 'seg%06d.ts'), path.join(dir, 'index.m3u8'));
  return { args, mode, hasVideo: !!video };
}

function runFfmpeg(session, args) {
  const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  session.proc = ff;
  session.ffmpegIn = ff.stdin;
  ff.stdin.on('error', () => {});
  let lastErr = '';
  ff.stderr.on('data', (d) => { lastErr = String(d).trim().slice(-300); });
  ff.on('error', (e) => stopSession(session, `ffmpeg: ${e.message}`));
  ff.on('close', (code) => {
    session.ffmpegIn = null;
    if (!session.closed) stopSession(session, `ffmpeg beendet (${code}) ${lastErr}`);
  });
}

function waitForSegments(session) {
  const file = path.join(session.dir, 'index.m3u8');
  const end = Date.now() + START_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    (function check() {
      if (session.closed) return reject(new Error(session.closeReason || 'abgebrochen'));
      if (Date.now() > end) return reject(new Error('ffmpeg liefert kein Bild'));
      fs.readFile(file, 'utf8', (err, text) => {
        if (!err && (text.match(/^#EXTINF/gm) || []).length >= SEGMENTS_BEFORE_START) return resolve();
        setTimeout(check, 150);
      });
    })();
  });
}

// ---------- Sitzungen ----------

// Eine Tuner-Sitzung pro Sender; alle Browser, die denselben Sender sehen, teilen sie sich.
function startSession(url) {
  const session = {
    id: crypto.randomBytes(9).toString('hex'),
    url,
    clients: new Set(),
    dir: null,
    stream: null,
    opening: null,
    proc: null,
    probeSink: null,
    ffmpegIn: null,
    backlog: [],
    backlogBytes: 0,
    sniff: epg.watch(url),
    running: false,
    closed: false,
    closeReason: null,
    hasVideo: false,
    lastData: Date.now(),
    lastAccess: Date.now(),
    ready: null
  };
  session.dir = path.join(HLS_DIR, session.id);
  fs.mkdirSync(session.dir, { recursive: true });
  sessions.set(session.id, session);
  session.ready = runSession(session);
  session.ready.catch((e) => {
    note(`Stream ${session.id} fehlgeschlagen: ${e.message}`);
    stopSession(session, e.message);
  });
  return session;
}

function onPayload(session, buf) {
  session.lastData = Date.now();
  session.sniff.push(buf);
  const chunk = Buffer.from(buf); // der UDP-Puffer wird weiterverwendet
  if (session.backlog) {
    if (session.backlogBytes < PROBE_MAX_BYTES) {
      session.backlog.push(chunk);
      session.backlogBytes += chunk.length;
    }
    if (session.probeSink) session.probeSink(chunk);
  } else if (session.ffmpegIn && session.ffmpegIn.writableLength <= MAX_BUFFERED) {
    session.ffmpegIn.write(chunk);
  }
}

async function runSession(session) {
  const open = () => openStream(session.url, null, { onPayload: (buf) => onPayload(session, buf) });
  // Sind alle Tuner belegt, während der EPG-Scan läuft, gibt der Scan seinen Tuner ab
  session.opening = open().catch(async (e) => {
    if (!epg.scanning) throw e;
    note(`Stream ${session.id}: ${e.message} – EPG-Scan wird abgebrochen`);
    await epg.cancelScan();
    retryEpgLater();
    return open();
  });
  session.stream = await session.opening;
  if (session.closed) throw new Error('abgebrochen');

  const streams = await probeStream(session);
  if (session.closed) throw new Error('abgebrochen');
  const { args, mode, hasVideo } = ffmpegArgs(streams, session.dir);
  session.hasVideo = hasVideo;
  note(`Stream ${session.id}: ${mode}: ${session.url.replace(/pids=.*/, 'pids=…')}`);

  runFfmpeg(session, args);
  for (const chunk of session.backlog) session.ffmpegIn.write(chunk);
  session.backlog = null;

  await waitForSegments(session);
  session.running = true;
  session.lastAccess = Date.now();
}

async function stopSession(session, reason) {
  if (session.closed) return;
  session.closed = true;
  session.closeReason = reason;
  sessions.delete(session.id);
  session.running = true; // blockiert den EPG-Scan nicht mehr
  session.sniff.finish();
  note(`Stream ${session.id} beendet (${reason})`);
  if (session.proc) session.proc.kill('SIGKILL');
  const stream = await Promise.resolve(session.opening).catch(() => null);
  if (stream) await stream.close();
  fs.rm(session.dir, { recursive: true, force: true }, () => {});
}

async function detachClient(client, keep) {
  const stops = [];
  for (const s of sessions.values()) {
    if (s === keep || !s.clients.delete(client)) continue;
    if (s.clients.size === 0) stops.push(stopSession(s, 'kein Zuschauer mehr'));
  }
  await Promise.all(stops);
}

// Tuner freigeben, wenn ein Browser weg ist, ohne sich abzumelden, oder von der Box nichts mehr kommt
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (s.running && now - s.lastAccess > IDLE_MS) stopSession(s, 'keine Abrufe mehr');
    else if (now - s.lastData > NO_DATA_MS) stopSession(s, 'keine Daten von der FRITZ!Box');
  }
}, 2000).unref();

// ---------- HTTP ----------

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > 64 * 1024) { req.destroy(); reject(new Error('Anfrage zu groß')); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

async function handlePlay(req, res) {
  const { url, client } = await readJson(req);
  if (typeof client !== 'string' || !client) return sendJson(res, 400, { error: 'client fehlt' });
  // Nur Sender aus den Listen der Box, damit der Server kein offenes Relay ist
  const channels = await fetchAllChannels();
  if (!channels.some((ch) => ch.url === url)) return sendJson(res, 403, { error: 'Sender nicht in der Liste' });

  let session = [...sessions.values()].find((s) => s.url === url);
  await detachClient(client, session);
  session = [...sessions.values()].find((s) => s.url === url); // kann sich beim Warten geändert haben
  if (!session) {
    if (sessions.size >= MAX_STREAMS) {
      return sendJson(res, 503, { error: `Es laufen schon ${sessions.size} Sender gleichzeitig (Grenze ${MAX_STREAMS}).` });
    }
    session = startSession(url);
  }
  session.clients.add(client);
  try {
    await session.ready;
  } catch (e) {
    return sendJson(res, 502, { error: e.message });
  }
  sendJson(res, 200, { id: session.id, playlist: `/hls/${session.id}/index.m3u8`, video: session.hasVideo });
}

async function handleStop(req, res) {
  const { client } = await readJson(req);
  if (typeof client === 'string') await detachClient(client);
  sendJson(res, 200, { ok: true });
}

function handleHls(req, res, m) {
  const session = sessions.get(m[1]);
  if (!session) { res.writeHead(404); res.end(); return; }
  session.lastAccess = Date.now();
  const file = path.join(session.dir, m[2]);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)],
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

async function handleEpg(res, pathname) {
  let m;
  if ((m = pathname.match(/^\/api\/epg\/channel\/([\w-]+)$/))) {
    const url = Buffer.from(m[1], 'base64url').toString('utf8');
    return sendJson(res, 200, { events: epg.upcoming(url, 40).map((e) => Object.assign(brief(e), { text: e.text })) });
  }
  if ((m = pathname.match(/^\/api\/epg\/(\w+)$/)) && LISTS.includes(m[1])) {
    const out = {};
    for (const ch of await fetchList(m[1])) {
      const [now, next] = epg.upcoming(ch.url, 2);
      if (now) out[ch.url] = [brief(now), brief(next)];
    }
    return sendJson(res, 200, Object.assign(epgStatus(), { channels: out }));
  }
  return sendJson(res, 404, { error: 'unbekannt' });
}

function serveStatic(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { res.writeHead(400); res.end(); return; }
  if (decoded === '/') decoded = '/index.html';
  const [prefix, target] = STATIC_ROOTS.find(([p]) => decoded === p || (p.endsWith('/') && decoded.startsWith(p)));
  const file = prefix.endsWith('/') ? path.join(target, decoded.slice(prefix.length)) : target;
  if (prefix.endsWith('/') && !file.startsWith(target + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': prefix === '/' ? 'no-cache' : 'public, max-age=86400'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

async function handleRequest(req, res) {
  const pathname = req.url.split('?')[0];
  let m;
  if (req.method === 'POST' && pathname === '/api/play') return handlePlay(req, res);
  if (req.method === 'POST' && pathname === '/api/stop') return handleStop(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  if (pathname === '/status') {
    return sendJson(res, 200, {
      ok: true,
      node: process.version,
      fritzbox: FRITZ_HOST,
      streams: [...sessions.values()].map((s) => ({ id: s.id, running: s.running, clients: s.clients.size })),
      epg: epgStatus(),
      log: logLines
    });
  }
  if (pathname === '/tuners') return sendJson(res, 200, await describeTuners(FRITZ_HOST));
  if ((m = pathname.match(/^\/api\/channels\/(\w+)$/)) && LISTS.includes(m[1])) {
    return sendJson(res, 200, { channels: await fetchList(m[1]) });
  }
  if (pathname.startsWith('/api/epg/')) return handleEpg(res, pathname);
  if ((m = pathname.match(/^\/hls\/([0-9a-f]+)\/(index\.m3u8|seg\d+\.ts)$/))) return handleHls(req, res, m);
  return serveStatic(req, res, pathname);
}

// Reste eines früheren Laufs; das Verzeichnis selbst bleibt, im Container ist es ein tmpfs-Mount
fs.mkdirSync(HLS_DIR, { recursive: true });
for (const name of fs.readdirSync(HLS_DIR)) fs.rmSync(path.join(HLS_DIR, name), { recursive: true, force: true });

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    if (!res.headersSent) sendJson(res, 502, { error: e.message });
    else res.end();
  });
});
server.listen(PORT, '0.0.0.0', () => note(`KabelBox TV bereit auf Port ${PORT}, FRITZ!Box ${FRITZ_HOST}`));
epg.start(15000);

// EPG sichern und Tuner freigeben, sonst bleibt er an der Box bis zum RTSP-Timeout belegt
function shutdown() {
  epg.saveCacheSync();
  Promise.all([...sessions.values()].map((s) => stopSession(s, 'Server beendet'))).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
