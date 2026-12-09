'use strict';
// Settings on disk. Screen frames and conversations never come through here:
// they live in memory only and are gone when the app closes.

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  providers: [],
  activeProviderId: null,
  capture: { intervalMs: 1000, maxEdge: 2576 },
  region: null,
  guestsCanAsk: true,
  keepOnTop: false,
  freshOnStart: false, // start a new conversation each time watching starts
};

// A codec turns an API key into what is written to disk and back.
// Electron supplies one backed by the OS keychain (DPAPI on Windows).
const plainCodec = {
  seal: (text) => ({ how: 'plain', data: Buffer.from(text, 'utf8').toString('base64') }),
  open: (sealed) => Buffer.from(sealed.data, 'base64').toString('utf8'),
};

class Store {
  constructor(file, codec = plainCodec) {
    this.file = file;
    this.codec = codec;
    this.data = structuredClone(DEFAULTS);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.data = { ...structuredClone(DEFAULTS), ...raw, capture: { ...DEFAULTS.capture, ...(raw.capture || {}) } };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`Sauron: settings file unreadable, starting fresh (${err.message})`);
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  set(patch) {
    Object.assign(this.data, patch);
    this.save();
  }

  sealKey(text) {
    return text ? this.codec.seal(text) : null;
  }

  openKey(provider) {
    if (!provider || !provider.key) return '';
    try {
      return provider.key.how === 'plain' ? plainCodec.open(provider.key) : this.codec.open(provider.key);
    } catch {
      return '';
    }
  }
}

module.exports = { Store, plainCodec, DEFAULTS };
