'use strict';
// The "anywhere" link. Runs Cloudflare's tunnel client against the guest port
// and reports the public https address it is given. No Cloudflare account is
// involved; the address lives only while the process does.

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const EXE = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
const DOWNLOADS = {
  'win32-x64': 'cloudflared-windows-amd64.exe',
  'win32-ia32': 'cloudflared-windows-386.exe',
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
};

class Tunnel {
  constructor(binDir, onChange) {
    this.binDir = binDir;
    this.onChange = onChange || (() => {});
    this.proc = null;
    this.status = 'off'; // off | missing | downloading | starting | on | failed
    this.url = null;
    this.error = null;
    // However Sauron ends, the link must not outlive it.
    process.once('exit', () => { if (this.proc) this.proc.kill(); });
  }

  find() {
    const local = path.join(this.binDir, EXE);
    if (fs.existsSync(local)) return local;
    try {
      const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const first = out.split(/\r?\n/).find(Boolean);
      if (first) return first.trim();
    } catch { /* not on PATH */ }
    return null;
  }

  set(status, extra = {}) {
    this.status = status;
    this.url = extra.url || null;
    this.error = extra.error || null;
    this.onChange();
  }

  async download() {
    const name = DOWNLOADS[`${process.platform}-${process.arch}`];
    if (!name) throw new Error('There is no ready-made tunnel client for this kind of computer.');
    this.set('downloading');
    const res = await fetch(`https://github.com/cloudflare/cloudflared/releases/latest/download/${name}`, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`The download answered ${res.status}.`);
    fs.mkdirSync(this.binDir, { recursive: true });
    const dest = path.join(this.binDir, EXE);
    const tmp = `${dest}.part`;
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp, { mode: 0o755 }));
    fs.renameSync(tmp, dest);
    return dest;
  }

  // allowDownload is only true when the owner has just agreed to fetch the client.
  async start(port, { allowDownload = false } = {}) {
    if (this.proc) return;
    let bin = this.find();
    if (!bin) {
      if (!allowDownload) return this.set('missing');
      try {
        bin = await this.download();
      } catch (err) {
        return this.set('failed', { error: `Could not download the tunnel client: ${err.message}` });
      }
    }
    this.set('starting');
    // A config file already on this computer (from other tunnels its owner runs)
    // would be picked up and answer every request with 404, so Sauron brings
    // its own empty one.
    fs.mkdirSync(this.binDir, { recursive: true });
    const config = path.join(this.binDir, 'sauron-tunnel.yml');
    fs.writeFileSync(config, '');
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--config', config, '--url', `http://127.0.0.1:${port}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let seen = '';
    const watch = (chunk) => {
      if (this.status !== 'starting') return;
      seen = (seen + chunk.toString()).slice(-8000);
      const m = seen.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) this.set('on', { url: m[0] });
    };
    proc.stdout.on('data', watch);
    proc.stderr.on('data', watch);
    proc.on('error', (err) => {
      if (this.proc === proc) { this.proc = null; this.set('failed', { error: `The tunnel client would not start: ${err.message}` }); }
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.set('failed', { error: `The tunnel closed on its own (code ${code}).` });
    });
    setTimeout(() => {
      if (this.proc === proc && this.status === 'starting') {
        this.stop();
        this.set('failed', { error: 'The tunnel did not come up within 40 seconds.' });
      }
    }, 40000).unref();
  }

  stop() {
    const proc = this.proc;
    this.proc = null;
    if (proc) proc.kill();
    this.set('off');
  }
}

module.exports = { Tunnel };
