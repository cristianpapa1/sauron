'use strict';
// Draws the app and tray icons from the eye. Run with: npm run icons
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow } = require('electron');

const root = path.join(__dirname, '..');
const eye = fs.readFileSync(path.join(root, 'src', 'ui', 'eye.svg'), 'utf8');
const bare = eye.replace(/<rect[^>]*\/>/, ''); // the tray icon has no tile behind it

let win = null;
async function draw(svg, size, file) {
  win = win || new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  const page = path.join(os.tmpdir(), `sauron-icon-${size}.html`);
  fs.writeFileSync(page, `<body style="margin:0;background:transparent;overflow:hidden">${svg.replace('<svg ', `<svg width="${size}" height="${size}" style="display:block" `)}</body>`);
  await win.loadFile(page);
  await new Promise((r) => setTimeout(r, 400));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, img.resize({ width: size, height: size }).toPNG());
  fs.rmSync(page);
  console.log(file, size);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  await draw(eye, 512, path.join(root, 'build', 'icon.png'));
  await draw(eye, 256, path.join(root, 'src', 'assets', 'icon.png'));
  await draw(bare, 32, path.join(root, 'src', 'assets', 'tray.png'));
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
