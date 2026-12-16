#!/usr/bin/env node
// Self-hosted journal server. Zero dependencies: needs only Node.js >= 18.
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const LOCAL = process.env.LOCAL_PHOTOS_DIR ? path.resolve(process.env.LOCAL_PHOTOS_DIR) : null;
const NC = {
  url: (process.env.NEXTCLOUD_URL || '').replace(/\/+$/, ''),
  user: process.env.NEXTCLOUD_USER || '',
  pass: process.env.NEXTCLOUD_APP_PASSWORD || '',
};
const PASSWORD = process.env.JOURNAL_PASSWORD || '';
const PUBLIC = path.join(__dirname, 'public');
const UPLOADS = path.join(DATA, 'uploads');
const THUMBS = path.join(DATA, 'thumbs');
const DB = path.join(DATA, 'entries.json');
const MAX_UPLOAD = 60 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.heic': 'image/heic',
  '.heif': 'image/heif', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.ico': 'image/x-icon',
};
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.heic', '.heif', '.tif', '.tiff']);

for (const d of [DATA, UPLOADS, THUMBS]) fs.mkdirSync(d, { recursive: true });

// ---------- storage ----------
let entries = [];
try { entries = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
let writeChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(entries, null, 2);
  writeChain = writeChain.then(async () => {
    const tmp = DB + '.tmp';
    await fsp.writeFile(tmp, snapshot);
    await fsp.rename(tmp, DB);
  }).catch(err => console.error('save failed', err));
  return writeChain;
}
const newId = () => crypto.randomBytes(9).toString('base64url');

function cleanPhoto(p) {
  if (!p || typeof p !== 'object') return null;
  const type = ['upload', 'local', 'nextcloud', 'url'].includes(p.type) ? p.type : null;
  if (!type || typeof p.ref !== 'string' || !p.ref) return null;
  if (type === 'upload' && !/^\/media\/uploads\/[\w.-]+$/.test(p.ref)) return null;
  if (type === 'url' && !/^https?:\/\//i.test(p.ref)) return null;
  const thumb = typeof p.thumb === 'string' && /^\/media\/thumbs\/[\w.-]+$/.test(p.thumb) ? p.thumb : null;
  return { id: typeof p.id === 'string' ? p.id.slice(0, 40) : newId(), type, ref: p.ref.slice(0, 2000), name: String(p.name || '').slice(0, 300), thumb };
}
function cleanEntry(body, prev = {}) {
  const date = typeof body.date === 'string' && !isNaN(new Date(body.date)) ? body.date.slice(0, 25) : prev.date;
  if (!date) throw httpError(400, 'date is required');
  return {
    id: prev.id || newId(),
    date,
    title: String(body.title ?? prev.title ?? '').slice(0, 300),
    body: String(body.body ?? prev.body ?? '').slice(0, 200000),
    photos: Array.isArray(body.photos) ? body.photos.map(cleanPhoto).filter(Boolean).slice(0, 200) : (prev.photos || []),
    created: prev.created || new Date().toISOString(),
    updated: new Date().toISOString(),
  };
}
async function removeOwnedFiles(photos, keep = []) {
  const kept = new Set(keep.flatMap(p => [p.ref, p.thumb]));
  for (const p of photos) {
    for (const u of [p.type === 'upload' ? p.ref : null, p.thumb]) {
      if (!u || kept.has(u)) continue;
      const m = u.match(/^\/media\/(uploads|thumbs)\/([\w.-]+)$/);
      if (m) await fsp.unlink(path.join(m[1] === 'uploads' ? UPLOADS : THUMBS, m[2])).catch(() => {});
    }
  }
}

// Remove uploads/thumbnails that no entry references (e.g. from an editor that was cancelled).
async function sweepOrphans() {
  const used = new Set(entries.flatMap(e => e.photos.flatMap(p => [p.ref, p.thumb])));
  const cutoff = Date.now() - 24 * 3600e3;
  for (const [dir, prefix] of [[UPLOADS, '/media/uploads/'], [THUMBS, '/media/thumbs/']]) {
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (used.has(prefix + name)) continue;
      const f = path.join(dir, name);
      const st = await fsp.stat(f).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fsp.unlink(f).catch(() => {});
    }
  }
}

// ---------- helpers ----------
function httpError(status, msg) { const e = new Error(msg); e.status = status; return e; }
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', ...headers });
  res.end(data);
}
function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  try { return JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}'); }
  catch (e) { throw e.status ? e : httpError(400, 'invalid JSON'); }
}
async function sendFile(req, res, file, cacheSeconds = 0) {
  let st;
  try { st = await fsp.stat(file); } catch { throw httpError(404, 'not found'); }
  if (!st.isFile()) throw httpError(404, 'not found');
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size,
    'Last-Modified': st.mtime.toUTCString(),
    'Cache-Control': cacheSeconds ? `private, max-age=${cacheSeconds}` : 'no-cache',
  };
  if (req.headers['if-modified-since'] && new Date(req.headers['if-modified-since']) >= new Date(st.mtime.toUTCString())) {
    res.writeHead(304, headers); return res.end();
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}
function safeJoin(root, rel) {
  const full = path.resolve(root, '.' + path.sep + String(rel || '').replace(/\\/g, '/'));
  if (full !== root && !full.startsWith(root + path.sep)) throw httpError(400, 'bad path');
  return full;
}
async function pipeFetch(res, r, fallbackType) {
  if (!r.ok) throw httpError(r.status === 404 ? 404 : 502, `upstream ${r.status}`);
  const headers = { 'Content-Type': r.headers.get('content-type') || fallbackType || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' };
  if (r.headers.get('content-length')) headers['Content-Length'] = r.headers.get('content-length');
  res.writeHead(200, headers);
  const reader = r.body.getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(value)) await new Promise(ok => res.once('drain', ok)); }
  res.end();
}

// ---------- Nextcloud (WebDAV) ----------
const ncAuth = () => 'Basic ' + Buffer.from(`${NC.user}:${NC.pass}`).toString('base64');
const ncDavRoot = () => `${NC.url}/remote.php/dav/files/${encodeURIComponent(NC.user)}`;
const ncPath = p => '/' + String(p || '').split('/').filter(s => s && s !== '.' && s !== '..').join('/');
const ncEncode = p => ncPath(p).split('/').map(encodeURIComponent).join('/');
function requireNc() { if (!NC.url || !NC.user) throw httpError(404, 'Nextcloud is not configured'); }
function xmlText(block, tag) {
  const m = block.match(new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}
const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
async function ncList(rel) {
  requireNc();
  const r = await fetch(ncDavRoot() + ncEncode(rel), {
    method: 'PROPFIND',
    headers: { Authorization: ncAuth(), Depth: '1', 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontenttype/><d:resourcetype/><d:getlastmodified/><d:getcontentlength/></d:prop></d:propfind>',
  });
  if (!r.ok) throw httpError(r.status === 404 ? 404 : 502, `Nextcloud answered ${r.status}`);
  const xml = await r.text();
  const rootPath = new URL(ncDavRoot()).pathname;
  const self = ncPath(rel);
  const items = [];
  for (const block of xml.split(/<(?:[\w-]+:)?response\b[^>]*>/i).slice(1)) {
    const href = decodeURIComponent(unxml(xmlText(block, 'href')));
    let p = href.startsWith(rootPath) ? href.slice(rootPath.length) : href;
    p = ncPath(p);
    if (p === self) continue;
    const isDir = /<(?:[\w-]+:)?collection\b/i.test(block);
    const type = xmlText(block, 'getcontenttype');
    const name = p.split('/').pop();
    if (!isDir && !(type.startsWith('image/') || IMAGE_EXT.has(path.extname(name).toLowerCase()))) continue;
    items.push({ name, path: p, dir: isDir, mtime: xmlText(block, 'getlastmodified') || null });
  }
  return sortListing(items);
}
const sortListing = items => items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));

// ---------- local photos ----------
async function localList(rel) {
  if (!LOCAL) throw httpError(404, 'Local photos are not configured');
  const dir = safeJoin(LOCAL, rel);
  let dirents;
  try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { throw httpError(404, 'folder not found'); }
  const items = [];
  for (const d of dirents) {
    if (d.name.startsWith('.')) continue;
    const full = path.join(dir, d.name);
    let isDir = d.isDirectory(), isFile = d.isFile();
    if (d.isSymbolicLink()) { try { const s = await fsp.stat(full); isDir = s.isDirectory(); isFile = s.isFile(); } catch { continue; } }
    if (!isDir && !(isFile && IMAGE_EXT.has(path.extname(d.name).toLowerCase()))) continue;
    items.push({ name: d.name, path: path.relative(LOCAL, full).split(path.sep).join('/'), dir: isDir });
  }
  return sortListing(items);
}

// ---------- public URL proxy (for thumbnails of linked images / Nextcloud share links) ----------
function shareDownloadUrl(u) {
  // https://cloud.example.com/s/TOKEN  ->  https://cloud.example.com/s/TOKEN/download
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol)) throw httpError(400, 'only http(s) URLs');
  const m = url.pathname.match(/^(.*\/s\/[A-Za-z0-9]+)\/?$/);
  if (m) url.pathname = m[1] + '/download';
  return url.toString();
}

// ---------- router ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  const q = k => url.searchParams.get(k) || '';

  if (PASSWORD) {
    const h = req.headers.authorization || '';
    const given = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(PASSWORD).digest();
    if (!crypto.timingSafeEqual(a, b)) return send(res, 401, 'Authentication required', { 'WWW-Authenticate': 'Basic realm="Journal"' });
  }

  // API
  if (p === '/api/config' && req.method === 'GET') return send(res, 200, { local: !!LOCAL, nextcloud: !!(NC.url && NC.user), nextcloudUrl: NC.url || null });
  if (p === '/api/entries' && req.method === 'GET') return send(res, 200, [...entries].sort((a, b) => new Date(a.date) - new Date(b.date)));
  if (p === '/api/entries' && req.method === 'POST') {
    const e = cleanEntry(await readJson(req)); entries.push(e); await save(); return send(res, 201, e);
  }
  let m = p.match(/^\/api\/entries\/([\w-]+)$/);
  if (m) {
    const i = entries.findIndex(e => e.id === m[1]);
    if (i < 0) throw httpError(404, 'entry not found');
    if (req.method === 'GET') return send(res, 200, entries[i]);
    if (req.method === 'PUT') {
      const old = entries[i]; const e = cleanEntry(await readJson(req), old);
      entries[i] = e; await save(); await removeOwnedFiles(old.photos, e.photos); return send(res, 200, e);
    }
    if (req.method === 'DELETE') {
      const [old] = entries.splice(i, 1); await save(); await removeOwnedFiles(old.photos); return send(res, 204, '');
    }
  }
  if (p === '/api/upload' && req.method === 'POST') {
    let ext = path.extname(q('name')).toLowerCase();
    if (!IMAGE_EXT.has(ext)) ext = '.jpg';
    const buf = await readBody(req);
    if (!buf.length) throw httpError(400, 'empty upload');
    const name = newId() + ext;
    await fsp.writeFile(path.join(UPLOADS, name), buf);
    return send(res, 201, { ref: '/media/uploads/' + name });
  }
  if (p === '/api/thumbs' && req.method === 'POST') {
    const buf = await readBody(req, 2 * 1024 * 1024);
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw httpError(400, 'thumbnail must be a JPEG');
    const name = newId() + '.jpg';
    await fsp.writeFile(path.join(THUMBS, name), buf);
    return send(res, 201, { thumb: '/media/thumbs/' + name });
  }
  if (p === '/api/local/list') return send(res, 200, await localList(q('path')));
  if (p === '/api/local/file') {
    if (!LOCAL) throw httpError(404, 'Local photos are not configured');
    const f = safeJoin(LOCAL, q('path'));
    if (!IMAGE_EXT.has(path.extname(f).toLowerCase())) throw httpError(400, 'not an image');
    return sendFile(req, res, f, 86400);
  }
  if (p === '/api/nc/list') return send(res, 200, await ncList(q('path')));
  if (p === '/api/nc/file') {
    requireNc();
    return pipeFetch(res, await fetch(ncDavRoot() + ncEncode(q('path')), { headers: { Authorization: ncAuth() } }));
  }
  if (p === '/api/nc/thumb') {
    requireNc();
    const size = Math.min(1024, Math.max(32, Number(q('size')) || 256));
    const prev = `${NC.url}/index.php/core/preview.png?file=${encodeURIComponent(ncPath(q('path')))}&x=${size}&y=${size}&a=1&mode=cover`;
    const r = await fetch(prev, { headers: { Authorization: ncAuth(), 'OCS-APIRequest': 'true' } }).catch(() => null);
    if (r && r.ok && (r.headers.get('content-type') || '').startsWith('image/')) return pipeFetch(res, r);
    return pipeFetch(res, await fetch(ncDavRoot() + ncEncode(q('path')), { headers: { Authorization: ncAuth() } }));
  }
  if (p === '/api/fetch') {
    const target = shareDownloadUrl(q('url'));
    const r = await fetch(target, { redirect: 'follow' });
    const type = r.headers.get('content-type') || '';
    if (r.ok && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) throw httpError(415, 'link does not point to an image');
    return pipeFetch(res, r);
  }
  if (p.startsWith('/api/')) throw httpError(404, 'no such endpoint');

  // media + static
  if ((m = p.match(/^\/media\/(uploads|thumbs)\/([\w.-]+)$/))) return sendFile(req, res, path.join(m[1] === 'uploads' ? UPLOADS : THUMBS, m[2]), 31536000);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'method not allowed');
  return sendFile(req, res, safeJoin(PUBLIC, p === '/' ? 'index.html' : p));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    if (!err.status) console.error(err);
    if (res.headersSent) return res.destroy();
    send(res, err.status || 500, { error: err.status ? err.message : 'internal error' });
  });
});
if (require.main === module) {
  sweepOrphans(); setInterval(sweepOrphans, 6 * 3600e3).unref();
  server.listen(PORT, HOST, () => {
    console.log(`Journal running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`  data:        ${DATA}`);
    console.log(`  local photos: ${LOCAL || '(not configured: set LOCAL_PHOTOS_DIR)'}`);
    console.log(`  nextcloud:   ${NC.url ? NC.url + ' as ' + NC.user : '(not configured: set NEXTCLOUD_URL, NEXTCLOUD_USER, NEXTCLOUD_APP_PASSWORD)'}`);
    if (!PASSWORD) console.log('  auth:        none (set JOURNAL_PASSWORD to require a password)');
  });
}
module.exports = server;
