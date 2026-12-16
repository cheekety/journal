'use strict';
/* ================= Journal frontend (no build step, no dependencies) ================= */
const DAY = 864e5;
const $ = s => document.querySelector(s);
const enc = encodeURIComponent;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const MIN_PPD = 0.04, MAX_PPD = 240;   // pixels per day
const SRC_ICON = { upload: '📷', local: '🖥', nextcloud: '☁', url: '🔗' };
const SRC_LABEL = { upload: 'upload', local: 'local', nextcloud: 'cloud', url: 'link' };

let entries = [];
let cfg = { local: false, nextcloud: false };
const tl = $('#timeline'), world = $('#world'), ticksEl = $('#ticks'), ov = $('#overview');

// view state
let ppd = 3;                // zoom: pixels per day
let viewStart = Date.now(); // timestamp at the left edge of the viewport
let offsetY = 0;            // vertical scroll inside the timeline
const L = { rangeStart: 0, rangeEnd: 0, worldH: 0, axisY: 0, nodes: new Map(), order: [] };

async function api(url, opts = {}) {
  const r = await fetch(url, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return r.status === 204 ? null : r.json();
}
const time = e => new Date(e.date).getTime();
const fmtDate = (d, o) => new Date(d).toLocaleDateString(undefined, o);
const fmtFull = d => new Date(d).toLocaleString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/* ---------------- photo helpers ---------------- */
function fullUrl(p) {
  switch (p.type) {
    case 'upload': return p.ref;
    case 'local': return '/api/local/file?path=' + enc(p.ref);
    case 'nextcloud': return '/api/nc/file?path=' + enc(p.ref);
    case 'url': return '/api/fetch?url=' + enc(p.ref);
  }
}
function originalUrl(p) {
  if (p.type === 'url') return p.ref;
  if (p.type === 'nextcloud' && cfg.nextcloudUrl) {
    const i = p.ref.lastIndexOf('/');
    return `${cfg.nextcloudUrl}/index.php/apps/files/?dir=${enc(p.ref.slice(0, i) || '/')}&scrollto=${enc(p.ref.slice(i + 1))}`;
  }
  return fullUrl(p);
}
function thumbSourceUrl(p) {
  if (p.type === 'nextcloud') return '/api/nc/thumb?size=256&path=' + enc(p.ref);
  return fullUrl(p);
}
async function makeThumb(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const S = 160, c = document.createElement('canvas');
  c.width = c.height = S;
  const w = img.naturalWidth, h = img.naturalHeight, s = Math.min(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (w - s) / 2, (h - s) / 2, s, s, 0, 0, S, S);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
  return (await api('/api/thumbs', { method: 'POST', body: blob })).thumb;
}
const miniHtml = p => p.thumb
  ? `<img class="mini" src="${esc(p.thumb)}" alt="" loading="lazy" draggable="false">`
  : `<span class="mini" title="${esc(p.name)}">${SRC_ICON[p.type]}</span>`;

/* ---------------- layout ---------------- */
function cssPx(name) { return parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)); }

function computeRange() {
  const now = Date.now();
  const ts = entries.map(time);
  const min = Math.min(now, ...ts), max = Math.max(now, ...ts);
  L.rangeStart = min - 60 * DAY;
  L.rangeEnd = max + 60 * DAY;
}

function buildNodes() {
  world.innerHTML = '';
  L.nodes.clear();
  for (const e of entries) {
    const stem = document.createElement('div'); stem.className = 'stem';
    const dot = document.createElement('div'); dot.className = 'dot';
    const card = document.createElement('div');
    card.className = 'card'; card.tabIndex = 0; card.dataset.id = e.id;
    const shown = e.photos.slice(0, 5);
    card.innerHTML = `
      <time>${esc(fmtDate(e.date, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }))}</time>
      <h3>${esc(e.title || 'Untitled')}</h3>
      <p>${esc(e.body.slice(0, 240))}</p>
      ${e.photos.length ? `<div class="thumbs">${shown.map(miniHtml).join('')}${e.photos.length > 5 ? `<span class="more">+${e.photos.length - 5}</span>` : ''}</div>` : ''}`;
    world.append(stem, dot, card);
    L.nodes.set(e.id, { e, stem, dot, card });
  }
  $('#empty').hidden = entries.length > 0;
  applySearch();
}

// Place cards along the time axis; pack overlapping cards into lanes above/below the axis.
function relayout() {
  const W = cssPx('--card-w'), H = cssPx('--card-h'), GAP = 14, FIRST = 34, LEAD = 18;
  const viewH = tl.clientHeight;
  const lanes = [];
  const placed = [];
  for (const e of entries) {
    const x = (time(e) - L.rangeStart) / DAY * ppd;
    const left = x - LEAD;
    let lane = lanes.findIndex(r => r + GAP <= left);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = left + W;
    placed.push({ e, x, left, lane });
  }
  const levels = Math.ceil(lanes.length / 2);
  const oldAxis = L.axisY;
  L.worldH = Math.max(viewH, 2 * (FIRST + levels * (H + GAP)) + 50);
  L.axisY = Math.round(L.worldH / 2);
  offsetY = oldAxis ? offsetY + (L.axisY - oldAxis) : L.axisY - viewH / 2;
  for (const { e, x, left, lane } of placed) {
    const n = L.nodes.get(e.id); if (!n) continue;
    const up = lane % 2 === 0, level = lane >> 1;
    const top = up ? L.axisY - FIRST - level * (H + GAP) - H : L.axisY + FIRST + level * (H + GAP);
    n.card.style.left = left + 'px'; n.card.style.top = top + 'px';
    n.dot.style.left = x + 'px'; n.dot.style.top = L.axisY + 'px';
    n.stem.style.left = x + 'px';
    n.stem.style.top = (up ? top + H : L.axisY) + 'px';
    n.stem.style.height = (up ? L.axisY - top - H : top - L.axisY) + 'px';
  }
  world.style.height = L.worldH + 'px';
  $('#zoomLabel').textContent = ppd < 0.5 ? 'Years' : ppd < 5 ? 'Months' : ppd < 25 ? 'Weeks' : 'Days';
}

function clampView() {
  const viewDays = tl.clientWidth / ppd;
  viewStart = clamp(viewStart, L.rangeStart - viewDays * DAY * 0.5, L.rangeEnd - viewDays * DAY * 0.5);
  offsetY = clamp(offsetY, 0, Math.max(0, L.worldH - tl.clientHeight));
}

/* ---------------- rendering ---------------- */
let raf = 0;
function render() { if (!raf) raf = requestAnimationFrame(draw); }
function draw() {
  raf = 0;
  clampView();
  const dx = (L.rangeStart - viewStart) / DAY * ppd;
  world.style.transform = `translate(${dx}px, ${-offsetY}px)`;
  ticksEl.style.top = (L.axisY - offsetY) + 'px';
  drawTicks();
  drawOverview();
  saveView();
}

const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleString(undefined, { month: 'short' }));
function drawTicks() {
  const W = tl.clientWidth;
  const t0 = viewStart, t1 = viewStart + W / ppd * DAY;
  const X = t => ((t - viewStart) / DAY * ppd).toFixed(1);
  const out = ['<div class="axis"></div>'];
  const tick = (t, major) => out.push(`<div class="t${major ? ' major' : ''}" style="left:${X(t)}px"></div>`);
  const label = (t, text, major) => out.push(`<div class="lbl${major ? ' major' : ''}" style="left:${X(t)}px">${esc(text)}</div>`);
  const start = new Date(t0);

  if (ppd >= 18) {                       // day ticks
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    for (; d.getTime() <= t1; d.setDate(d.getDate() + 1)) {
      const t = d.getTime(), first = d.getDate() === 1;
      tick(t, first);
      if (first) label(t, `${MONTHS[d.getMonth()]} ${d.getFullYear()}`, true);
      else label(t, ppd >= 60 ? d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }) : String(d.getDate()));
    }
  } else if (ppd >= 0.9) {               // month ticks
    if (ppd >= 6) {                      // weekly minor ticks (Mondays)
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      for (; d.getTime() <= t1; d.setDate(d.getDate() + 7)) { tick(d.getTime(), false); if (ppd >= 10 && d.getDate() > 4) label(d.getTime(), String(d.getDate())); }
    }
    const d = new Date(start.getFullYear(), start.getMonth(), 1);
    for (; d.getTime() <= t1; d.setMonth(d.getMonth() + 1)) {
      const jan = d.getMonth() === 0;
      tick(d.getTime(), true);
      label(d.getTime(), jan || ppd >= 6 ? `${MONTHS[d.getMonth()]} ${d.getFullYear()}` : MONTHS[d.getMonth()], jan);
    }
  } else {                               // year ticks
    const step = Math.max(1, Math.ceil(56 / (365 * ppd)));
    if (ppd >= 0.2) {
      const d = new Date(start.getFullYear(), start.getMonth(), 1);
      for (; d.getTime() <= t1; d.setMonth(d.getMonth() + 1)) if (d.getMonth()) tick(d.getTime(), false);
    }
    let y = start.getFullYear(); y -= y % step;
    for (; new Date(y, 0, 1).getTime() <= t1; y += step) { const t = new Date(y, 0, 1).getTime(); tick(t, true); label(t, String(y), true); }
  }
  const now = Date.now();
  if (now >= t0 && now <= t1) out.push(`<div class="today" style="left:${X(now)}px"><span>today</span></div>`);
  ticksEl.innerHTML = out.join('');
}

function drawOverview() {
  const dpr = window.devicePixelRatio || 1;
  const w = ov.clientWidth, h = ov.clientHeight;
  if (ov.width !== w * dpr || ov.height !== h * dpr) { ov.width = w * dpr; ov.height = h * dpr; }
  const c = ov.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const span = L.rangeEnd - L.rangeStart || 1;
  const X = t => (t - L.rangeStart) / span * w;
  c.fillStyle = css.getPropertyValue('--bg'); c.fillRect(0, 0, w, h);
  // year boundaries
  c.fillStyle = css.getPropertyValue('--muted'); c.font = '10px system-ui, sans-serif'; c.textBaseline = 'top';
  const years = new Date(L.rangeEnd).getFullYear() - new Date(L.rangeStart).getFullYear();
  const ystep = Math.max(1, Math.ceil(years / (w / 50)));
  for (let y = new Date(L.rangeStart).getFullYear() + 1; new Date(y, 0, 1) < L.rangeEnd; y++) {
    const x = X(new Date(y, 0, 1).getTime());
    c.fillRect(x, 0, 1, h);
    if (y % ystep === 0) c.fillText(String(y), x + 3, 2);
  }
  // entries
  c.fillStyle = css.getPropertyValue('--accent');
  for (const e of entries) c.fillRect(Math.round(X(time(e))) - 1, h * 0.45, 2, h * 0.5);
  // viewport window
  const vx = X(viewStart), vw = Math.max(4, tl.clientWidth / ppd * DAY / span * w);
  c.strokeStyle = css.getPropertyValue('--ink'); c.lineWidth = 1.5;
  c.fillStyle = 'rgba(128,128,128,.15)';
  c.fillRect(vx, 0.75, vw, h - 1.5); c.strokeRect(vx, 0.75, vw, h - 1.5);
}

/* ---------------- interaction: drag, inertia, wheel, pinch, keys ---------------- */
function panBy(dx, dy) { viewStart -= dx / ppd * DAY; offsetY -= dy; render(); }
function zoomAt(screenX, factor) {
  const next = clamp(ppd * factor, MIN_PPD, MAX_PPD);
  if (next === ppd) return;
  const tAt = viewStart + screenX / ppd * DAY;
  ppd = next;
  viewStart = tAt - screenX / ppd * DAY;
  relayout(); render();
}
function centerOn(t, animate = true) {
  const target = t - tl.clientWidth / 2 / ppd * DAY;
  stopAnim();
  if (!animate) { viewStart = target; return render(); }
  const from = viewStart, t0 = performance.now(), dur = 450;
  const step = now => {
    const k = Math.min(1, (now - t0) / dur), ease = 1 - Math.pow(1 - k, 3);
    viewStart = from + (target - from) * ease; draw();
    anim = k < 1 ? requestAnimationFrame(step) : 0;
  };
  anim = requestAnimationFrame(step);
}
let anim = 0;
function stopAnim() { if (anim) cancelAnimationFrame(anim); anim = 0; }

const pointers = new Map();
let drag = null, suppressClick = false;
tl.addEventListener('pointerdown', ev => {
  if (ev.button !== 0) return;
  stopAnim();
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (pointers.size === 1) {
    drag = { x: ev.clientX, y: ev.clientY, moved: 0, vx: 0, vy: 0, t: performance.now() };
    suppressClick = false;
  } else drag = null;
});
tl.addEventListener('pointermove', ev => {
  const prev = pointers.get(ev.pointerId);
  if (!prev) return;
  if (pointers.size === 2) {                         // pinch zoom
    const [a, b] = [...pointers.values()];
    const before = Math.hypot(a.x - b.x, a.y - b.y);
    prev.x = ev.clientX; prev.y = ev.clientY;
    const after = Math.hypot(a.x - b.x, a.y - b.y);
    try { tl.setPointerCapture(ev.pointerId); } catch {}
    if (before > 10) zoomAt((a.x + b.x) / 2 - tl.getBoundingClientRect().left, after / before);
    suppressClick = true;
    return;
  }
  if (!drag) return;
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y, now = performance.now(), dt = Math.max(1, now - drag.t);
  drag.moved += Math.abs(dx) + Math.abs(dy);
  if (drag.moved > 6 && !suppressClick) {
    // capture only once it is a real drag, so plain clicks still reach the card
    tl.classList.add('dragging'); suppressClick = true;
    try { tl.setPointerCapture(ev.pointerId); } catch {}
  }
  drag.vx = 0.8 * (dx / dt) + 0.2 * drag.vx; drag.vy = 0.8 * (dy / dt) + 0.2 * drag.vy;
  drag.x = ev.clientX; drag.y = ev.clientY; drag.t = now;
  prev.x = ev.clientX; prev.y = ev.clientY;
  panBy(dx, dy);
});
function endPointer(ev) {
  pointers.delete(ev.pointerId);
  tl.classList.remove('dragging');
  if (drag && pointers.size === 0 && performance.now() - drag.t < 80) {   // fling with inertia
    let vx = drag.vx * 16, vy = drag.vy * 16;
    const step = () => {
      vx *= 0.93; vy *= 0.93;
      if (Math.abs(vx) < 0.3 && Math.abs(vy) < 0.3) return (anim = 0);
      viewStart -= vx / ppd * DAY; offsetY -= vy; draw();
      anim = requestAnimationFrame(step);
    };
    if (Math.abs(vx) + Math.abs(vy) > 2) anim = requestAnimationFrame(step);
  }
  if (pointers.size === 0) drag = null;
}
tl.addEventListener('pointerup', endPointer);
tl.addEventListener('pointercancel', endPointer);
tl.addEventListener('click', ev => {
  if (suppressClick) { suppressClick = false; ev.stopPropagation(); return; }
  const card = ev.target.closest('.card');
  if (card) openView(card.dataset.id);
}, true);
tl.addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && ev.target.classList.contains('card')) openView(ev.target.dataset.id);
});

tl.addEventListener('wheel', ev => {
  ev.preventDefault();
  stopAnim();
  const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? tl.clientHeight : 1;
  const dx = ev.deltaX * unit, dy = ev.deltaY * unit;
  if (ev.ctrlKey || ev.metaKey) {
    zoomAt(ev.clientX - tl.getBoundingClientRect().left, Math.exp(-clamp(dy, -120, 120) * 0.006));
  } else if (ev.shiftKey) {
    panBy(0, -(dy || dx));
  } else {
    panBy(-(Math.abs(dx) > Math.abs(dy) ? dx : dy), 0);
  }
}, { passive: false });

// overview scrubber: click or drag anywhere to jump there
let ovDrag = false;
function ovSeek(ev) {
  const r = ov.getBoundingClientRect();
  const t = L.rangeStart + clamp((ev.clientX - r.left) / r.width, 0, 1) * (L.rangeEnd - L.rangeStart);
  stopAnim();
  viewStart = t - tl.clientWidth / 2 / ppd * DAY; render();
}
ov.addEventListener('pointerdown', ev => { ovDrag = true; ov.setPointerCapture(ev.pointerId); ovSeek(ev); });
ov.addEventListener('pointermove', ev => ovDrag && ovSeek(ev));
ov.addEventListener('pointerup', () => (ovDrag = false));
ov.addEventListener('wheel', ev => { ev.preventDefault(); panBy(-(ev.deltaY || ev.deltaX) * 2, 0); }, { passive: false });

function anyDialogOpen() { return !!document.querySelector('dialog[open]'); }
document.addEventListener('keydown', ev => {
  if (anyDialogOpen() || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  const W = tl.clientWidth, mid = W / 2;
  const actions = {
    ArrowLeft: () => centerOn(viewStart + (mid - W / 3) / ppd * DAY),
    ArrowRight: () => centerOn(viewStart + (mid + W / 3) / ppd * DAY),
    ArrowUp: () => panBy(0, 120), ArrowDown: () => panBy(0, -120),
    '+': () => zoomAt(mid, 1.6), '=': () => zoomAt(mid, 1.6), '-': () => zoomAt(mid, 1 / 1.6),
    t: () => centerOn(Date.now()), n: () => openEditor(),
    Home: () => entries.length && centerOn(time(entries[0])),
    End: () => entries.length && centerOn(time(entries[entries.length - 1])),
    '/': () => $('#search').focus(),
  };
  const fn = actions[ev.key];
  if (fn && !ev.ctrlKey && !ev.metaKey && !ev.altKey) { ev.preventDefault(); fn(); }
});
$('#zoomIn').onclick = () => zoomAt(tl.clientWidth / 2, 1.6);
$('#zoomOut').onclick = () => zoomAt(tl.clientWidth / 2, 1 / 1.6);
$('#todayBtn').onclick = () => centerOn(Date.now());
$('#newBtn').onclick = () => openEditor();
window.addEventListener('resize', () => { relayout(); render(); });

let saveTimer = 0;
function saveView() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem('journal.view', JSON.stringify({ ppd, center: viewStart + tl.clientWidth / 2 / ppd * DAY })), 300);
}

/* ---------------- search ---------------- */
let hits = [], hitIdx = -1;
function applySearch() {
  const q = $('#search').value.trim().toLowerCase();
  hits = [];
  for (const { e, card } of L.nodes.values()) {
    const match = !q || `${e.title}\n${e.body}\n${e.photos.map(p => p.name).join(' ')}`.toLowerCase().includes(q);
    card.classList.toggle('dim', !match);
    card.classList.remove('hit');
    if (q && match) hits.push(e);
  }
  hitIdx = -1;
}
$('#search').addEventListener('input', applySearch);
$('#search').addEventListener('keydown', ev => {
  if (ev.key === 'Escape') { ev.target.value = ''; applySearch(); ev.target.blur(); }
  if (ev.key !== 'Enter' || !hits.length) return;
  L.nodes.get(hits[hitIdx]?.id)?.card.classList.remove('hit');
  hitIdx = (hitIdx + (ev.shiftKey ? hits.length - 1 : 1)) % hits.length;
  const n = L.nodes.get(hits[hitIdx].id);
  n.card.classList.add('hit');
  centerOn(time(hits[hitIdx]));
  offsetY = parseFloat(n.card.style.top) - tl.clientHeight / 2 + 60; render();
});

/* ---------------- dialogs ---------------- */
document.addEventListener('click', ev => {
  const c = ev.target.closest('[data-close]');
  if (c) c.closest('dialog').close();
});
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', ev => { if (ev.target === d) d.close(); });   // click backdrop to close
}

function photoTile(p, { removable = false, busy = false } = {}) {
  const el = document.createElement('div');
  el.className = 'ph' + (busy ? ' busy' : '');
  el.title = p.name || p.ref;
  el.innerHTML = (p.thumb ? `<img src="${esc(p.thumb)}" alt="${esc(p.name)}" draggable="false">` : `<div class="fallback">${SRC_ICON[p.type]}</div>`)
    + `<span class="src">${SRC_LABEL[p.type]}</span>` + (removable ? '<button type="button" class="rm" aria-label="Remove photo">×</button>' : '');
  el.addEventListener('click', ev => { if (!ev.target.closest('.rm') && !busy) openLightbox(p); });
  return el;
}

function openLightbox(p) {
  $('#lbImg').src = fullUrl(p);
  $('#lbName').textContent = p.name || p.ref;
  $('#lbOpen').href = originalUrl(p);
  $('#lightbox').showModal();
}
$('#lightbox').addEventListener('close', () => $('#lbImg').removeAttribute('src'));

let viewing = null;
function openView(id) {
  const e = entries.find(x => x.id === id); if (!e) return;
  viewing = e;
  $('#vDate').textContent = fmtFull(e.date);
  $('#vTitle').textContent = e.title || 'Untitled';
  $('#vBody').textContent = e.body;
  const grid = $('#vPhotos'); grid.innerHTML = '';
  e.photos.forEach(p => grid.append(photoTile(p)));
  $('#viewDlg').showModal();
}
$('#vEdit').onclick = () => { $('#viewDlg').close(); openEditor(viewing); };
$('#vDelete').onclick = async () => {
  if (!confirm(`Delete "${viewing.title || 'Untitled'}"? This cannot be undone.`)) return;
  await api('/api/entries/' + viewing.id, { method: 'DELETE' });
  $('#viewDlg').close();
  await loadEntries();
};

/* ---------------- editor ---------------- */
let draft = null, pending = 0;
const localInput = d => { const z = new Date(d); z.setMinutes(z.getMinutes() - z.getTimezoneOffset()); return z.toISOString().slice(0, 16); };

function openEditor(e = null) {
  draft = e ? { ...e, photos: e.photos.map(p => ({ ...p })) } : { date: localInput(new Date()), title: '', body: '', photos: [] };
  $('#eHeading').textContent = e ? 'Edit entry' : 'New entry';
  $('#eDate').value = draft.date.slice(0, 16);
  $('#eTitle').value = draft.title;
  $('#eBody').value = draft.body;
  $('#eStatus').textContent = '';
  $('#eLocal').hidden = !cfg.local;
  $('#eNc').hidden = !cfg.nextcloud;
  renderDraftPhotos();
  $('#editDlg').showModal();
  $('#eTitle').focus();
}
function renderDraftPhotos() {
  const grid = $('#ePhotos'); grid.innerHTML = '';
  if (!draft.photos.length) grid.innerHTML = '<p class="drop">Drop photos here, or use the buttons above</p>';
  for (const p of draft.photos) {
    const tile = photoTile(p, { removable: true, busy: p._busy });
    tile.querySelector('.rm').onclick = () => { draft.photos.splice(draft.photos.indexOf(p), 1); renderDraftPhotos(); };
    grid.append(tile);
  }
  $('#eSave').disabled = pending > 0;
  $('#eStatus').textContent = pending ? `Preparing ${pending} photo${pending > 1 ? 's' : ''}…` : '';
}
async function addPhoto(p, prepare) {
  p.id = Math.random().toString(36).slice(2, 10);
  p._busy = true; pending++;
  draft.photos.push(p); renderDraftPhotos();
  const d = draft;
  try { await prepare(p); }
  catch (err) { console.warn('photo', err); if (!p.ref) d.photos.splice(d.photos.indexOf(p), 1); else $('#eStatus').textContent = `No preview for ${p.name}: ${err.message}`; }
  finally { p._busy = false; pending--; if (d === draft) renderDraftPhotos(); }
  if (!pending && d === draft && $('#eStatus').textContent.startsWith('Preparing')) $('#eStatus').textContent = '';
}
const thumbFrom = async (p, src) => { try { p.thumb = await makeThumb(src); } catch (e) { p.thumb = null; throw e; } };

function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('image/') && !/\.(heic|heif|avif|tiff?)$/i.test(f.name)) continue;
    addPhoto({ type: 'upload', ref: '', name: f.name, thumb: null }, async p => {
      const local = URL.createObjectURL(f);
      try {
        const [{ ref }] = await Promise.all([
          api('/api/upload?name=' + enc(f.name), { method: 'POST', body: f }),
          thumbFrom(p, local).catch(() => {}),
        ]);
        p.ref = ref;
      } finally { URL.revokeObjectURL(local); }
    });
  }
}
$('#eFiles').addEventListener('change', ev => { addFiles(ev.target.files); ev.target.value = ''; });
const dropZone = $('#editDlg');
dropZone.addEventListener('dragover', ev => { ev.preventDefault(); $('#ePhotos').classList.add('over'); });
dropZone.addEventListener('dragleave', ev => { if (!dropZone.contains(ev.relatedTarget)) $('#ePhotos').classList.remove('over'); });
dropZone.addEventListener('drop', ev => {
  ev.preventDefault(); $('#ePhotos').classList.remove('over');
  if (ev.dataTransfer.files.length) return addFiles(ev.dataTransfer.files);
  const url = ev.dataTransfer.getData('text/uri-list') || ev.dataTransfer.getData('text/plain');
  if (/^https?:\/\//i.test(url)) addUrl(url.trim());
});
document.addEventListener('paste', ev => {
  if (!$('#editDlg').open) return;
  const files = [...ev.clipboardData.files];
  if (files.length) { ev.preventDefault(); addFiles(files); }
});

function addUrl(url) {
  addPhoto({ type: 'url', ref: url, name: url.replace(/^https?:\/\//, '').slice(0, 120), thumb: null }, p => thumbFrom(p, fullUrl(p)));
}
$('#eUrl').onclick = () => {
  const url = prompt('Link to an image or a Nextcloud public share link (https://cloud.example.com/s/…):');
  if (!url) return;
  if (!/^https?:\/\//i.test(url.trim())) return alert('Please enter an http(s) link.');
  addUrl(url.trim());
};
$('#eLocal').onclick = async () => {
  for (const it of await browse('local')) addPhoto({ type: 'local', ref: it.path, name: it.name, thumb: null }, p => thumbFrom(p, thumbSourceUrl(p)));
};
$('#eNc').onclick = async () => {
  for (const it of await browse('nextcloud')) addPhoto({ type: 'nextcloud', ref: it.path, name: it.name, thumb: null }, p => thumbFrom(p, thumbSourceUrl(p)));
};

$('#editForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  if (pending) return;
  const body = {
    date: $('#eDate').value, title: $('#eTitle').value.trim(), body: $('#eBody').value,
    photos: draft.photos.filter(p => p.ref).map(({ _busy, ...p }) => p),
  };
  $('#eSave').disabled = true;
  try {
    const saved = draft.id
      ? await api('/api/entries/' + draft.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      : await api('/api/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    $('#editDlg').close();
    await loadEntries();
    centerOn(time(saved));
  } catch (err) {
    $('#eStatus').textContent = 'Could not save: ' + err.message;
  } finally { $('#eSave').disabled = pending > 0; }
});
$('#editDlg').addEventListener('cancel', ev => {
  if (draft && ($('#eBody').value !== (draft.body || '') || $('#eTitle').value !== (draft.title || '')) && !confirm('Discard your changes?')) ev.preventDefault();
});

/* ---------------- photo browser (local folder / Nextcloud) ---------------- */
function browse(kind) {
  const dlg = $('#browseDlg'), list = $('#bList');
  const base = kind === 'local' ? '/api/local' : '/api/nc';
  const key = 'journal.browse.' + kind;
  const selected = new Map();
  $('#bTitle').textContent = kind === 'local' ? 'Local photos' : 'Nextcloud';
  const updateCount = () => {
    $('#bCount').textContent = selected.size ? `${selected.size} selected` : '';
    $('#bAdd').disabled = !selected.size;
  };
  async function open(dir) {
    localStorage.setItem(key, dir);
    const parts = dir.split('/').filter(Boolean);
    const crumbs = $('#bCrumbs'); crumbs.innerHTML = '';
    [['Home', '']].concat(parts.map((n, i) => [n, parts.slice(0, i + 1).join('/')])).forEach(([n, pth], i) => {
      if (i) crumbs.insertAdjacentHTML('beforeend', '<span>/</span>');
      const b = document.createElement('button'); b.type = 'button'; b.textContent = n; b.onclick = () => open(pth); crumbs.append(b);
    });
    list.innerHTML = '<p class="msg">Loading…</p>';
    let items;
    try { items = await api(`${base}/list?path=${enc(dir)}`); }
    catch (err) {
      if (dir) return open('');
      list.innerHTML = `<p class="msg">Could not open this folder: ${esc(err.message)}</p>`; return;
    }
    list.innerHTML = items.length ? '' : '<p class="msg">No folders or photos here.</p>';
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'bi' + (selected.has(it.path) ? ' sel' : ''); b.title = it.name;
      const src = kind === 'local' ? `/api/local/file?path=${enc(it.path)}` : `/api/nc/thumb?size=192&path=${enc(it.path)}`;
      b.innerHTML = it.dir ? `<span class="pic">📁</span><span class="nm">${esc(it.name)}</span>`
        : `<img class="pic" loading="lazy" src="${esc(src)}" alt=""><span class="nm">${esc(it.name)}</span>`;
      b.onclick = () => {
        if (it.dir) return open(it.path);
        selected.has(it.path) ? selected.delete(it.path) : selected.set(it.path, it);
        b.classList.toggle('sel'); updateCount();
      };
      if (!it.dir) b.ondblclick = () => { selected.set(it.path, it); finish(); };
      list.append(b);
    }
  }
  let resolveFn;
  const finish = () => { const r = [...selected.values()]; selected.clear(); dlg.close(); resolveFn(r); };
  $('#bAdd').onclick = finish;
  updateCount();
  open(localStorage.getItem(key) || '');
  dlg.showModal();
  return new Promise(res => {
    resolveFn = res;
    dlg.addEventListener('close', () => res([]), { once: true });   // no-op if already resolved by finish()
  });
}

/* ---------------- boot ---------------- */
async function loadEntries() {
  entries = (await api('/api/entries')).sort((a, b) => time(a) - time(b));
  computeRange();
  buildNodes();
  relayout();
  render();
}
(async function boot() {
  cfg = await api('/api/config').catch(() => cfg);
  await loadEntries();
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('journal.view')); } catch {}
  if (saved && saved.ppd) { ppd = clamp(saved.ppd, MIN_PPD, MAX_PPD); relayout(); }
  const center = saved?.center ?? (entries.length ? time(entries[entries.length - 1]) : Date.now());
  centerOn(center, false);
  offsetY = L.axisY - tl.clientHeight / 2; render();
  tl.focus();
})();
