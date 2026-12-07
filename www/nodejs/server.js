#!/usr/bin/env node
/*
 * Aulys music server — port dari mesin Auvalys (engine/net/InnerTube.kt, ClientProfile.kt, stream/StreamResolver.kt).
 * Auvalys © DAPZ.DEV, GPL-3.0. Karya turunan ini mengikuti lisensi yang sama.
 *
 * Kenapa perlu server: browser tidak boleh memanggil YouTube langsung (CORS) dan tidak bisa mengirim User-Agent klien
 * Apple yang dipakai Auvalys; URL audio YouTube juga terikat ke IP peminta, jadi byte audio harus lewat IP yang sama
 * dengan yang meminta alamatnya. Server ini melakukan keduanya.
 *
 *   node server.js            → http://127.0.0.1:3100  (juga menyajikan Aulys.html)
 *   PORT=8080 HOST=0.0.0.0 node server.js
 *
 * Perlu Node 18+. Tanpa paket tambahan.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const PORT = +process.env.PORT || 3100;
const HOST = process.env.HOST || '127.0.0.1';
const PAGE = process.env.AULYS_HTML || path.join(__dirname, 'Aulys.html');
// hanya untuk uji: arahkan semua host YouTube ke server tiruan
const ORIGIN_OVERRIDE = process.env.YT_ORIGIN_OVERRIDE || '';

/* ---------- profil klien (nilai persis dari ClientProfile.kt; YouTube mengubahnya dari waktu ke waktu) ---------- */
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const CLIENTS = {
  WEB_MUSIC: { clientName: 'WEB_REMIX', clientId: 67, clientVersion: '1.20260707.12.00', ua: CHROME_UA, host: 'music.youtube.com', fields: {} },
  VISION_OS: {
    clientName: 'VISIONOS', clientId: 101, clientVersion: '1.02', host: 'www.youtube.com',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    fields: { deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471' },
  },
  IOS_PRODUCER: {
    clientName: 'IOS_PRODUCER', clientId: 92, clientVersion: '0.147.945', host: 'www.youtube.com',
    ua: 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    fields: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
  },
};
const PLAYBACK_ORDER = ['VISION_OS', 'IOS_PRODUCER'];
if (process.env.YT_CLIENTS_JSON) { // ganti nilai tanpa mengubah kode, mis. '{"WEB_MUSIC":{"clientVersion":"1.2026..."}}'
  try { const o = JSON.parse(process.env.YT_CLIENTS_JSON); for (const k in o) Object.assign(CLIENTS[k] || (CLIENTS[k] = {}), o[k]); } catch (e) { console.error('YT_CLIENTS_JSON tidak terbaca:', e.message); }
}

const baseOf = (profile) => ORIGIN_OVERRIDE || 'https://' + profile.host;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- InnerTube.call ---------- */
let visitor = null; // pengunjung anonim yang diingat, seperti VisitorStore di Auvalys
async function visitorData(loc) {
  if (visitor) return visitor;
  try {
    const p = CLIENTS.WEB_MUSIC;
    const r = await fetch(baseOf(p) + '/youtubei/v1/visitor_id?prettyPrint=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': p.ua, 'x-youtube-client-name': String(p.clientId), 'x-youtube-client-version': p.clientVersion, origin: 'https://' + p.host },
      body: JSON.stringify({ context: { client: { clientName: p.clientName, clientVersion: p.clientVersion, hl: loc.hl, gl: loc.gl } } }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) { const j = await r.json(); visitor = (j.responseContext && j.responseContext.visitorData) || null; }
  } catch (e) { /* tanpa visitor tetap jalan */ }
  return visitor;
}

async function innerCall(clientKey, endpoint, body, query, loc) {
  const p = CLIENTS[clientKey];
  if (!p) throw new HttpError(400, 'klien tidak dikenal');
  loc = { hl: (loc && loc.hl) || 'id', gl: (loc && loc.gl) || 'ID' };
  const v = await visitorData(loc);
  const client = { clientName: p.clientName, clientVersion: p.clientVersion, hl: loc.hl, gl: loc.gl };
  if (v) client.visitorData = v;
  Object.assign(client, p.fields || {});
  const payload = { context: { client, user: { lockedSafetyMode: false } }, ...(body || {}) };
  const url = new URL(baseOf(p) + '/youtubei/v1/' + endpoint);
  url.searchParams.set('prettyPrint', 'false');
  for (const k in query || {}) url.searchParams.set(k, query[k]);
  const headers = {
    'content-type': 'application/json; charset=utf-8', 'user-agent': p.ua,
    'x-youtube-client-name': String(p.clientId), 'x-youtube-client-version': p.clientVersion,
    origin: 'https://' + p.host, referer: 'https://' + p.host + '/',
  };
  if (v) headers['x-goog-visitor-id'] = v;
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
  const text = await r.text();
  if (!r.ok) throw new HttpError(r.status, endpoint + ' dijawab HTTP ' + r.status + ': ' + text.slice(0, 200));
  let root; try { root = JSON.parse(text); } catch (e) { throw new HttpError(502, endpoint + ' tidak menjawab JSON'); }
  if (!v && root.responseContext && root.responseContext.visitorData) visitor = root.responseContext.visitorData;
  return root;
}

/* ---------- StreamResolver ---------- */
const at = (o, ...ks) => { for (const k of ks) { if (o == null) return undefined; o = o[k]; } return o; };

function parsePlayer(root, videoId, profile) {
  const status = at(root, 'playabilityStatus', 'status');
  if (status !== 'OK') throw new Error(at(root, 'playabilityStatus', 'reason') || status || 'tidak diketahui');
  const formats = (at(root, 'streamingData', 'adaptiveFormats') || [])
    .filter((f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/') && f.url)
    .map((f) => ({
      itag: f.itag, mimeType: f.mimeType, bitrate: f.bitrate || 0, url: f.url,
      contentLength: f.contentLength ? +f.contentLength : null,
      isOpus: /opus/i.test(f.mimeType),
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
  const videos = (at(root, 'streamingData', 'adaptiveFormats') || [])
    .filter((f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('video/') && f.url)
    .map((f) => ({
      itag: f.itag, mimeType: f.mimeType, bitrate: f.bitrate || 0, url: f.url,
      contentLength: f.contentLength ? +f.contentLength : null,
      height: f.height || 0, width: f.width || 0, isAvc: /avc1/i.test(f.mimeType),
    }));
  let expire = null;
  try { expire = +new URL(formats[0].url).searchParams.get('expire') || null; } catch (e) { /* tanpa expire */ }
  return {
    videoId, formats, videos, expiresAt: expire ? expire * 1000 : null, ua: profile.ua, client: profile.clientName,
    title: at(root, 'videoDetails', 'title') || null, author: at(root, 'videoDetails', 'author') || null,
    durationSec: +at(root, 'videoDetails', 'lengthSeconds') || null,
  };
}

async function answers(url, ua) {
  try {
    const r = await fetch(url + '&range=0-1023', { headers: { 'user-agent': ua }, signal: AbortSignal.timeout(10000) });
    r.body && r.body.cancel && r.body.cancel().catch(() => {});
    return r.status === 200 || r.status === 206;
  } catch (e) { return false; }
}

const streamCache = new Map(); // videoId → StreamSet
const inflight = new Map();
async function resolve(videoId, fresh) {
  const hit = streamCache.get(videoId);
  if (!fresh && hit && (!hit.expiresAt || hit.expiresAt - Date.now() > 120000)) return hit;
  if (inflight.has(videoId)) return inflight.get(videoId);
  const job = (async () => {
    const reasons = [];
    for (const key of PLAYBACK_ORDER) {
      const profile = CLIENTS[key];
      try {
        const root = await innerCall(key, 'player', {
          videoId, contentCheckOk: true, racyCheckOk: true,
          playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        }, null, null);
        const set = parsePlayer(root, videoId, profile);
        if (!set.formats.length) { reasons.push(profile.clientName + ': tanpa audio'); continue; }
        const oks = [];
        for (const f of set.formats) if (await answers(f.url, profile.ua)) oks.push(f);
        if (!oks.length) { reasons.push(profile.clientName + ': URL ditolak'); continue; }
        set.formats = oks;
        streamCache.set(videoId, set);
        if (streamCache.size > 300) streamCache.delete(streamCache.keys().next().value);
        return set;
      } catch (e) { reasons.push(profile.clientName + ': ' + e.message); }
    }
    throw new HttpError(502, 'tidak bisa diputar — ' + reasons.join('; '));
  })();
  inflight.set(videoId, job);
  try { return await job; } finally { inflight.delete(videoId); }
}

/* StreamSet.choose(): Opus bila diizinkan (lebih bagus di ukuran sama), lalu bitrate tertinggi */
function choose(set, wantOpus) {
  const opus = set.formats.filter((f) => f.isOpus), other = set.formats.filter((f) => !f.isOpus);
  const pool = wantOpus ? (opus.length ? opus : set.formats) : (other.length ? other : set.formats);
  return pool.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
}

const CHUNK = 4 * 1024 * 1024; // YouTube menahan unduhan tanpa batas; Auvalys membaca per rentang (RangedDataSource)
function chooseVideo(set, h, wantAvc) {
  const v = set.videos || [];
  if (!v.length) return null;
  const pool = wantAvc && v.some((f) => f.isAvc) ? v.filter((f) => f.isAvc) : (v.some((f) => !f.isAvc) ? v.filter((f) => !f.isAvc) : v);
  const ok = pool.filter((f) => f.height <= h);
  if (ok.length) return ok.reduce((a, b) => (b.height > a.height || (b.height === a.height && b.bitrate > a.bitrate) ? b : a));
  return pool.reduce((a, b) => (b.height < a.height ? b : a));
}
const streamAudio = (req, res, videoId, wantOpus) => streamMedia(req, res, videoId, (set) => choose(set, wantOpus));
async function streamMedia(req, res, videoId, pick) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const set = await resolve(videoId, attempt > 0);
    const fmt = pick(set);
    if (!fmt) throw new HttpError(404, 'format tidak tersedia');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const start = m && m[1] !== '' ? +m[1] : 0;
    let end = m && m[2] !== '' ? +m[2] : start + CHUNK - 1;
    end = Math.min(end, start + CHUNK - 1);
    if (fmt.contentLength) end = Math.min(end, fmt.contentLength - 1);
    let up;
    try {
      up = await fetch(fmt.url, { headers: { 'user-agent': set.ua, range: 'bytes=' + start + '-' + end }, signal: AbortSignal.timeout(20000) });
    } catch (e) { if (attempt === 0) { streamCache.delete(videoId); continue; } throw new HttpError(502, 'sumber audio tidak terjangkau'); }
    if (up.status === 403 || up.status === 410) { up.body && up.body.cancel().catch(() => {}); streamCache.delete(videoId); if (attempt === 0) continue; throw new HttpError(502, 'alamat audio ditolak'); }
    if (up.status !== 200 && up.status !== 206) { up.body && up.body.cancel().catch(() => {}); throw new HttpError(502, 'sumber audio menjawab ' + up.status); }
    const headers = {
      'content-type': fmt.mimeType.split(';')[0], 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600',
      'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range,content-length',
    };
    const cr = up.headers.get('content-range');
    if (up.status === 206 && cr) { headers['content-range'] = cr; const len = up.headers.get('content-length'); if (len) headers['content-length'] = len; res.writeHead(206, headers); }
    else { const len = up.headers.get('content-length'); if (len) headers['content-length'] = len; res.writeHead(200, headers); }
    if (req.method === 'HEAD') { res.end(); up.body && up.body.cancel().catch(() => {}); return; }
    const body = Readable.fromWeb(up.body);
    res.on('close', () => body.destroy());
    body.on('error', () => res.destroy());
    body.pipe(res);
    return;
  }
}

/* ---------- HTTP ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,HEAD,OPTIONS', 'access-control-allow-headers': 'content-type,range', 'access-control-expose-headers': 'content-range,content-length' };
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS }); res.end(JSON.stringify(obj)); };
const readBody = (req, max = 64 * 1024) => new Promise((ok, no) => {
  let n = 0; const parts = [];
  req.on('data', (c) => { n += c.length; if (n > max) { no(new HttpError(413, 'terlalu besar')); req.destroy(); } else parts.push(c); });
  req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
  req.on('error', no);
});
const ID = /^[A-Za-z0-9_-]{11}$/;
const ENDPOINT = /^[a-z_]+(\/[a-z_]+)*$/;

/* ---------- proxy sampul: opsi terakhir bila browser ditolak YouTube (referrer / ukuran tidak tersedia) ---------- */
const IMG_HOST = /^(?:[a-z0-9-]+\.)*(?:googleusercontent\.com|ggpht\.com|ytimg\.com)$/i;
const imgCache = new Map(); // url → { type, buf }
async function fetchImage(u) {
  const hit = imgCache.get(u);
  if (hit) return hit;
  const r = await fetch(u, { headers: { 'user-agent': CHROME_UA, accept: 'image/avif,image/webp,image/*,*/*;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
  const type = (r.headers.get('content-type') || '').split(';')[0];
  if (!r.ok || !type.startsWith('image/')) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4 * 1024 * 1024) return null;
  const v = { type, buf };
  imgCache.set(u, v);
  if (imgCache.size > 400) imgCache.delete(imgCache.keys().next().value);
  return v;
}
async function proxyImage(req, res, url) {
  const cands = [];
  const u = url.searchParams.get('u');
  const v = url.searchParams.get('v');
  if (u) {
    let p; try { p = new URL(u); } catch (e) { throw new HttpError(400, 'url tidak valid'); }
    if (p.protocol !== 'https:' || !IMG_HOST.test(p.hostname)) throw new HttpError(400, 'host gambar tidak diizinkan');
    cands.push(p.href);
  }
  if (v && ID.test(v)) for (const n of ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault']) cands.push('https://i.ytimg.com/vi/' + v + '/' + n + '.jpg');
  if (!cands.length) throw new HttpError(400, 'parameter u atau v diperlukan');
  for (const c of cands) {
    let img = null;
    try { img = await fetchImage(c); } catch (e) { /* coba kandidat berikut */ }
    if (!img) continue;
    res.writeHead(200, { 'content-type': img.type, 'content-length': img.buf.length, 'cache-control': 'public, max-age=86400', ...CORS });
    return res.end(req.method === 'HEAD' ? undefined : img.buf);
  }
  throw new HttpError(404, 'sampul tidak ditemukan');
}

/* LYRICS-BEGIN ============ Agregator lirik multi-penyedia ============ */
const LY_ENC = encodeURIComponent;
const lySleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function lyGet(url, text) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': CHROME_UA, accept: 'application/json,text/plain,*/*' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const t = await r.text();
    if (text) return t;
    try { return JSON.parse(t); } catch (e) { return null; }
  } catch (e) { return null; }
}
const lyClean = (s) => String(s || '').replace(/\s*[\(\[\{][^\)\]\}]*(official|video|audio|lyric|lirik|mv\b|clip|remaster|karaoke|visualizer|feat|ft\.|live)[^\)\]\}]*[\)\]\}]/ig, '').replace(/\s*-\s*topic$/i, '').replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '').replace(/\s+/g, ' ').trim();
const lyNorm = (s) => lyClean(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function lyArtists(artist) {
  const out = [];
  [artist].concat(String(artist || '').split(/\s*(?:,|&|\bx\b|\bdan\b|\band\b|feat\.?|ft\.?)\s*/i)).forEach((a) => { a = lyClean(a); if (a && !out.includes(a)) out.push(a); });
  return out;
}
const lyXmlDec = (s) => String(s).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/* --- normalisasi: lines = [{t,e,txt,words?:[{t,e,txt}]}] (detik) --- */
function lyFinish(lines) {
  lines = lines.filter((l) => l && l.txt && isFinite(l.t)).sort((a, b) => a.t - b.t);
  for (let i = 0; i < lines.length; i++) if (!(lines[i].e > lines[i].t)) lines[i].e = i + 1 < lines.length ? lines[i + 1].t : lines[i].t + 5;
  return lines;
}
function lyParseLrc(text) {
  const out = [], blanks = []; const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((line) => {
    const times = []; let m; re.lastIndex = 0;
    while ((m = re.exec(line))) times.push(+m[1] * 60 + +m[2] + (m[3] ? parseFloat('0.' + m[3]) : 0));
    const txt = line.replace(re, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
    if (times.length && txt) times.forEach((t) => out.push({ t, txt }));
    else if (times.length) times.forEach((t) => blanks.push(t)); // baris LRC kosong = penanda akhir baris di atasnya
  });
  const lines = lyFinish(out);
  // be = detik baris kosong pertama sesudah baris ini (dipakai titik jeda instrumental di Now Playing, seperti Auvalys)
  blanks.sort((x, y) => x - y);
  for (let i = 0; i < lines.length; i++) {
    const t1 = i + 1 < lines.length ? lines[i + 1].t : Infinity;
    const b = blanks.find((x) => x > lines[i].t && x < t1);
    if (b !== undefined) lines[i].be = b;
  }
  return lines;
}
/* --- TTML (Apple Music / BetterLyrics) --- */
function lyClock(s) {
  if (s == null) return null; s = String(s).trim();
  if (/s$/.test(s)) { const v = parseFloat(s); return isNaN(v) ? null : v; }
  const p = s.split(':').map(Number); if (!p.length || p.some(isNaN)) return null;
  return p.reduce((a, x) => a * 60 + x, 0);
}
const lyAttr = (attrs, name) => { const m = new RegExp('(?:^|\\s)(?:[\\w]+:)?' + name + '="([^"]*)"').exec(attrs); return m ? m[1] : null; };
function lyParseTtml(xml) {
  const lines = []; let anyWord = false;
  const pre = /<p\b([^>]*)>([\s\S]*?)<\/p>/g; let pm;
  while ((pm = pre.exec(xml))) {
    const t = lyClock(lyAttr(pm[1], 'begin')); if (t == null) continue;
    let e = lyClock(lyAttr(pm[1], 'end'));
    let inner = pm[2].replace(/<span\b[^>]*role="x-(?:translation|roman)"[^>]*>[\s\S]*?<\/span>/gi, '');
    const sre = /<span\b([^>]*\bbegin="[^"]*"[^>]*)>([^<]*)<\/span>/g; let sm, last = 0; const words = [];
    while ((sm = sre.exec(inner))) {
      const gap = inner.slice(last, sm.index).replace(/<[^>]*>/g, ''); last = sre.lastIndex;
      if (words.length && /\s/.test(gap)) words[words.length - 1].txt += ' ';
      const wt = lyClock(lyAttr(sm[1], 'begin')), we = lyClock(lyAttr(sm[1], 'end'));
      const txt = lyXmlDec(sm[2]); if (wt == null || !txt) continue;
      words.push({ t: wt, e: we == null ? wt : we, txt });
    }
    if (words.length) {
      anyWord = true;
      const txt = words.map((w) => w.txt).join('').replace(/\s+/g, ' ').trim();
      if (txt) lines.push({ t, e: e == null ? words[words.length - 1].e : e, txt, words });
    } else {
      const txt = lyXmlDec(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
      if (txt) lines.push({ t, e, txt });
    }
  }
  const out = lyFinish(lines);
  return out.length ? { kind: anyWord ? 'word' : 'line', lines: out } : null;
}
/* --- LyricsPlus / KPoe JSON --- */
function lyNormLyricsPlus(j) {
  const arr = Array.isArray(j && j.lyrics) ? j.lyrics : (j && j.data && Array.isArray(j.data.lyrics) ? j.data.lyrics : null);
  if (!arr || !arr.length) return null;
  const lines = []; let anyWord = false;
  for (const l of arr) {
    const t0 = l.time != null ? l.time : l.startTime; if (t0 == null) continue;
    const t = t0 / 1000; let e = l.endTime != null ? l.endTime / 1000 : (l.duration != null ? (t0 + l.duration) / 1000 : null);
    const syl = Array.isArray(l.syllabus) ? l.syllabus : [];
    const hasPart = syl.some((s) => 'part' in s);
    const words = syl.filter((s) => s && s.text != null && s.time != null).map((s, i, a) => ({
      t: s.time / 1000, e: s.duration != null ? (s.time + s.duration) / 1000 : s.time / 1000,
      txt: String(s.text) + (hasPart && !s.part && i < a.length - 1 ? ' ' : ''),
    }));
    let txt = String(l.text != null && String(l.text).trim() ? l.text : words.map((w) => w.txt).join('')).replace(/\s+/g, ' ').trim();
    if (!txt) continue;
    if (words.length) { anyWord = true; lines.push({ t, e, txt, words }); } else lines.push({ t, e, txt });
  }
  const out = lyFinish(lines);
  if (!out.length) return null;
  const typ = String(j.type || '').toLowerCase();
  return { kind: anyWord && typ !== 'line' ? 'word' : (anyWord ? 'word' : 'line'), lines: out };
}

/* --- penyedia --- */
async function pBetterLyrics(q) {
  const qs = 's=' + LY_ENC(q.title) + '&a=' + LY_ENC(q.artist) + (q.album ? '&al=' + LY_ENC(q.album) : '') + (q.duration ? '&d=' + q.duration : '') + (q.videoId ? '&videoId=' + q.videoId : '');
  for (const base of ['https://lyrics-api.boidu.dev', 'https://api.betterlyrics.org']) {
    const j = await lyGet(base + '/getLyrics?' + qs);
    const ttml = j && (j.ttml || j.lyrics);
    if (typeof ttml === 'string' && /<tt[\s>]/.test(ttml)) { const r = lyParseTtml(ttml); if (r) return r; }
  }
  return null;
}
const LP_HOSTS = ['https://lyricsplus.prjktla.my.id', 'https://lyricsplus.binimum.org', 'https://lyricsplus.atomix.one', 'https://lyricsplus.prjktla.workers.dev'];
async function pLyricsPlus(q) {
  const qs = 'title=' + LY_ENC(q.title) + '&artist=' + LY_ENC(q.artist) + (q.album ? '&album=' + LY_ENC(q.album) : '') + (q.duration ? '&duration=' + q.duration : '') + '&source=apple,lyricsplus,musixmatch,spotify,musixmatch-word';
  const tries = LP_HOSTS.map(async (b) => { const j = await lyGet(b + '/v2/lyrics/get?' + qs); const r = j && lyNormLyricsPlus(j); if (!r) throw new Error('x'); return r; });
  try { return await Promise.any(tries); } catch (e) { return null; }
}
async function pLrclib(q) {
  const API = 'https://lrclib.net/api/'; const T = lyClean(q.title); const arts = lyArtists(q.artist); const A = arts[0] || ''; const dur = q.duration || 0;
  const cands = []; const add = (x) => { if (x && (x.syncedLyrics || x.plainLyrics)) cands.push(x); };
  const good = (c) => c.syncedLyrics && (!dur || !c.duration || Math.abs(c.duration - dur) <= 8);
  for (const a of arts.slice(0, 2)) {
    let j = dur ? await lyGet(API + 'get?artist_name=' + LY_ENC(a) + '&track_name=' + LY_ENC(T) + '&duration=' + dur) : null;
    if (!j) j = await lyGet(API + 'get?artist_name=' + LY_ENC(a) + '&track_name=' + LY_ENC(T));
    add(j); if (cands.some(good)) break;
  }
  if (!cands.some(good)) {
    for (const u of [API + 'search?track_name=' + LY_ENC(T) + (A ? '&artist_name=' + LY_ENC(A) : ''), API + 'search?q=' + LY_ENC((A ? A + ' ' : '') + T), API + 'search?q=' + LY_ENC(T)]) {
      const s = await lyGet(u); if (Array.isArray(s)) s.forEach(add); if (cands.some(good)) break;
    }
  }
  const nt = lyNorm(T);
  const titleOk = (c) => { const ct = lyNorm(c.trackName || ''); return !ct || ct === nt || ct.includes(nt) || nt.includes(ct); };
  const dd = (c) => (dur && c.duration) ? Math.abs(c.duration - dur) : 0;
  const score = (c) => { let s = c.syncedLyrics ? 1000 : 0; const d = dd(c); s -= Math.min(d, 60) * (d > 6 ? 12 : 3); const ct = lyNorm(c.trackName || ''), ca = lyNorm(c.artistName || ''); if (ct === nt) s += 120; else if (ct && (ct.includes(nt) || nt.includes(ct))) s += 50; if (ca && arts.some((a) => { const x = lyNorm(a); return x && (ca.includes(x) || x.includes(ca)); })) s += 60; return s; };
  const pick = cands.filter((c) => titleOk(c) && dd(c) <= 15).sort((a, b) => score(b) - score(a))[0];
  if (!pick) return null;
  if (pick.syncedLyrics) { const lines = lyParseLrc(pick.syncedLyrics); if (lines.length) return { kind: 'line', lines }; }
  return pick.plainLyrics ? { kind: 'plain', plain: pick.plainLyrics } : null;
}
async function pSimpMusic(q) {
  if (!q.videoId) return null;
  const j = await lyGet('https://api-lyrics.simpmusic.org/v1/' + q.videoId);
  const arr = j && (Array.isArray(j.data) ? j.data : (j.data ? [j.data] : []));
  if (!arr || !arr.length) return null;
  const ok = arr.filter((x) => !q.duration || !x.durationSeconds || Math.abs(x.durationSeconds - q.duration) <= 10);
  const pool = (ok.length ? ok : arr).sort((a, b) => (b.vote || 0) - (a.vote || 0));
  for (const x of pool) {
    if (x.syncedLyrics) { const lines = lyParseLrc(x.syncedLyrics); if (lines.length) return { kind: 'line', lines }; }
  }
  for (const x of pool) { const p = x.plainLyric || x.plainLyrics; if (p) return { kind: 'plain', plain: p }; }
  return null;
}
async function pKugou(q) {
  const kw = (q.artist ? lyArtists(q.artist)[0] + ' ' : '') + lyClean(q.title);
  const s = await lyGet('https://mobileservice.kugou.com/api/v3/search/song?version=9108&plat=0&pagesize=8&showtype=0&keyword=' + LY_ENC(kw));
  const list = (s && s.data && s.data.info) || [];
  const cands = list.filter((x) => x.hash && (!q.duration || !x.duration || Math.abs(x.duration - q.duration) <= 8)).slice(0, 3);
  for (const c of cands) {
    const l = await lyGet('https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=' + LY_ENC(kw) + '&duration=' + ((c.duration || q.duration || 0) * 1000) + '&hash=' + c.hash);
    const cd = l && l.candidates && l.candidates[0]; if (!cd) continue;
    const d = await lyGet('https://lyrics.kugou.com/download?ver=1&client=pc&id=' + cd.id + '&accesskey=' + cd.accesskey + '&fmt=lrc&charset=utf8');
    if (d && d.content) {
      const lines = lyParseLrc(Buffer.from(d.content, 'base64').toString('utf8')).filter((x) => !/^(作词|作曲|词|曲|编曲|制作人)\s*[:：]/.test(x.txt));
      if (lines.length) return { kind: 'line', lines: lyFinish(lines) };
    }
  }
  return null;
}
const LY_PROVIDERS = [
  { id: 'betterlyrics', name: 'BetterLyrics', fn: pBetterLyrics },
  { id: 'lyricsplus', name: 'LyricsPlus', fn: pLyricsPlus },
  { id: 'lrclib', name: 'LrcLib', fn: pLrclib },
  { id: 'simpmusic', name: 'SimpMusic', fn: pSimpMusic },
  { id: 'kugou', name: 'KuGou', fn: pKugou },
];
const lyCache = new Map();
function lyAll(q, refresh) {
  const key = [lyNorm(q.title), lyNorm(q.artist), q.videoId || '', q.duration || 0].join('|');
  const hit = lyCache.get(key);
  if (hit && !refresh && Date.now() - hit.ts < 15 * 60 * 1000) return hit.p;
  const p = {};
  for (const pr of LY_PROVIDERS) p[pr.id] = Promise.race([pr.fn(q).catch(() => null), lySleep(15000).then(() => null)]);
  lyCache.set(key, { ts: Date.now(), p });
  if (lyCache.size > 200) lyCache.delete(lyCache.keys().next().value);
  return p;
}
async function lyricsRoute(res, url) {
  const g = (k) => url.searchParams.get(k) || '';
  const q = { title: g('title'), artist: g('artist'), album: g('album'), duration: Math.round(+g('duration')) || 0, videoId: /^[A-Za-z0-9_-]{11}$/.test(g('v')) ? g('v') : '' };
  if (!q.title) throw new HttpError(400, 'title diperlukan');
  const all = lyAll(q, g('refresh') === '1');
  const providers = LY_PROVIDERS.map((x) => ({ id: x.id, name: x.name }));
  const pack = (pr, r) => ({ provider: pr.id, name: pr.name, kind: r.kind, lines: r.lines || null, plain: r.plain || null });
  if (g('all') === '1') {
    const results = {};
    for (const pr of LY_PROVIDERS) { const r = await all[pr.id]; results[pr.id] = r ? { kind: r.kind, count: r.lines ? r.lines.length : 0 } : null; }
    return json(res, 200, { providers, results });
  }
  const p = g('p') || 'auto';
  if (p !== 'auto') {
    const pr = LY_PROVIDERS.find((x) => x.id === p); if (!pr) throw new HttpError(400, 'penyedia tidak dikenal');
    const r = await all[pr.id];
    return json(res, 200, r ? { providers, ...pack(pr, r) } : { providers, provider: null });
  }
  let plainFallback = null;
  for (const pr of LY_PROVIDERS) {
    const r = await all[pr.id]; if (!r) continue;
    if (r.kind !== 'plain') return json(res, 200, { providers, ...pack(pr, r) });
    if (!plainFallback) plainFallback = pack(pr, r);
  }
  return json(res, 200, plainFallback ? { providers, ...plainFallback } : { providers, provider: null });
}
/* LYRICS-END */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (url.pathname === '/yt/img' && (req.method === 'GET' || req.method === 'HEAD')) return await proxyImage(req, res, url);

    if (url.pathname === '/yt/lyrics' && req.method === 'GET') return await lyricsRoute(res, url);

    if (url.pathname === '/yt/health') return json(res, 200, { ok: true, engine: 'auvalys-port', clients: Object.keys(CLIENTS) });

    if (url.pathname === '/yt/call' && req.method === 'POST') {
      const b = JSON.parse((await readBody(req)) || '{}');
      if (!ENDPOINT.test(String(b.endpoint || ''))) throw new HttpError(400, 'endpoint tidak valid');
      const key = b.client === 'WEB_MUSIC' || !b.client ? 'WEB_MUSIC' : null; // klien putar tidak boleh dipanggil dari luar
      if (!key) throw new HttpError(400, 'klien tidak diizinkan');
      const q = {};
      if (b.query && typeof b.query === 'object') for (const k of ['continuation', 'ctoken', 'type']) if (typeof b.query[k] === 'string') q[k] = b.query[k];
      return json(res, 200, await innerCall(key, b.endpoint, b.body && typeof b.body === 'object' ? b.body : {}, q, b.loc));
    }

    const sm = /^\/yt\/stream\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
    if (sm && (req.method === 'GET' || req.method === 'HEAD')) return await streamAudio(req, res, sm[1], url.searchParams.get('c') !== 'aac');

    const vm = /^\/yt\/video\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
    if (vm && (req.method === 'GET' || req.method === 'HEAD')) {
      const h = Math.min(1080, Math.max(144, +url.searchParams.get('h') || 360));
      const avc = url.searchParams.get('c') !== 'vp9';
      return await streamMedia(req, res, vm[1], (set) => chooseVideo(set, h, avc));
    }

    if (url.pathname === '/yt/info' && ID.test(url.searchParams.get('v') || '')) {
      const s = await resolve(url.searchParams.get('v'));
      const cf = choose(s, url.searchParams.get('c') !== 'aac');
      const chosen = { codec: cf.isOpus ? 'Opus' : (/mp4a/i.test(cf.mimeType) ? 'AAC' : 'Audio'), kbps: Math.round(cf.bitrate / 1000) };
      return json(res, 200, { videoId: s.videoId, title: s.title, author: s.author, durationSec: s.durationSec, client: s.client, chosen, videoHeights: [...new Set((s.videos || []).map((f) => f.height))].sort((a, b) => a - b), formats: s.formats.map((f) => ({ itag: f.itag, mime: f.mimeType, bitrate: f.bitrate })) });
    }

    if (url.pathname === '/' || url.pathname === '/Aulys.html' || url.pathname === '/index.html') {
      const html = await fs.promises.readFile(PAGE);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    const extra = { '/sw.js': 'text/javascript', '/manifest.webmanifest': 'application/manifest+json' }[url.pathname];
    if (extra) { // berkas PWA bila ada di folder yang sama
      const f = path.join(path.dirname(PAGE), url.pathname.slice(1));
      if (fs.existsSync(f)) { res.writeHead(200, { 'content-type': extra, 'cache-control': 'no-cache' }); return res.end(await fs.promises.readFile(f)); }
    }
    throw new HttpError(404, 'tidak ada');
  } catch (e) {
    const code = e.status || (e.code === 'ENOENT' ? 404 : 500);
    if (res.headersSent) return res.destroy();
    json(res, code, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('Aulys music server → http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORT);
    if (!fs.existsSync(PAGE)) console.log('(Aulys.html tidak ditemukan di ' + PAGE + ' — taruh di folder yang sama dengan server.js)');
  });
}
module.exports = { server, CLIENTS };
