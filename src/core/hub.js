'use strict';
// The hub is the whole app minus the screen: it holds the latest frame of the
// watched area, the conversation, the model settings, and serves the interface.
//
// Two doors, on separate ports:
//   owner  127.0.0.1 only, token known only to the desktop window. Full control.
//   guest  opened only while a remote link is on. Can watch and ask, nothing else.
// Which door a request came through decides what it may do, so a guest link can
// never reach an owner action even with a stolen cookie.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const providers = require('./providers');
const { Tunnel } = require('./tunnel');
const { ChatGPT } = require('./chatgpt');

const SYSTEM_PROMPT = `You are looking at a live view of part of someone's screen and answering their questions about it.

Each question arrives with a screenshot of the area they chose to share, taken at the moment they asked, so treat it as what is on their screen right now. Earlier turns in the conversation were asked about earlier screenshots that you no longer have; the screen may have changed since.

Work from what is actually visible. Quote text, numbers, names and error messages exactly as they appear, and say where on the screen you found them when that helps. If the answer depends on something outside the shared area, or the text is too small or cut off to read with confidence, say so and say what you would need to see, rather than guessing.

The person is usually in the middle of doing something, so lead with the answer or the next step and keep it short. Use a code block for anything they would copy.

When a message comes without a screenshot, the view is paused or no area has been chosen. Answer from the conversation if you can, and mention that you cannot currently see the screen if the question needs it.`;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};
const STATIC = /^\/(?:index\.html|app\.js|app\.css|eye\.(?:png|jpg|webm|mp4)|chatgpt-logo(?:-white)?\.svg|fonts\/[a-z0-9-]+\.woff2)$/;
const MAX_HISTORY = 30;
const MAX_SHOTS = 12;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const newToken = () => crypto.randomBytes(24).toString('base64url');
const newId = () => crypto.randomBytes(6).toString('hex');

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function cookiesOf(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new HttpError(413, 'Too much data.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'That was not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

// A request that starts watching may say `{ "fresh": true | false }` to start
// a new conversation or keep the current one, whatever the saved setting is.
async function freshOf(req) {
  const body = await readJson(req);
  return typeof body.fresh === 'boolean' ? body.fresh : null;
}

// Addresses other devices could use to reach this one, best guess first.
function addresses() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const virtual = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|br-|veth/i.test(name);
      const home = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      found.push({ name, address: a.address, score: (virtual ? 0 : 2) + (home ? 1 : 0) });
    }
  }
  return found.sort((x, y) => y.score - x.score);
}

class Hub {
  constructor({ store, capture, native = {}, uiDir, binDir, guestPort = 47700, askImpl, listImpl, openai }) {
    this.store = store;
    this.capture = capture;
    this.native = native;
    this.uiDir = uiDir;
    this.askImpl = askImpl || providers.ask;
    this.listImpl = listImpl || providers.listModels;

    this.ownerToken = newToken();
    this.guestToken = null;
    this.ownerServer = null;
    this.ownerPort = 0;
    this.guestServer = null;
    this.guestHost = null;
    this.guestPort = guestPort;
    this.remote = { lan: false, tunnel: false };
    this.tunnel = new Tunnel(binDir, () => this.changed());
    // Sign in with ChatGPT. `openai` swaps OpenAI's addresses for pretend ones in tests.
    this.chatgpt = new ChatGPT({
      store,
      endpoints: openai,
      openBrowser: native.openExternal,
      onChange: () => this.changed(),
      onDone: () => this.native.showWindow?.(),
    });
    this.freshNext = null; // a one-off answer to "new conversation?" for the next start

    this.clients = new Set(); // open event streams: { res, role }
    this.thread = [];
    this.shots = new Map(); // message id -> the JPEG that went with that question
    this.frame = null;
    this.seq = 0;
    this.paused = false;
    this.busy = null;
    this.timer = null;
    this.capturing = null;
    this.qr = new Map();
  }

  // ---------- lifecycle

  async start() {
    this.ownerServer = http.createServer((req, res) => this.handle(req, res, 'owner'));
    await new Promise((resolve, reject) => {
      this.ownerServer.once('error', reject);
      this.ownerServer.listen(0, '127.0.0.1', resolve);
    });
    this.ownerPort = this.ownerServer.address().port;
    this.loop();
    return { port: this.ownerPort, url: `http://127.0.0.1:${this.ownerPort}/?k=${this.ownerToken}` };
  }

  async stop() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.busy) this.busy.abort.abort();
    this.tunnel.stop();
    this.chatgpt.dispose();
    for (const c of this.clients) c.res.end();
    this.clients.clear();
    await this.closeGuest();
    if (this.ownerServer) {
      this.ownerServer.closeAllConnections();
      await new Promise((r) => this.ownerServer.close(r));
    }
  }

  // ---------- frames

  loop() {
    clearTimeout(this.timer);
    const every = Math.max(250, Number(this.store.data.capture.intervalMs) || 1000);
    this.timer = setTimeout(async () => {
      // Nobody looking means nothing is captured.
      if (this.clients.size && !this.paused) await this.refresh().catch(() => {});
      if (this.timer) this.loop();
    }, every);
    this.timer.unref?.();
  }

  async refresh() {
    if (!this.capturing) {
      this.capturing = Promise.resolve()
        .then(() => this.capture())
        .finally(() => { this.capturing = null; });
    }
    const shot = await this.capturing;
    if (!shot) {
      if (this.frame) { this.frame = null; this.send('frame', null); }
      return null;
    }
    const hash = crypto.createHash('md5').update(shot.jpeg).digest('hex');
    if (!this.frame || this.frame.hash !== hash) {
      this.frame = { seq: ++this.seq, jpeg: shot.jpeg, w: shot.w, h: shot.h, ts: Date.now(), hash };
      this.send('frame', this.frameInfo());
    }
    return this.frame;
  }

  frameInfo() {
    return this.frame && { seq: this.frame.seq, w: this.frame.w, h: this.frame.h, ts: this.frame.ts };
  }

  dropFrame() {
    this.frame = null;
    this.send('frame', null);
  }

  // ---------- events

  send(event, data, onlyRole) {
    const text = `event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
    for (const c of this.clients) if (!onlyRole || c.role === onlyRole) c.res.write(text);
  }

  // Something other than a frame or a message changed; clients re-read the state.
  changed() {
    this.send('state', null);
    this.native.onChange?.();
  }

  guests() {
    let n = 0;
    for (const c of this.clients) if (c.role === 'guest') n += 1;
    return n;
  }

  // ---------- state

  activeProvider() {
    const d = this.store.data;
    return d.providers.find((p) => p.id === d.activeProviderId) || null;
  }

  async qrFor(url) {
    if (!url) return null;
    if (!this.qr.has(url)) {
      if (this.qr.size > 8) this.qr.clear();
      this.qr.set(url, await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#17141a', light: '#efe6d2' } }));
    }
    return this.qr.get(url);
  }

  async remoteInfo() {
    const port = this.guestServer ? this.guestServer.address().port : null;
    const q = `/?k=${this.guestToken}`;
    const addrs = this.remote.lan && port ? addresses() : [];
    const lanUrl = addrs[0] ? `http://${addrs[0].address}:${port}${q}` : null;
    const tunnelUrl = this.tunnel.url ? `${this.tunnel.url}${q}` : null;
    return {
      lan: {
        on: this.remote.lan,
        url: lanUrl,
        qr: await this.qrFor(lanUrl),
        others: addrs.slice(1).map((a) => ({ name: a.name, url: `http://${a.address}:${port}${q}` })),
        noNetwork: this.remote.lan && !lanUrl,
      },
      tunnel: { on: this.remote.tunnel, status: this.tunnel.status, url: tunnelUrl, qr: await this.qrFor(tunnelUrl), error: this.tunnel.error },
      guests: this.guests(),
    };
  }

  async snapshot(role) {
    const d = this.store.data;
    const active = this.activeProvider();
    const base = {
      role,
      paused: this.paused,
      region: this.native.regionInfo ? this.native.regionInfo() : null,
      frame: this.frameInfo(),
      model: active ? { name: active.name, model: active.model } : null,
      thread: this.thread,
      busy: this.busy ? this.busy.id : null,
      canAsk: role === 'owner' || !!d.guestsCanAsk,
    };
    if (role !== 'owner') return base;
    return {
      ...base,
      providers: d.providers.map((p) => ({ id: p.id, service: p.service, kind: p.kind, name: p.name, baseUrl: p.baseUrl, model: p.model, hasKey: !!p.key })),
      activeProviderId: d.activeProviderId,
      services: providers.SERVICES,
      remote: await this.remoteInfo(),
      settings: { capture: d.capture, guestsCanAsk: !!d.guestsCanAsk, keepOnTop: !!d.keepOnTop, freshOnStart: !!d.freshOnStart },
      chatgpt: this.chatgpt.info(),
      hotkeys: this.native.hotkeys || null,
    };
  }

  // ---------- the conversation

  clearThread() {
    if (this.busy) this.busy.abort.abort();
    this.thread = [];
    this.shots.clear();
    this.changed();
  }

  // The shell calls this when watching begins (from nothing watched to an
  // area). Whether the conversation starts over is the owner's setting, unless
  // the request that started the watching said otherwise for this once.
  watchingStarted() {
    const fresh = this.freshNext ?? !!this.store.data.freshOnStart;
    this.freshNext = null;
    if (fresh && this.thread.length) this.clearThread();
  }

  // ---------- asking

  turns() {
    const usable = this.thread.filter((m) => m.text && !m.error);
    return usable.slice(-MAX_HISTORY).map((m) => ({ role: m.role, text: m.text }));
  }

  async ask(text, from) {
    text = String(text || '').trim();
    if (!text) throw new HttpError(400, 'Write a question first.');
    if (text.length > 20000) throw new HttpError(400, 'That question is too long.');
    if (this.busy) throw new HttpError(409, 'Still answering the last question.');
    const provider = this.activeProvider();
    if (!provider) throw new HttpError(409, from === 'owner' ? 'Add a model first.' : 'No model has been set up on the watched device yet.');

    const abort = new AbortController();
    const reply = { id: newId(), role: 'assistant', text: '', ts: Date.now(), model: provider.model, service: provider.name, pending: true };
    if (provider.kind === 'chatgpt') reply.plan = true;
    this.busy = { id: reply.id, abort };

    let shot = null;
    try {
      // A fresh look at the moment of asking, so the model sees now, not a second ago.
      const frame = this.paused ? null : await this.refresh();
      if (frame) shot = { jpeg: frame.jpeg, w: frame.w, h: frame.h };
    } catch { /* ask without a picture rather than fail */ }

    const question = { id: newId(), role: 'user', text, from, ts: Date.now(), saw: shot ? { w: shot.w, h: shot.h } : null };
    if (shot) {
      this.shots.set(question.id, shot.jpeg);
      while (this.shots.size > MAX_SHOTS) this.shots.delete(this.shots.keys().next().value);
    }
    this.thread.push(question);
    this.send('msg', question);
    const turns = this.turns();
    this.thread.push(reply);
    this.send('msg', reply);
    this.send('busy', reply.id);

    this.answer(reply, { provider, turns, image: shot && shot.jpeg, abort });
    return { id: reply.id };
  }

  async answer(reply, { provider, turns, image, abort }) {
    let pending = '';
    let flush = null;
    const push = () => {
      flush = null;
      if (!pending) return;
      this.send('delta', { id: reply.id, text: pending });
      pending = '';
    };
    try {
      const plan = provider.kind === 'chatgpt';
      const out = await this.askImpl({
        provider: plan ? { ...provider, baseUrl: this.chatgpt.endpoints.api } : provider,
        key: plan ? '' : this.store.openKey(provider),
        auth: plan ? this.chatgpt : null,
        system: SYSTEM_PROMPT,
        turns,
        image: image || null,
        signal: abort.signal,
        onText: (piece) => {
          reply.text += piece;
          pending += piece;
          if (!flush) flush = setTimeout(push, 40);
        },
      });
      if (out && out.note) reply.note = out.note;
      if (out && out.stopped) reply.note = 'Stopped.';
      if (out && out.servedBy && out.servedBy !== provider.model) reply.model = out.servedBy;
      if (!reply.text && !reply.note) reply.note = 'The model sent back an empty answer.';
    } catch (err) {
      reply.error = err instanceof providers.ProviderError || err.plain ? err.message : `Something went wrong while asking: ${err.message}`;
      if (err.link) reply.link = err.link;
    } finally {
      clearTimeout(flush);
      push();
      reply.pending = false;
      this.busy = null;
      this.send('done', { id: reply.id, note: reply.note || null, error: reply.error || null, link: reply.link || null, model: reply.model });
    }
  }

  // ---------- remote

  async listenGuest(host) {
    const tryPort = (port) => new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res, 'guest'));
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
    try {
      this.guestServer = await tryPort(this.guestPort);
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      this.guestServer = await tryPort(0);
    }
    this.guestPort = this.guestServer.address().port;
    this.guestHost = host;
  }

  async closeGuest() {
    const server = this.guestServer;
    if (!server) return;
    this.guestServer = null;
    this.guestHost = null;
    for (const c of [...this.clients]) if (c.role === 'guest') { c.res.end(); this.clients.delete(c); }
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }

  async setRemote({ lan, tunnel, download, renew }) {
    const want = { lan: lan ?? this.remote.lan, tunnel: tunnel ?? this.remote.tunnel };
    // The tunnel client is fetched only after the owner has agreed to it.
    const missing = want.tunnel && !this.tunnel.proc && !download && !this.tunnel.find();
    if (missing) want.tunnel = false;
    if (!want.lan && !want.tunnel) {
      this.remote = want;
      this.tunnel.stop();
      if (missing) this.tunnel.set('missing');
      await this.closeGuest();
      this.guestToken = null; // every link handed out so far is now dead
      return this.changed();
    }
    if (!this.guestToken || renew) {
      this.guestToken = newToken();
      for (const c of [...this.clients]) if (c.role === 'guest') { c.res.end(); this.clients.delete(c); }
    }
    const host = want.lan ? '0.0.0.0' : '127.0.0.1';
    if (!this.guestServer || this.guestHost !== host) {
      await this.closeGuest();
      await this.listenGuest(host);
    }
    this.remote = want;
    if (want.tunnel && !this.tunnel.proc) {
      await this.tunnel.start(this.guestPort, { allowDownload: !!download });
    } else if (!want.tunnel && this.tunnel.status !== 'off') {
      this.tunnel.stop();
    }
    if (missing) this.tunnel.set('missing');
    this.changed();
  }

  // ---------- http

  async handle(req, res, role) {
    try {
      const url = new URL(req.url, 'http://sauron');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');

      if (role === 'owner') {
        // The owner door answers only to its own address, which also shuts out
        // a web page that tricks the browser into calling 127.0.0.1.
        const host = String(req.headers.host || '');
        if (host !== `127.0.0.1:${this.ownerPort}` && host !== `localhost:${this.ownerPort}`) throw new HttpError(403, 'Wrong address.');
      }

      const token = role === 'owner' ? this.ownerToken : this.guestToken;
      const cookieName = role === 'owner' ? 'sauron_o' : 'sauron_g';
      const k = url.searchParams.get('k');
      const allowed = !!token && (same(k, token) || same(cookiesOf(req)[cookieName], token));
      if (!allowed) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sauron</title><body style="font:16px system-ui;background:#17141a;color:#efe6d2;padding:2rem"><p>This link no longer works. Ask the person sharing their screen for a new one.</p>');
      }
      if (k) res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Lax; Path=/`);

      const route = `${req.method} ${url.pathname}`;
      if (req.method === 'GET' && (url.pathname === '/' || STATIC.test(url.pathname))) return this.serveFile(req, res, url.pathname === '/' ? '/index.html' : url.pathname);

      const out = await this.route(route, req, res, role, url);
      if (out === undefined) return; // the route wrote its own response
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('Sauron hub:', err);
      if (res.headersSent) return res.end();
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong inside Sauron.' : err.message }));
    }
  }

  serveFile(req, res, name) {
    const file = path.join(this.uiDir, name);
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    let body;
    try { body = fs.readFileSync(file); } catch { throw new HttpError(404, 'Not found.'); }
    if (name === '/index.html') {
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    }
    const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
    // Browsers fetch video in pieces, and some will not play it otherwise.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      if (start > end || start >= body.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
        return res.end();
      }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Content-Length': end - start + 1 });
      return res.end(body.subarray(start, end + 1));
    }
    res.writeHead(200, { ...head, 'Content-Length': body.length });
    res.end(body);
  }

  async route(route, req, res, role, url) {
    const owner = role === 'owner';
    const d = this.store.data;
    const mustOwn = () => { if (!owner) throw new HttpError(403, 'Only the person at the watched device can do that.'); };

    switch (route) {
      case 'GET /api/state':
        return this.snapshot(role);

      case 'GET /api/events': {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(': the eye opens\n\n');
        const client = { res, role };
        this.clients.add(client);
        const beat = setInterval(() => res.write(': still here\n\n'), 20000);
        req.on('close', () => {
          clearInterval(beat);
          if (this.clients.delete(client) && role === 'guest') this.changed();
        });
        if (role === 'guest') this.changed();
        if (!this.paused) this.refresh().catch(() => {});
        return undefined;
      }

      case 'GET /api/frame.jpg': {
        if (!this.frame) throw new HttpError(404, 'Nothing is being watched.');
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(this.frame.jpeg);
        return undefined;
      }

      case 'GET /api/shot.jpg': {
        const jpeg = this.shots.get(url.searchParams.get('id'));
        if (!jpeg) throw new HttpError(404, 'That picture is no longer kept.');
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(jpeg);
        return undefined;
      }

      case 'POST /api/ask': {
        if (!owner && !d.guestsCanAsk) throw new HttpError(403, 'Guests can watch but not ask right now.');
        const body = await readJson(req);
        return this.ask(body.text, role);
      }

      case 'POST /api/stop': {
        if (!owner && !d.guestsCanAsk) throw new HttpError(403, 'Guests can watch but not ask right now.');
        if (this.busy) this.busy.abort.abort();
        return { ok: true };
      }

      case 'POST /api/thread/clear': {
        mustOwn();
        this.clearThread();
        return { ok: true };
      }

      case 'POST /api/region/pick': {
        mustOwn();
        if (!this.native.pickRegion) throw new HttpError(501, 'Choosing an area needs the desktop app.');
        this.freshNext = await freshOf(req);
        // Ends once the person has drawn or cancelled; the UI hears through events.
        // A cancelled pick must not leave its "new conversation?" answer behind.
        Promise.resolve(this.native.pickRegion()).finally(() => { this.freshNext = null; });
        return { ok: true };
      }

      case 'POST /api/region/whole': {
        mustOwn();
        if (!this.native.wholeScreen) throw new HttpError(501, 'Choosing an area needs the desktop app.');
        this.freshNext = await freshOf(req);
        try { await this.native.wholeScreen(); } finally { this.freshNext = null; }
        return { ok: true };
      }

      case 'POST /api/region/clear': {
        mustOwn();
        await this.native.clearRegion?.();
        return { ok: true };
      }

      case 'POST /api/pause': {
        mustOwn();
        const body = await readJson(req);
        this.setPaused(!!body.paused);
        return { ok: true };
      }

      case 'POST /api/providers': {
        mustOwn();
        const b = await readJson(req);
        const service = providers.SERVICES.find((s) => s.id === b.service) || providers.SERVICES.find((s) => s.id === 'custom');
        const model = String(b.model || '').trim();
        const baseUrl = String(b.baseUrl ?? service.baseUrl ?? '').trim();
        if (!model) throw new HttpError(400, 'Say which model to use.');
        if (service.kind === 'chatgpt' && !this.chatgpt.info().planUse) throw new HttpError(409, 'Sign in with ChatGPT first.');
        if (service.kind === 'openai' && !/^https?:\/\//i.test(baseUrl)) throw new HttpError(400, 'The address should start with http:// or https://');
        const existing = b.id ? d.providers.find((p) => p.id === b.id) : null;
        const entry = existing || { id: newId() };
        Object.assign(entry, { service: service.id, kind: service.kind, name: String(b.name || '').trim() || service.label, baseUrl, model });
        if (typeof b.key === 'string' && b.key.trim()) entry.key = this.store.sealKey(b.key.trim());
        if (b.forgetKey) entry.key = null;
        if (!existing) d.providers.push(entry);
        if (!existing || b.activate || !this.activeProvider()) d.activeProviderId = entry.id;
        this.store.save();
        this.changed();
        return { id: entry.id };
      }

      case 'POST /api/providers/delete': {
        mustOwn();
        const b = await readJson(req);
        d.providers = d.providers.filter((p) => p.id !== b.id);
        if (d.activeProviderId === b.id) d.activeProviderId = d.providers[0] ? d.providers[0].id : null;
        this.store.save();
        this.changed();
        return { ok: true };
      }

      case 'POST /api/providers/active': {
        mustOwn();
        const b = await readJson(req);
        if (!d.providers.some((p) => p.id === b.id)) throw new HttpError(404, 'That model is not in the list.');
        this.store.set({ activeProviderId: b.id });
        this.changed();
        return { ok: true };
      }

      case 'POST /api/providers/models': {
        mustOwn();
        const b = await readJson(req);
        const saved = b.id ? d.providers.find((p) => p.id === b.id) : null;
        const service = providers.SERVICES.find((s) => s.id === b.service) || providers.SERVICES.find((s) => s.id === 'custom');
        const probe = { kind: service.kind, baseUrl: String(b.baseUrl ?? service.baseUrl ?? '').trim(), model: '' };
        const key = (typeof b.key === 'string' && b.key.trim()) || (saved ? this.store.openKey(saved) : '');
        if (service.kind === 'chatgpt') probe.baseUrl = this.chatgpt.endpoints.api;
        try {
          return { models: await this.listImpl(probe, key, this.chatgpt) };
        } catch (err) {
          throw new HttpError(502, err.message);
        }
      }

      case 'POST /api/chatgpt/signin': {
        mustOwn();
        const b = await readJson(req);
        try {
          await this.chatgpt.signIn({ another: !!b.another, consent: !!b.consent });
        } catch (err) {
          throw new HttpError(err.plain ? 409 : 500, err.message);
        }
        return { ok: true };
      }

      case 'POST /api/chatgpt/cancel': {
        mustOwn();
        this.chatgpt.cancel();
        return { ok: true };
      }

      case 'POST /api/chatgpt/signout': {
        mustOwn();
        return this.chatgpt.signOut();
      }

      case 'POST /api/chatgpt/welcomed': {
        mustOwn();
        this.chatgpt.welcomed();
        return { ok: true };
      }

      case 'POST /api/remote': {
        mustOwn();
        await this.setRemote(await readJson(req));
        return this.remoteInfo();
      }

      case 'POST /api/settings': {
        mustOwn();
        const b = await readJson(req);
        if (b.capture) {
          const intervalMs = Math.min(10000, Math.max(250, Number(b.capture.intervalMs) || d.capture.intervalMs));
          const maxEdge = Math.min(3840, Math.max(640, Number(b.capture.maxEdge) || d.capture.maxEdge));
          d.capture = { intervalMs, maxEdge };
          this.loop();
        }
        if (typeof b.guestsCanAsk === 'boolean') d.guestsCanAsk = b.guestsCanAsk;
        if (typeof b.freshOnStart === 'boolean') d.freshOnStart = b.freshOnStart;
        if (typeof b.keepOnTop === 'boolean') { d.keepOnTop = b.keepOnTop; this.native.setKeepOnTop?.(b.keepOnTop); }
        this.store.save();
        this.changed();
        return { ok: true };
      }

      default:
        throw new HttpError(404, 'Not found.');
    }
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) this.dropFrame();
    else this.refresh().catch(() => {});
    this.changed();
  }
}

module.exports = { Hub, HttpError, SYSTEM_PROMPT };
