'use strict';
// The desktop shell: the window, the tray, the area picker, the mark around the
// watched area, and the one thing only a desktop app can do, which is look at
// the screen. Everything else lives in ../core and is served to the window.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, Tray, Menu, screen, desktopCapturer, globalShortcut, nativeImage, safeStorage, shell, ipcMain } = require('electron');
const { Store, plainCodec } = require('../core/store');
const { Hub } = require('../core/hub');

const HOTKEYS = { pick: 'Ctrl+Alt+S', ask: 'Ctrl+Alt+Space' };
const ASSETS = path.join(__dirname, '..', 'assets');
const argOf = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const selftestOut = argOf('selftest');
const smokeOut = argOf('smoke');

if (process.env.SAURON_USERDATA) app.setPath('userData', process.env.SAURON_USERDATA);
if (smokeOut) app.setPath('userData', path.join(app.getPath('temp'), `sauron-smoke-${process.pid}`));
app.setAppUserModelId('app.sauron.desktop');

let store = null;
let hub = null;
let hubUrl = null;
let win = null;
let tray = null;
let frameWin = null;
let picking = null;
let quitting = false;
let region = null; // { displayId, x, y, width, height, whole } in that display's own units

// ---------- displays and the watched area

function displayOf(r) {
  return screen.getAllDisplays().find((d) => String(d.id) === String(r.displayId)) || null;
}

function wholeOf(display) {
  return { displayId: display.id, x: 0, y: 0, width: display.bounds.width, height: display.bounds.height, whole: true };
}

function regionInfo() {
  if (!region) return null;
  const all = screen.getAllDisplays();
  const n = all.findIndex((d) => String(d.id) === String(region.displayId)) + 1;
  return { label: all.length > 1 ? `screen ${n}` : 'the screen', whole: !!region.whole };
}

function setRegion(next) {
  const starting = !region && !!next;
  region = next;
  store.set({ region });
  if (next && hub.paused) hub.paused = false;
  if (starting) hub.watchingStarted(); // a new conversation, if that is the owner's choice
  hub.dropFrame();
  showFrame();
  hub.changed();
  if (next) hub.refresh().catch(() => {});
}

// One look at the watched area, as a JPEG no larger than the chosen sharpness.
async function capture(r = region, maxEdge = store.data.capture.maxEdge) {
  if (!r) return null;
  const display = displayOf(r);
  if (!display) return null;
  const scale = display.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) },
  });
  const all = screen.getAllDisplays();
  const source = sources.find((s) => String(s.display_id) === String(display.id))
    || (sources.length === all.length ? sources[all.findIndex((d) => d.id === display.id)] : null)
    || (sources.length === 1 ? sources[0] : null);
  if (!source || source.thumbnail.isEmpty()) return null;

  let img = source.thumbnail;
  const full = img.getSize();
  const kx = full.width / display.size.width;
  const ky = full.height / display.size.height;
  const x = Math.max(0, Math.min(full.width - 1, Math.round(r.x * kx)));
  const y = Math.max(0, Math.min(full.height - 1, Math.round(r.y * ky)));
  const width = Math.max(1, Math.min(full.width - x, Math.round(r.width * kx)));
  const height = Math.max(1, Math.min(full.height - y, Math.round(r.height * ky)));
  if (x || y || width !== full.width || height !== full.height) img = img.crop({ x, y, width, height });

  const edge = Math.max(width, height);
  if (edge > maxEdge) img = img.resize({ width: Math.round((width * maxEdge) / edge), height: Math.round((height * maxEdge) / edge), quality: 'best' });
  const out = img.getSize();
  return { jpeg: img.toJPEG(82), w: out.width, h: out.height };
}

// ---------- the mark around the watched area

function hideFrame() {
  if (frameWin && !frameWin.isDestroyed()) frameWin.destroy();
  frameWin = null;
}

function showFrame(r = region) {
  hideFrame();
  if (!r) return;
  const display = displayOf(r);
  if (!display) return;
  // An outline one step outside the watched area, so it stays out of the
  // picture, except where the area touches the edge of the screen and the
  // outline has to move in to remain visible.
  //
  // It is a see-through window that lets every click pass. Windows will not
  // allow windows as thin as the outline (it enforces a minimum size), so
  // four separate strips are not an option there; and on Linux a display with
  // no compositor cannot do see-through, so there the window is also cut down
  // to the outline's shape. `--selftest` checks the result on the real screen.
  const t = 3;
  const pad = t + 1;
  const b = display.bounds;
  const left = Math.max(b.x, b.x + r.x - pad);
  const top = Math.max(b.y, b.y + r.y - pad);
  const right = Math.min(b.x + b.width, b.x + r.x + r.width + pad);
  const bottom = Math.min(b.y + b.height, b.y + r.y + r.height + pad);
  const bounds = { x: left, y: top, width: right - left, height: bottom - top };
  const w = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    focusable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  frameWin = w;
  w.setIgnoreMouseEvents(true);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.loadFile(path.join(__dirname, 'frame.html'));
  w.once('ready-to-show', () => {
    if (w.isDestroyed()) return;
    w.setBounds(bounds);
    if (process.platform === 'linux') {
      w.setShape([
        { x: 0, y: 0, width: bounds.width, height: t },
        { x: 0, y: bounds.height - t, width: bounds.width, height: t },
        { x: 0, y: t, width: t, height: bounds.height - 2 * t },
        { x: bounds.width - t, y: t, width: t, height: bounds.height - 2 * t },
      ]);
    }
    w.showInactive();
    markPaused();
  });
}

function markPaused() {
  if (!frameWin || frameWin.isDestroyed()) return;
  frameWin.webContents.executeJavaScript(`document.body.classList.toggle('paused', ${hub && hub.paused ? 'true' : 'false'})`).catch(() => {});
}

// ---------- choosing the area

function pickRegion() {
  if (picking) return picking.promise;
  hideFrame();
  const wins = [];
  let settle;
  const promise = new Promise((resolve) => { settle = resolve; });
  const finish = (next) => {
    if (!picking) return;
    picking = null;
    for (const w of wins) if (!w.isDestroyed()) w.destroy();
    if (next) setRegion(next); else showFrame();
    settle(next || null);
  };
  picking = { promise, wins, finish };

  const under = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  for (const d of screen.getAllDisplays()) {
    const w = openOverlay(d, d.id === under.id);
    w.on('closed', () => finish(null));
    wins.push(w);
  }
  return promise;
}

function openOverlay(d, takeFocus) {
  const w = new BrowserWindow({
    ...d.bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    title: 'Choose what Sauron may watch',
    webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), sandbox: true, contextIsolation: true },
  });
  w.sauronDisplay = d;
  w.setAlwaysOnTop(true, 'screen-saver');
  w.loadFile(path.join(__dirname, 'overlay.html'));
  w.once('ready-to-show', () => {
    if (w.isDestroyed()) return;
    w.setBounds(d.bounds);
    if (takeFocus) { w.show(); w.focus(); } else w.showInactive();
  });
  return w;
}

function overlayOf(event) {
  if (!picking) return null;
  return picking.wins.find((w) => !w.isDestroyed() && w.webContents === event.sender) || null;
}

ipcMain.handle('overlay:start', (event) => {
  const w = overlayOf(event);
  if (!w || !region || region.whole || String(region.displayId) !== String(w.sauronDisplay.id)) return null;
  return { x: region.x, y: region.y, width: region.width, height: region.height };
});
ipcMain.on('overlay:claim', (event) => {
  const w = overlayOf(event);
  if (!w) return;
  for (const other of picking.wins) if (other !== w && !other.isDestroyed()) other.webContents.send('overlay:drop');
});
ipcMain.on('overlay:confirm', (event, rect) => {
  const w = overlayOf(event);
  if (!w || !rect) return;
  const b = w.sauronDisplay.bounds;
  const x = Math.max(0, Math.min(b.width - 1, Math.round(Number(rect.x) || 0)));
  const y = Math.max(0, Math.min(b.height - 1, Math.round(Number(rect.y) || 0)));
  const width = Math.max(1, Math.min(b.width - x, Math.round(Number(rect.width) || 0)));
  const height = Math.max(1, Math.min(b.height - y, Math.round(Number(rect.height) || 0)));
  const whole = x === 0 && y === 0 && width === b.width && height === b.height;
  picking.finish({ displayId: w.sauronDisplay.id, x, y, width, height, whole });
});
ipcMain.on('overlay:whole', (event) => {
  const w = overlayOf(event);
  if (w) picking.finish(wholeOf(w.sauronDisplay));
});
ipcMain.on('overlay:cancel', (event) => {
  if (overlayOf(event)) picking.finish(null);
});

// ---------- the window and the tray

function iconOf(name) {
  return nativeImage.createFromPath(path.join(ASSETS, name));
}

// The tray wears the Eye: burning while Sauron watches, a shut lid otherwise.
// tray-open.png is a strip of square frames of the fire, side by side.
let trayTimer = null;
let trayAt = 0;
function trayIcons() {
  if (!trayIcons.made) {
    const strip = iconOf('tray-open.png');
    const { width, height } = strip.getSize();
    const open = [];
    for (let x = 0; height && x + height <= width; x += height) open.push(strip.crop({ x, y: 0, width: height, height }));
    trayIcons.made = { open, shut: iconOf('tray-shut.png') };
  }
  return trayIcons.made;
}

function syncTrayIcon() {
  const { open, shut } = trayIcons();
  const watching = !!region && !hub.paused && open.length > 0;
  // On Linux every change of tray picture writes a file, so the Eye holds still there.
  const burning = watching && open.length > 1 && process.platform !== 'linux';
  if (!burning && trayTimer) { clearInterval(trayTimer); trayTimer = null; }
  if (!watching) return tray.setImage(shut);
  if (!burning) return tray.setImage(open[0]);
  if (trayTimer) return;
  tray.setImage(open[trayAt % open.length]);
  trayTimer = setInterval(() => {
    if (!tray || tray.isDestroyed()) return;
    trayAt = (trayAt + 1) % open.length;
    tray.setImage(open[trayAt]);
  }, 150);
}

function showWindow(focusQuestion) {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (focusQuestion) win.webContents.executeJavaScript('window.sauronFocus && window.sauronFocus()').catch(() => {});
}

function createWindow() {
  win = new BrowserWindow({
    width: 460,
    height: 780,
    minWidth: 360,
    minHeight: 480,
    title: 'Sauron',
    backgroundColor: '#17141a',
    icon: iconOf('icon.png'),
    show: false,
    autoHideMenuBar: true,
    alwaysOnTop: !!store.data.keepOnTop,
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#17141a', symbolColor: '#efe6d2', height: 46 } } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const origin = new URL(hubUrl).origin;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) e.preventDefault(); });
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    win.hide();
    if (!store.data.toldTray) {
      store.set({ toldTray: true });
      tray.displayBalloon?.({ title: 'Sauron is still running', content: 'It stays in the tray so links and shortcuts keep working. Right-click the eye to quit.' });
    }
  });
  win.loadURL(hubUrl);
}

function syncShell() {
  markPaused();
  if (!tray) return;
  syncTrayIcon();
  const guests = hub.guests();
  const state = !region ? 'not watching' : hub.paused ? 'paused' : region.whole ? 'watching the whole screen' : 'watching part of the screen';
  tray.setToolTip(`Sauron, ${state}${guests ? `, ${guests} connected through a link` : ''}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Sauron', click: () => showWindow(false) },
    { label: 'Choose an area', accelerator: HOTKEYS.pick, click: () => pickRegion() },
    { label: hub.paused ? 'Resume watching' : 'Pause watching', enabled: !!region, click: () => hub.setPaused(!hub.paused) },
    { label: 'Stop watching', enabled: !!region, click: () => setRegion(null) },
    { type: 'separator' },
    { label: 'Quit Sauron', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------- start

async function selftest(outFile) {
  // Proves on this machine that the screen can be read, that the mark around
  // the watched area appears without covering it, and that the picker's veil
  // is see-through. It reduces what it sees to average colours and keeps no
  // picture. The veil dims the screen for about a second.
  const report = { ok: false, platform: process.platform, electron: process.versions.electron };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const average = async (r) => {
    const shot = await capture(r, 4096);
    if (!shot) return null;
    const bmp = nativeImage.createFromBuffer(shot.jpeg).toBitmap();
    const sum = [0, 0, 0];
    for (let i = 0; i < bmp.length; i += 4) { sum[0] += bmp[i + 2]; sum[1] += bmp[i + 1]; sum[2] += bmp[i]; }
    return sum.map((v) => Math.round(v / (bmp.length / 4)));
  };
  const far = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  try {
    const d = screen.getPrimaryDisplay();
    report.displays = screen.getAllDisplays().map((x) => ({ width: x.size.width, height: x.size.height, scale: x.scaleFactor }));
    report.keychain = safeStorage.isEncryptionAvailable();
    const whole = await capture(wholeOf(d), 2576);
    const part = await capture({ displayId: d.id, x: 100, y: 80, width: 400, height: 300 }, 4096);
    report.whole = whole && { w: whole.w, h: whole.h, bytes: whole.jpeg.length };
    report.part = part && { w: part.w, h: part.h, expected: { w: Math.round(400 * d.scaleFactor), h: Math.round(300 * d.scaleFactor) } };
    report.ok = !!(whole && part && part.w === report.part.expected.w && part.h === report.part.expected.h);

    const box = { displayId: d.id, x: Math.round(d.size.width / 2) - 150, y: Math.round(d.size.height / 2) - 100, width: 300, height: 200 };
    const strip = { displayId: d.id, x: box.x - 4, y: box.y + 60, width: 3, height: 80 };
    const edge = { displayId: d.id, x: box.x, y: box.y + 60, width: 4, height: 80 };
    const before = await average(box);
    const edgeBefore = await average(edge);
    showFrame(box);
    await wait(1500);
    const stripColour = await average(strip);
    const inside = await average(box);
    const edgeAfter = await average(edge);
    hideFrame();
    report.border = {
      strip: stripColour,
      isEmber: far(stripColour, [255, 138, 31]) < 45,
      insideBefore: before,
      insideAfter: inside,
      insideUntouched: far(before, inside) < 14,
      edgeBefore,
      edgeAfter,
      edgeUntouched: far(edgeBefore, edgeAfter) < 14,
    };

    await wait(300);
    const clear = await average(box);
    const veil = openOverlay(d, false);
    await wait(1300);
    const dimmed = await average(box);
    veil.destroy();
    const expected = clear.map((v, i) => Math.round(v * 0.5 + [12, 9, 14][i] * 0.5));
    report.veil = { clear, dimmed, expected, seeThrough: far(dimmed, expected) < 28 };

    try {
      const icons = trayIcons();
      const t = new Tray(icons.shut);
      for (const frame of icons.open) t.setImage(frame);
      report.tray = !icons.shut.isEmpty() && icons.open.length > 1 && icons.open.every((f) => !f.isEmpty());
      report.trayFrames = icons.open.length;
      t.destroy();
    } catch (err) { report.tray = String(err.message); }
  } catch (err) {
    report.ok = false;
    report.error = String((err && err.stack) || err);
  }
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

async function smoke(outFile) {
  // Starts everything a normal launch starts, with the window kept out of
  // sight and its own throwaway settings, and reports whether the interface
  // came up. This is what proves an installed copy is whole.
  const report = { ok: false, platform: process.platform, packaged: app.isPackaged };
  try {
    const w = new BrowserWindow({ show: false, width: 460, height: 780, webPreferences: { sandbox: true, contextIsolation: true } });
    await w.loadURL(hubUrl);
    report.page = await w.webContents.executeJavaScript(`(async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const state = await (await fetch('/api/state')).json();
      await document.fonts.ready;
      // The Eye's clip has to load and decode here, or the Eye never burns.
      const fire = document.querySelector('.eye-fire');
      for (let i = 0; i < 50 && fire.readyState < 2 && !fire.error; i += 1) await new Promise((r) => setTimeout(r, 100));
      return {
        eye: { width: fire.videoWidth, height: fire.videoHeight, ready: fire.readyState, file: fire.currentSrc.split('/').pop(), lidShown: getComputedStyle(document.querySelector('.eye-lid')).opacity },
        title: document.getElementById('shut-title').textContent,
        stillLoading: document.body.classList.contains('loading'),
        role: state.role,
        services: state.services.map((s) => s.id),
        fonts: [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family))],
        background: getComputedStyle(document.body).backgroundColor,
        addressCleaned: location.search === '',
      };
    })()`);
    report.qr = (await hub.qrFor('https://example.test/?k=smoke')).includes('<svg');
    await hub.listenGuest('127.0.0.1');
    hub.guestToken = 'smoke-token';
    const guest = await fetch(`http://127.0.0.1:${hub.guestPort}/api/state`, { headers: { cookie: 'sauron_g=smoke-token' } });
    report.guestDoor = { status: guest.status, role: (await guest.json()).role };
    report.ok = report.page.title === 'The Eye is shut' && !report.page.stillLoading && report.page.role === 'owner'
      && report.page.fonts.length >= 2 && report.qr && report.guestDoor.role === 'guest'
      && report.page.eye.width > 0 && report.page.eye.ready >= 2 && report.page.services.includes('deepseek') && report.page.services.includes('chatgpt');
  } catch (err) {
    report.error = String((err && err.stack) || err);
  }
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  await hub.stop().catch(() => {});
  // Best effort: Windows keeps some of these files locked until the app has gone.
  try { fs.rmSync(app.getPath('userData'), { recursive: true, force: true }); } catch { /* left for the system's temp cleanup */ }
  app.exit(report.ok ? 0 : 1);
}

async function main() {
  await app.whenReady();
  if (selftestOut) return selftest(selftestOut);

  Menu.setApplicationMenu(null);
  const codec = {
    seal: (text) => (safeStorage.isEncryptionAvailable() ? { how: 'os', data: safeStorage.encryptString(text).toString('base64') } : plainCodec.seal(text)),
    open: (sealed) => safeStorage.decryptString(Buffer.from(sealed.data, 'base64')),
  };
  store = new Store(path.join(app.getPath('userData'), 'settings.json'), codec);
  region = store.data.region && displayOf(store.data.region) ? store.data.region : null;

  hub = new Hub({
    store,
    capture: () => capture(),
    uiDir: path.join(__dirname, '..', 'ui'),
    binDir: path.join(app.getPath('userData'), 'bin'),
    // The end-to-end test stands in for OpenAI and for the browser.
    openai: process.env.SAURON_E2E && process.env.SAURON_E2E_OPENAI ? JSON.parse(process.env.SAURON_E2E_OPENAI) : undefined,
    native: {
      hotkeys: HOTKEYS,
      openExternal: (url) => {
        if (process.env.SAURON_E2E) { global.sauronE2E.browsed = url; return Promise.resolve(); }
        return shell.openExternal(url);
      },
      showWindow: () => showWindow(false),
      regionInfo,
      pickRegion: () => pickRegion().catch((err) => console.error('Sauron picker:', err)),
      wholeScreen: () => {
        const at = win && !win.isDestroyed() ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
        setRegion(wholeOf(at));
      },
      clearRegion: () => setRegion(null),
      setKeepOnTop: (on) => { if (win && !win.isDestroyed()) win.setAlwaysOnTop(on); },
      onChange: () => syncShell(),
    },
  });
  hubUrl = (await hub.start()).url;
  if (smokeOut) return smoke(smokeOut);

  try {
    tray = new Tray(trayIcons().shut);
    tray.on('click', () => showWindow(false));
  } catch (err) {
    console.error('Sauron: no tray here, closing the window will quit.', err.message);
    tray = null;
  }
  syncShell();
  createWindow();
  showFrame();

  globalShortcut.register(HOTKEYS.pick, () => pickRegion());
  globalShortcut.register(HOTKEYS.ask, () => showWindow(true));

  // A screen that goes away takes its watched area with it, rather than the
  // Eye quietly sliding over to some other screen.
  screen.on('display-removed', () => { if (region && !displayOf(region)) setRegion(null); });
  screen.on('display-metrics-changed', () => {
    if (!region) return;
    const d = displayOf(region);
    if (!d) return setRegion(null);
    if (region.whole) return setRegion(wholeOf(d));
    if (region.x + region.width > d.bounds.width || region.y + region.height > d.bounds.height) return setRegion(null);
    showFrame();
  });

  if (process.env.SAURON_E2E) global.sauronE2E = { hub, store, setRegion, pickRegion, picking: () => picking, region: () => region, capture };
}

if (!selftestOut && !smokeOut && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (hub) showWindow(false); });
  app.on('window-all-closed', () => { if (!tray && !selftestOut && !smokeOut) app.quit(); });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (hub) hub.stop().catch(() => {});
  });
  main().catch((err) => {
    console.error('Sauron could not start:', err);
    app.exit(1);
  });
}
