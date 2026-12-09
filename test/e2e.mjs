// Drives the real app on a virtual display: picks an area with the mouse,
// checks the captured pixels are the right ones, asks a pretend model, and
// opens a guest link in a separate browser. Run with: npm run e2e
//
// Set SAURON_E2E_TUNNEL=1 to also open a real Cloudflare tunnel for a few
// seconds and load the guest page through it (shows only the test pattern).

import { _electron as electron, chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { fakeOpenAI } = createRequire(import.meta.url)('./fake-openai.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = path.join(root, '.e2e');
fs.mkdirSync(shots, { recursive: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sauron-e2e-'));
const step = (name) => console.log(`ok  ${name}`);

// What the Eye in the header is doing: whether its clip of fire is running,
// and how far its lids are open (the clip-path's vertical radius).
const eyeOf = (page) => page.evaluate(async () => {
  const fire = document.querySelector('.brand .eye-fire');
  const at = fire.currentTime;
  await new Promise((r) => setTimeout(r, 700));
  return {
    loaded: fire.videoWidth > 0,
    burning: !fire.paused && fire.currentTime !== at,
    lids: getComputedStyle(fire).clipPath,
    lid: getComputedStyle(document.querySelector('.brand .eye-lid')).opacity,
    file: fire.currentSrc.split('/').pop(),
  };
});

// A pretend model service that remembers what it was sent.
const seen = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'pretend-vision' }] })); }
    seen.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const say = (content) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    say('The invoice number is **4471**.\n\n');
    setTimeout(() => { say('Copy it with:\n\n```\nINVOICE 4471\n```\n'); res.end('data: [DONE]\n\n'); }, 150);
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const modelBase = `http://127.0.0.1:${model.address().port}/v1`;

// A pretend OpenAI, so Sign in with ChatGPT can be driven without a real account.
const openai = await fakeOpenAI();

const app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, SAURON_USERDATA: userData, SAURON_E2E: '1', SAURON_E2E_OPENAI: JSON.stringify(openai.endpoints) } });
let failed = null;
try {
  const page = await app.firstWindow();
  await page.waitForSelector('#shut-title');
  assert.equal(await page.textContent('#shut-title'), 'The Eye is shut');
  const shutEye = await eyeOf(page);
  assert.equal(shutEye.burning, false, 'a shut Eye does not burn');
  assert.match(shutEye.lids, /ellipse\(72% 0%/, 'its lids are closed');
  assert.equal(shutEye.lid, '1');
  await page.screenshot({ path: path.join(shots, '01-shut.png') });
  step('opens with the Eye shut and nothing watched');

  // Something known to look at: four coloured quarters filling the screen.
  const screenSize = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().size);
  await app.evaluate(async ({ BrowserWindow }, size) => {
    const w = new BrowserWindow({ x: 0, y: 0, width: size.width, height: size.height, frame: false, show: false });
    const html = `<body style="margin:0;display:grid;grid-template:1fr 1fr/1fr 1fr;height:100vh;font:700 44px sans-serif;color:#fff">
      <div style="background:#e00000;padding:130px 0 0 130px">INVOICE 4471</div><div style="background:#00b000"></div>
      <div style="background:#0000e0"></div><div style="background:#e0c000"></div></body>`;
    await w.loadURL(`data:text/html,${encodeURIComponent(html)}`);
    w.showInactive();
    global.pattern = w;
  }, screenSize);
  const hx = screenSize.width / 2;
  const hy = screenSize.height / 2;

  // Draw an area with the mouse, then pull its corner to resize it.
  await page.evaluate(() => document.getElementById('pick-first').click());
  const overlay = await app.waitForEvent('window', { predicate: async (w) => (await w.title()).startsWith('Choose what') });
  await overlay.waitForSelector('#hint');
  await overlay.mouse.move(100, 100);
  await overlay.mouse.down();
  await overlay.mouse.move(300, 250, { steps: 4 });
  await overlay.mouse.move(500, 400, { steps: 4 });
  await overlay.mouse.up();
  assert.equal(await overlay.textContent('#size'), '400 × 300');
  await overlay.mouse.move(500, 400);
  await overlay.mouse.down();
  await overlay.mouse.move(700, 420, { steps: 5 });
  await overlay.mouse.up();
  assert.equal(await overlay.textContent('#size'), '600 × 320');
  await overlay.screenshot({ path: path.join(shots, '02-picker.png') });
  await overlay.keyboard.press('Enter').catch(() => {}); // the picker closes itself on Enter, mid-keypress
  await page.waitForFunction(() => !document.getElementById('frame').hidden);
  const region = await app.evaluate(() => global.sauronE2E.region());
  assert.deepEqual({ x: region.x, y: region.y, width: region.width, height: region.height, whole: region.whole }, { x: 100, y: 100, width: 600, height: 320, whole: false });
  step('an area drawn and resized with the mouse becomes the watched area');

  // The pixels: an area straddling the centre must show all four quarters in place.
  const colours = await app.evaluate(async ({ nativeImage }, at) => {
    const e = global.sauronE2E;
    e.setRegion({ displayId: e.region().displayId, x: at.x - 100, y: at.y - 100, width: 200, height: 200, whole: false });
    const frame = await e.hub.refresh();
    const img = nativeImage.createFromBuffer(frame.jpeg);
    const bmp = img.toBitmap();
    const { width } = img.getSize();
    const px = (x, y) => { const i = (y * width + x) * 4; return [bmp[i + 2], bmp[i + 1], bmp[i]]; }; // BGRA -> RGB
    return { size: img.getSize(), tl: px(20, 20), tr: px(180, 20), bl: px(20, 180), br: px(180, 180) };
  }, { x: hx, y: hy });
  const near = (got, want) => got.every((v, i) => Math.abs(v - want[i]) < 40);
  assert.deepEqual(colours.size, { width: 200, height: 200 });
  assert.ok(near(colours.tl, [224, 0, 0]), `top left should be red, got ${colours.tl}`);
  assert.ok(near(colours.tr, [0, 176, 0]), `top right should be green, got ${colours.tr}`);
  assert.ok(near(colours.bl, [0, 0, 224]), `bottom left should be blue, got ${colours.bl}`);
  assert.ok(near(colours.br, [224, 192, 0]), `bottom right should be yellow, got ${colours.br}`);
  step('the captured picture is exactly the chosen area, pixel for pixel');

  // Back to the area with the invoice text for the conversation.
  await app.evaluate(() => { const e = global.sauronE2E; e.setRegion({ displayId: e.region().displayId, x: 100, y: 100, width: 600, height: 320, whole: false }); });

  // Add a model through Settings, as a person would.
  await page.click('#open-settings');
  await page.selectOption('#svc', 'custom');
  await page.fill('#addr', modelBase);
  await page.click('#find-models');
  await page.waitForFunction(() => document.querySelectorAll('#model-options option').length === 1);
  await page.fill('#model-name', 'pretend-vision');
  await page.fill('#key', 'sk-e2e-secret');
  await page.click('#save-model');
  await page.waitForSelector('#model-list input[type=radio]');
  await page.screenshot({ path: path.join(shots, '03-settings.png') });
  await page.click('#settings .sheet-head button');
  assert.ok(!fs.readFileSync(path.join(userData, 'settings.json'), 'utf8').includes('sk-e2e-secret'), 'key not in the clear');
  step('a model is added in Settings and its key is stored sealed');

  await page.fill('#question', 'What is the invoice number?');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.turn.a:not(.pending) pre'));
  assert.equal(await page.textContent('.turn.a strong'), '4471');
  assert.match(await page.textContent('.turn.q .saw'), /Sauron looked at 600 × 320/);
  const sent = seen[0].messages.at(-1).content;
  const got = await app.evaluate(({ nativeImage }, b64) => nativeImage.createFromBuffer(Buffer.from(b64, 'base64')).getSize(), sent[1].image_url.url.split(',')[1]);
  assert.deepEqual(got, { width: 600, height: 320 });
  fs.writeFileSync(path.join(shots, 'sent-to-model.jpg'), Buffer.from(sent[1].image_url.url.split(',')[1], 'base64'));
  // The mark around the area is on screen by now. It must be there, and must not be in the way.
  const mark = await app.evaluate(async ({ nativeImage }, b64) => {
    const e = global.sauronE2E;
    const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
    const bmp = img.toBitmap();
    const i = (250 * 600 + 300) * 4;
    const strip = await e.capture({ displayId: e.region().displayId, x: 96, y: 150, width: 3, height: 40 }, 4096);
    const sb = nativeImage.createFromBuffer(strip.jpeg).toBitmap();
    return { centre: [bmp[i + 2], bmp[i + 1], bmp[i]], strip: [sb[2], sb[1], sb[0]] };
  }, sent[1].image_url.url.split(',')[1]);
  assert.ok(near(mark.centre, [224, 0, 0]), `the model should see the red quarter, got ${mark.centre}`);
  assert.ok(near(mark.strip, [255, 138, 31]), `the mark beside the area should be ember, got ${mark.strip}`);
  const openEye = await eyeOf(page);
  assert.ok(openEye.loaded && openEye.burning, `the Eye burns while it watches, got ${JSON.stringify(openEye)}`);
  assert.match(openEye.lids, /ellipse\(72% 72%/, 'its lids are open');
  assert.equal(openEye.lid, '0');
  await page.screenshot({ path: path.join(shots, '04-answer.png') });
  step('a question reaches the model with the watched area attached, and the answer streams back');
  step('the mark around the area is visible and does not cover it');

  // A link for the same network, opened in a separate browser as a phone would.
  await page.click('#open-remote');
  await page.check('#lan');
  await page.waitForSelector('#lan-box .url');
  const link = await page.textContent('#lan-box .url');
  await page.screenshot({ path: path.join(shots, '05-remote.png') });
  await page.click('#remote .sheet-head button');
  const guestPort = new URL(link).port;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || path.join(os.homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome') });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await phone.goto(`http://127.0.0.1:${guestPort}/${new URL(link).search}`);
  await phone.waitForFunction(() => !document.getElementById('frame').hidden && document.getElementById('frame').naturalWidth === 600);
  assert.equal(new URL(phone.url()).search, '', 'the secret leaves the address bar');
  assert.equal(await phone.isVisible('#open-settings'), false);
  assert.equal(await phone.isVisible('#pause'), false);
  assert.equal(await phone.textContent('.turn.a strong'), '4471', 'the guest sees the conversation so far');
  await page.waitForFunction(() => /One person is watching/.test(document.getElementById('guest-note').textContent));
  await phone.fill('#question', 'And from the phone?');
  await phone.keyboard.press('Enter');
  await phone.waitForFunction(() => document.querySelectorAll('.turn.a:not(.pending)').length === 2);
  await page.waitForFunction(() => document.querySelectorAll('.turn.a:not(.pending)').length === 2);
  assert.match(await page.textContent('.turn.q:nth-of-type(3) .who'), /Through a link/);
  const guestEye = await eyeOf(phone);
  assert.ok(guestEye.loaded && guestEye.burning, `the guest sees the Eye burn too, got ${JSON.stringify(guestEye)}`);
  await phone.screenshot({ path: path.join(shots, '06-guest-phone.png') });
  await page.screenshot({ path: path.join(shots, '07-owner-with-guest.png') });
  step('a guest link shows the live area and the shared conversation, without the owner controls');

  if (process.env.SAURON_E2E_TUNNEL) {
    await page.click('#open-remote');
    await page.check('#tunnel');
    await page.waitForSelector('#tunnel-box .url', { timeout: 60000 });
    const far = await page.textContent('#tunnel-box .url');
    assert.match(far, /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/\?k=/);
    let status = 0;
    for (let i = 0; i < 20 && status !== 200; i += 1) {
      status = await fetch(`${new URL(far).origin}/api/state`, { headers: { cookie: `sauron_g=${new URL(far).searchParams.get('k')}` } }).then((r) => r.status).catch(() => 0);
      if (status !== 200) await new Promise((r) => setTimeout(r, 1500));
    }
    assert.equal(status, 200, 'the guest door answers through the tunnel');
    assert.equal(await fetch(`${new URL(far).origin}/api/state`).then((r) => r.status), 401, 'and still refuses without the token');
    await page.uncheck('#tunnel');
    await page.waitForFunction(() => document.getElementById('tunnel-box').hidden);
    await page.click('#remote .sheet-head button');
    step('the anywhere link works through a real tunnel and closes again');
  }

  // Turning the link off shuts the guest out.
  await page.click('#open-remote');
  await page.uncheck('#lan');
  await page.waitForFunction(() => document.getElementById('lan-box').hidden);
  await page.click('#remote .sheet-head button');
  await assert.rejects(fetch(`http://127.0.0.1:${guestPort}/api/state`));
  await browser.close();
  step('turning the link off closes the guest door');

  // Sign in with ChatGPT from Settings. The test plays the browser: it takes the
  // address Sauron opened and comes back the way OpenAI's page would.
  await page.click('#open-settings');
  await page.selectOption('#svc', 'chatgpt');
  assert.equal(await page.isVisible('#key'), false, 'no key is asked for');
  assert.equal(await page.isVisible('#addr'), false);
  assert.equal(await page.isVisible('#save-model'), false, 'nothing to save before signing in');
  assert.equal((await page.textContent('#chatgpt-go')).trim(), 'Continue with ChatGPT');
  await page.screenshot({ path: path.join(shots, '09-chatgpt-signed-out.png') });
  await page.click('#chatgpt-go');
  await page.waitForFunction(() => /Finish signing in/.test(document.getElementById('chatgpt-text').textContent));
  const opened = await app.evaluate(() => global.sauronE2E.browsed);
  assert.match(opened, /client_id=dynamic_agent_client/);
  assert.equal((await fetch(openai.approve(opened))).status, 200);
  await page.waitForSelector('#plan-welcome[open]');
  assert.equal(await page.textContent('#plan-welcome h2'), "You're using your ChatGPT plan");
  await page.screenshot({ path: path.join(shots, '10-chatgpt-welcome.png') });
  await page.click('#plan-welcome button');
  await page.waitForFunction(() => /Signed in as ana@example\.test/.test(document.getElementById('chatgpt-text').textContent));
  await page.waitForFunction(() => [...document.querySelectorAll('#model-options option')].some((o) => o.value === 'gpt-plan-vision'), null, { timeout: 5000 });
  await page.fill('#model-name', 'gpt-plan-vision');
  await page.click('#save-model');
  await page.waitForFunction(() => [...document.querySelectorAll('#model-list li')].some((li) => /gpt-plan-vision/.test(li.textContent)));
  await page.screenshot({ path: path.join(shots, '11-chatgpt-signed-in.png') });
  await page.click('#settings .sheet-head button');
  assert.equal(await page.isVisible('#plan-welcome'), false, 'the notice does not come back');
  assert.match(await page.textContent('#plan-note'), /Using ChatGPT plan\s+Manage usage/);
  assert.equal(await page.getAttribute('#plan-note a', 'href'), 'https://chatgpt.com/settings/usage');
  const before = await page.locator('.turn.a:not(.pending)').count();
  await page.fill('#question', 'And on my plan?');
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => document.querySelectorAll('.turn.a:not(.pending)').length === n + 1, before);
  assert.equal(await page.textContent('.turn.a:last-of-type .body'), 'Plan says hi.');
  const onPlan = openai.responses.at(-1);
  assert.match(onPlan.auth, /^Bearer at-/);
  assert.equal(onPlan.json.input.at(-1).content[1].type, 'input_image', 'the watched area goes along');
  await page.screenshot({ path: path.join(shots, '12-chatgpt-answer.png') });
  const kept = fs.readFileSync(path.join(userData, 'settings.json'), 'utf8');
  assert.ok(!/at-\d|rt-\d/.test(kept), 'the sign-in tokens are stored sealed');
  step('Sign in with ChatGPT from Settings, and a question is answered on the plan with the screen attached');

  await page.click('#pause');
  await page.waitForFunction(() => document.getElementById('caption-text').textContent === 'Paused');
  assert.equal(await page.textContent('#shut-title'), 'The Eye is resting');
  assert.equal((await eyeOf(page)).burning, false, 'a resting Eye does not burn');
  await page.screenshot({ path: path.join(shots, '08-paused.png') });
  await page.click('#close-eye');
  await page.waitForFunction(() => document.getElementById('shut-title').textContent === 'The Eye is shut');
  assert.equal(await app.evaluate(() => global.sauronE2E.region()), null);
  step('pause rests the Eye; stop watching shuts it');

  // Starting to watch again, with and without a new conversation.
  assert.ok(await page.locator('.turn').count() > 0);
  assert.equal(await page.isChecked('#fresh'), false);
  await page.click('#whole-first');
  await page.waitForFunction(() => /Watching all of/.test(document.getElementById('caption-text').textContent));
  assert.ok(await page.locator('.turn').count() > 0, 'the conversation is kept unless asked otherwise');
  await page.click('#close-eye');
  await page.waitForSelector('#fresh-row:not([hidden])');
  await page.check('#fresh');
  await page.screenshot({ path: path.join(shots, '13-new-conversation.png') });
  await page.click('#whole-first');
  await page.waitForFunction(() => document.querySelectorAll('.turn').length === 0);
  await page.click('#close-eye');
  await page.waitForFunction(() => document.getElementById('shut-title').textContent === 'The Eye is shut');
  step('watching starts with the conversation kept, or with a new one when that is ticked');
  step('the Eye burns while it watches, for owner and guest, and its lids close when it stops');
} catch (err) {
  failed = err;
  for (const [i, w] of app.windows().entries()) await w.screenshot({ path: path.join(shots, `failed-${i}.png`) }).catch(() => {});
} finally {
  await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
  model.close();
  openai.server.close();
  fs.rmSync(userData, { recursive: true, force: true });
}
if (failed) { console.error(failed); process.exit(1); }
console.log(`\nAll steps passed. Screenshots in ${shots}`);
