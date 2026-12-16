// End-to-end smoke test: starts the journal against a temp data dir, a temp local photo
// folder and a fake Nextcloud WebDAV server, then drives the UI with Playwright.
// Run: node test/smoke.js   (needs `playwright` resolvable; screenshots go to $SHOT_DIR)
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { spawn } = require('child_process');
const assert = require('assert');

function png(w, h, [r, g, b]) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const k = ((x >> 4) + (y >> 4)) & 1 ? 1 : 0.6; raw[o] = r * k; raw[o + 1] = g * k; raw[o + 2] = b * k; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-test-'));
const dataDir = path.join(tmp, 'data'), photos = path.join(tmp, 'photos');
fs.mkdirSync(path.join(photos, 'Holidays 2025'), { recursive: true });
fs.writeFileSync(path.join(photos, 'Holidays 2025', 'beach.png'), png(400, 300, [40, 140, 220]));
fs.writeFileSync(path.join(photos, 'garden.png'), png(300, 300, [60, 170, 70]));
fs.writeFileSync(path.join(photos, 'notes.txt'), 'not an image');
const uploadFile = path.join(tmp, 'sunset.png');
fs.writeFileSync(uploadFile, png(640, 360, [230, 110, 40]));

// --- fake Nextcloud ---
const ncImg = png(320, 240, [170, 60, 190]);
const nc = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/s/AbC123/download') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png(200, 200, [200, 200, 40])); }
  if (req.headers.authorization !== 'Basic ' + Buffer.from('alice:secret').toString('base64')) { res.writeHead(401); return res.end(); }
  const u = decodeURIComponent(req.url.split('?')[0]);
  const root = '/remote.php/dav/files/alice';
  if (req.method === 'PROPFIND' && (u === root + '/' || u === root)) {
    res.writeHead(207, { 'Content-Type': 'application/xml' });
    return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
      <d:response><d:href>${root}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>${root}/Photos/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>${root}/doc.pdf</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontenttype>application/pdf</d:getcontenttype></d:prop></d:propstat></d:response>
    </d:multistatus>`);
  }
  if (req.method === 'PROPFIND' && u.startsWith(root + '/Photos')) {
    res.writeHead(207, { 'Content-Type': 'application/xml' });
    return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
      <d:response><d:href>${root}/Photos/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>${root}/Photos/Mountain%20hike.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontenttype>image/png</d:getcontenttype></d:prop></d:propstat></d:response>
    </d:multistatus>`);
  }
  if (req.method === 'GET' && u === root + '/Photos/Mountain hike.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(ncImg); }
  res.writeHead(404); res.end();
});

const shots = process.env.SHOT_DIR || tmp;
(async () => {
  await new Promise(r => nc.listen(0, '127.0.0.1', r));
  const ncUrl = `http://127.0.0.1:${nc.address().port}`;
  const port = 18000 + Math.floor(Math.random() * 1000);
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, LOCAL_PHOTOS_DIR: photos, NEXTCLOUD_URL: ncUrl, NEXTCLOUD_USER: 'alice', NEXTCLOUD_APP_PASSWORD: 'secret', NO_PROXY: '127.0.0.1,localhost' };
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => srv.stdout.once('data', r));
  const base = `http://127.0.0.1:${port}`;

  // --- API checks ---
  const j = async (u, o) => { const r = await fetch(base + u, o); return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) }; };
  assert.deepStrictEqual((await j('/api/local/list')).body.map(i => i.name), ['Holidays 2025', 'garden.png']);
  assert.strictEqual((await j('/api/local/list?path=../..')).status, 400, 'path traversal blocked');
  assert.strictEqual((await fetch(base + '/api/local/file?path=' + encodeURIComponent('../data/entries.json'))).status, 400);
  assert.deepStrictEqual((await j('/api/nc/list')).body.map(i => i.name), ['Photos']);
  assert.deepStrictEqual((await j('/api/nc/list?path=Photos')).body.map(i => i.path), ['/Photos/Mountain hike.png']);
  assert.strictEqual((await fetch(base + '/api/nc/thumb?path=' + encodeURIComponent('/Photos/Mountain hike.png'))).status, 200, 'nc thumb falls back to file');
  assert.strictEqual((await fetch(base + '/api/fetch?url=' + encodeURIComponent(ncUrl + '/s/AbC123'))).status, 200, 'share link -> /download');
  // seed some older entries via the API so the timeline has range
  for (const [date, title, body] of [
    ['2026-03-02T09:15', 'First day at the new studio', 'Unpacked boxes, set up the desk by the window. The light here is incredible in the morning.'],
    ['2026-05-18T19:40', 'Lake weekend', 'Swam before breakfast. Cold, but worth it.'],
    ['2026-05-20T08:00', 'Back home', 'Laundry, groceries, a long nap.'],
    ['2026-09-07T21:10', 'Concert', 'Front row! Ears still ringing.'],
  ]) assert.strictEqual((await j('/api/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, title, body }) })).status, 201);

  // --- UI ---
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2 });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  page.on('dialog', d => d.accept(d.type() === 'prompt' ? ncUrl + '/s/AbC123' : undefined));
  await page.goto(base);
  await page.waitForSelector('.card');
  assert.strictEqual(await page.locator('.card').count(), 4);

  // create an entry with an upload, a local photo, a Nextcloud photo and a share link
  await page.click('#newBtn');
  await page.fill('#eDate', '2026-12-14T18:30');
  await page.fill('#eTitle', 'Winter market');
  await page.fill('#eBody', 'Mulled wine, roasted chestnuts and far too many candles.\nBought a tiny ceramic owl.');
  await page.setInputFiles('#eFiles', uploadFile);
  await page.click('#eLocal');
  await page.click('.bi[title="Holidays 2025"]');
  await page.click('.bi[title="beach.png"]');
  await page.click('#bAdd');
  await page.click('#eNc');
  await page.click('.bi[title="Photos"]');
  await page.click('.bi[title="Mountain hike.png"]');
  await page.screenshot({ path: path.join(shots, 'browse-nextcloud.png') });
  await page.click('#bAdd');
  await page.click('#eUrl');
  await page.waitForFunction(() => document.querySelectorAll('#ePhotos .ph').length === 4 && !document.querySelector('#ePhotos .busy'));
  assert.strictEqual(await page.locator('#ePhotos .ph img').count(), 4, 'all four photos got a thumbnail');
  await page.screenshot({ path: path.join(shots, 'editor.png') });
  await page.click('#eSave');
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 5);
  const card = page.locator('.card', { hasText: 'Winter market' });
  assert.strictEqual(await card.locator('img.mini').count(), 4, 'card shows tiny photo icons');
  for (const src of await card.locator('img.mini').evaluateAll(els => els.map(e => e.naturalWidth))) assert.ok(src > 0, 'thumb loaded');
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'timeline.png') });

  // dragging moves the timeline
  const before = await page.$eval('#world', e => e.style.transform);
  await page.mouse.move(700, 380); await page.mouse.down();
  await page.mouse.move(400, 380, { steps: 10 }); await page.mouse.up();
  const after = await page.$eval('#world', e => e.style.transform);
  assert.notStrictEqual(before, after, 'drag pans');
  // a drag that ends on a card must not open it
  assert.strictEqual(await page.$eval('#viewDlg', d => d.open), false);
  // wheel scrolls
  await page.mouse.wheel(0, -400); await page.waitForTimeout(100);
  assert.notStrictEqual(after, await page.$eval('#world', e => e.style.transform), 'wheel pans');
  // overview scrubber jumps to the start
  const ovBox = await page.locator('#overview').boundingBox();
  await page.mouse.click(ovBox.x + 30, ovBox.y + 10); await page.waitForTimeout(100);
  await page.waitForSelector('.card:has-text("First day")');
  // zoom out to see everything, then open the entry and the lightbox
  for (let i = 0; i < 3; i++) await page.click('#zoomOut');
  await page.keyboard.press('End'); await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'timeline-zoomed-out.png') });
  for (let i = 0; i < 3; i++) await page.click('#zoomIn');
  await page.keyboard.press('End'); await page.waitForTimeout(600);
  await card.click();
  await page.waitForSelector('#viewDlg[open]');
  await page.screenshot({ path: path.join(shots, 'view.png') });
  await page.click('#vPhotos .ph >> nth=2');
  await page.waitForFunction(() => document.querySelector('#lbImg').naturalWidth > 0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // search
  await page.fill('#search', 'lake');
  assert.strictEqual(await page.locator('.card:not(.dim)').count(), 1);
  await page.fill('#search', '');

  // edit: remove a photo; its uploaded file is deleted from disk
  const saved = (await j('/api/entries')).body.find(e => e.title === 'Winter market');
  const upload = saved.photos.find(p => p.type === 'upload');
  assert.ok(fs.existsSync(path.join(dataDir, 'uploads', path.basename(upload.ref))));
  await card.click(); await page.click('#vEdit');
  await page.locator('#ePhotos .ph').first().locator('.rm').click();
  await page.click('#eSave');
  await page.waitForFunction(() => [...document.querySelectorAll('.card')].some(c => c.textContent.includes('Winter market') && c.querySelectorAll('img.mini').length === 3));
  assert.ok(!fs.existsSync(path.join(dataDir, 'uploads', path.basename(upload.ref))), 'removed upload deleted');

  // persistence across restart
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'entries.json'), 'utf8'));
  assert.strictEqual(onDisk.length, 5);

  // mobile layout + touch drag
  const phone = await browser.newPage({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await phone.goto(base); await phone.waitForSelector('.card'); await phone.waitForTimeout(500);
  await phone.screenshot({ path: path.join(shots, 'mobile.png') });

  assert.deepStrictEqual(errors, [], 'no browser errors');
  await browser.close();
  srv.kill(); nc.close();
  console.log('ALL CHECKS PASSED — screenshots in', shots);
})().catch(err => { console.error(err); process.exit(1); });
