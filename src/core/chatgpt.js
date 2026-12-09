'use strict';
// Sign in with ChatGPT, so questions can run on the person's ChatGPT plan
// instead of an API key. This follows OpenAI's flow for open-source, locally
// hosted apps (developers.openai.com/siwc/token-sharing-open-source):
//
//   1. The first sign-in registers this installation: the browser is opened
//      with client_id=dynamic_agent_client and comes back to a listener on
//      127.0.0.1 with a code and an issued client id. There is no client
//      secret; PKCE, state and a nonce protect the exchange.
//   2. The code is exchanged for tokens. The ID token is verified against
//      OpenAI's published keys before anything is kept.
//   3. The access token lasts an hour and is renewed with a refresh token
//      that is replaced on every use.
//
// Tokens are kept sealed by the OS keychain, never logged, never put in a URL.

const crypto = require('crypto');
const http = require('http');

const OPENAI = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  api: 'https://api.openai.com/v1',
};
// What the tokens are for. This stays the real address even in tests.
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const REGISTER = 'dynamic_agent_client';
const APP_NAME = 'Sauron';
const CALLBACK_PATH = '/auth/callback';
const CALLBACK_PORT = 1455;
const USAGE_URL = 'https://chatgpt.com/settings/usage';
// Refresh answers that mean the sign-in is over and only a new one will do.
const ENDED = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

// An error whose message is already written for the person reading it.
class ChatGPTError extends Error {
  constructor(message, extra = {}) { super(message); this.plain = true; Object.assign(this, extra); }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = (bytes = 32) => b64url(crypto.randomBytes(bytes));

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function page(title, text) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sauron</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#17141a;color:#efe6d2;font:17px/1.5 system-ui,sans-serif">
<main style="max-width:28rem;padding:2rem;text-align:center"><h1 style="font-size:1.5rem;margin:0 0 .5rem">${esc(title)}</h1><p style="margin:0;color:#a99e8f">${esc(text)}</p></main>`;
}

class ChatGPT {
  constructor({ store, openBrowser, onChange, onDone, endpoints }) {
    this.store = store;
    this.openBrowser = openBrowser || null;
    this.onChange = onChange || (() => {});
    this.onDone = onDone || (() => {});
    this.endpoints = { ...OPENAI, ...(endpoints || {}) };
    this.pending = null; // the sign-in under way, if any
    this.error = null;
    this.notice = null;
    this.refreshing = null;
  }

  // ---------- what is kept

  get data() {
    const d = this.store.data;
    if (!d.chatgpt) d.chatgpt = { hostId: null, welcomed: false, active: null, accounts: [] };
    return d.chatgpt;
  }

  // One per installation, opaque, made before the first sign-in and kept.
  hostId() {
    if (!this.data.hostId) {
      this.data.hostId = `urn:uuid:${crypto.randomUUID()}`;
      this.store.save();
    }
    return this.data.hostId;
  }

  account(id = this.data.active) {
    return this.data.accounts.find((a) => a.clientId === id) || null;
  }

  tokens(account = this.account()) {
    if (!account || !account.sealed) return null;
    try { return JSON.parse(this.store.openKey({ key: account.sealed })) || null; } catch { return null; }
  }

  keep(account, tokens) {
    account.sealed = tokens ? this.store.sealKey(JSON.stringify(tokens)) : null;
    this.store.save();
  }

  info() {
    const account = this.account();
    const tokens = this.tokens(account);
    const signedIn = !!(tokens && tokens.refresh_token);
    const planUse = signedIn && (tokens.scopes || []).includes(PLAN_SCOPE);
    return {
      status: this.pending ? 'waiting' : signedIn ? 'in' : 'out',
      email: account ? account.email : null,
      planUse,
      welcome: planUse && !this.data.welcomed,
      known: !!account, // a sign-in here before, so the next one is a return
      error: this.error,
      notice: this.notice,
      usageUrl: USAGE_URL,
    };
  }

  welcomed() {
    this.data.welcomed = true;
    this.store.save();
    this.onChange();
  }

  // ---------- signing in

  async signIn({ another = false, consent = false } = {}) {
    if (!this.openBrowser) throw new ChatGPTError('Signing in needs the desktop app.');
    this.cancel();
    this.error = null;
    this.notice = null;
    const account = another ? null : this.account();
    const kept = this.tokens(account);

    const attempt = { state: random(), nonce: random(), verifier: random(48), account, clientId: account ? account.clientId : null };
    attempt.server = await this.listen(attempt);
    attempt.redirectUri = `http://127.0.0.1:${attempt.server.address().port}${CALLBACK_PATH}`;
    attempt.timer = setTimeout(() => this.finish(attempt, 'The sign-in was not finished in the browser, so Sauron stopped waiting.'), 5 * 60 * 1000);
    attempt.timer.unref?.();
    this.pending = attempt;

    const q = new URLSearchParams();
    q.set('client_id', account ? account.clientId : REGISTER);
    if (!account) q.set('agent_name_hint', APP_NAME);
    q.set('ext_agent_host_id', this.hostId());
    if (account && kept && kept.id_token) q.set('id_token_hint', kept.id_token);
    if (account && account.email) q.set('login_hint', account.email);
    q.set('response_type', 'code');
    q.set('redirect_uri', attempt.redirectUri);
    q.set('scope', SCOPE);
    q.set('resource', RESOURCE);
    q.set('state', attempt.state);
    q.set('nonce', attempt.nonce);
    q.set('code_challenge_method', 'S256');
    q.set('code_challenge', b64url(crypto.createHash('sha256').update(attempt.verifier).digest()));
    if (consent) q.set('prompt', 'consent');

    this.onChange();
    try {
      // The address may carry an ID token as a hint: it is opened, never logged.
      await this.openBrowser(`${this.endpoints.authorize}?${q}`);
    } catch {
      this.finish(attempt, 'Sauron could not open your browser for the sign-in.');
    }
  }

  // The listener the browser comes back to. 127.0.0.1 only, one fixed path.
  listen(attempt) {
    const open = (port) => new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.callback(attempt, req, res).catch((err) => {
          if (!res.headersSent) this.answer(res, 500, 'Something went wrong', 'Go back to Sauron and try signing in again.');
          this.finish(attempt, err.plain ? err.message : `The sign-in failed: ${err.message}`);
        });
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
    return open(CALLBACK_PORT).catch((err) => {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      return open(0); // only the port may differ
    });
  }

  answer(res, status, title, text) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Referrer-Policy': 'no-referrer',
    });
    res.end(page(title, text));
  }

  async callback(attempt, req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) return this.answer(res, 404, 'Nothing here', 'This address only finishes a Sauron sign-in.');
    const q = url.searchParams;
    // State first. Anything else arriving here did not come from this attempt.
    if (this.pending !== attempt || !same(q.get('state') || '', attempt.state)) {
      return this.answer(res, 400, 'This sign-in is not the one Sauron started', 'Go back to Sauron and start the sign-in again from there.');
    }
    if (attempt.used) return this.answer(res, 400, 'Already used', 'This sign-in was already finished. Go back to Sauron.');
    attempt.used = true;

    const fail = (message, title = 'Sign-in not finished') => {
      this.answer(res, 400, title, `${message} You can close this tab and go back to Sauron.`);
      this.finish(attempt, message);
    };
    const error = q.get('error');
    if (error === 'access_denied') return fail('The sign-in was declined, so nothing was changed.');
    if (error) return fail(`OpenAI did not complete the sign-in (${error}).`);
    const code = q.get('code');
    if (!code) return fail('OpenAI sent back no sign-in code.');

    const issued = q.get('client_id');
    if (attempt.clientId) {
      // A return to a known account keeps its registration; a different id is refused.
      if (issued && issued !== attempt.clientId) return fail('OpenAI answered for a different registration than the one selected.');
    } else {
      if (!issued || issued === REGISTER) return fail('OpenAI did not finish registering Sauron for this account.');
      attempt.clientId = issued;
    }

    const got = await this.post(this.endpoints.token, {
      grant_type: 'authorization_code',
      client_id: attempt.clientId,
      code,
      code_verifier: attempt.verifier,
      redirect_uri: attempt.redirectUri,
      resource: RESOURCE,
    });
    if (!got.ok) return fail(`OpenAI refused the sign-in code (${got.code || got.status}).`);
    const t = got.json;
    if (!t.access_token || !t.refresh_token || !t.id_token) return fail('OpenAI sent back an incomplete sign-in.');

    const who = await this.verify(t.id_token, attempt.clientId, attempt.nonce);
    if (attempt.account && attempt.account.subject !== who.sub) {
      return fail('That is a different ChatGPT account from the one Sauron was signed in with. Choose "Use a different ChatGPT account" to add it.');
    }

    const scopes = String(t.scope || q.get('scope') || '').split(/[\s+]+/).filter(Boolean);
    const d = this.data;
    let account = d.accounts.find((a) => a.clientId === attempt.clientId);
    if (!account) { account = { clientId: attempt.clientId }; d.accounts.push(account); }
    Object.assign(account, { subject: who.sub, email: typeof who.email === 'string' ? who.email : null, issuer: this.endpoints.issuer });
    d.active = account.clientId;
    this.keep(account, this.tokenSet(t, scopes, t.id_token));

    const planUse = scopes.includes(PLAN_SCOPE);
    this.answer(res, 200, planUse ? 'Signed in' : 'Signed in, without plan use',
      planUse ? 'Sauron can now use your ChatGPT plan. You can close this tab and go back to Sauron.'
        : 'Use of your ChatGPT plan was not allowed, so Sauron cannot answer with it yet. You can close this tab and go back to Sauron.');
    this.finish(attempt, planUse ? null : 'You are signed in, but use of your ChatGPT plan was not allowed, so Sauron cannot answer with it. Allow it below, or add a model with an API key instead.');
    this.onDone();
  }

  tokenSet(t, scopes, idToken) {
    const now = Date.now();
    return {
      id_token: idToken,
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      token_type: t.token_type || 'Bearer',
      expires_in: Number(t.expires_in) || 3600,
      expires_at: now + (Number(t.expires_in) || 3600) * 1000,
      scopes,
      saved_at: new Date(now).toISOString(),
    };
  }

  // Ends an attempt: closes its listener and says what happened, if anything.
  finish(attempt, error) {
    if (!attempt || attempt.done) return;
    attempt.done = true;
    clearTimeout(attempt.timer);
    // Let the page being sent to the browser go out before the door closes.
    setTimeout(() => { attempt.server.close(); attempt.server.closeAllConnections?.(); }, 300).unref?.();
    if (this.pending === attempt) {
      this.pending = null;
      this.error = error || null;
      this.onChange();
    }
  }

  cancel() {
    if (this.pending) this.finish(this.pending, null);
  }

  // ---------- the ID token

  // Signature against OpenAI's published keys, then issuer, audience, expiry
  // and the nonce of this attempt. Keys come only from the configured address,
  // never from anything the token itself names.
  async verify(idToken, clientId, nonce) {
    const bad = (why) => new ChatGPTError(`OpenAI's proof of who signed in did not check out (${why}), so nothing was kept.`);
    const parts = String(idToken).split('.');
    if (parts.length !== 3) throw bad('not a signed token');
    let head;
    let claims;
    try {
      head = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch { throw bad('unreadable'); }
    if (head.alg !== 'RS256') throw bad('unexpected signing method');

    let keys;
    try {
      const res = await fetch(this.endpoints.jwks, { signal: AbortSignal.timeout(10000) });
      keys = (await res.json()).keys;
    } catch { throw new ChatGPTError('Could not reach OpenAI to check who signed in. Try again.'); }
    const jwk = (Array.isArray(keys) ? keys : []).find((k) => k.kty === 'RSA' && (!head.kid || k.kid === head.kid) && (!k.use || k.use === 'sig'));
    if (!jwk) throw bad('no matching key');
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const signed = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!signed) throw bad('bad signature');

    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== this.endpoints.issuer) throw bad('wrong issuer');
    if (!aud.includes(clientId)) throw bad('meant for another app');
    if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw bad('expired');
    if (!same(String(claims.nonce || ''), nonce)) throw bad('not from this attempt');
    if (!claims.sub) throw bad('no account');
    return claims;
  }

  // ---------- using and renewing

  async post(url, fields) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(fields).toString(),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      return { ok: false, network: true };
    }
    const json = await res.json().catch(() => ({}));
    const code = typeof json.error === 'string' ? json.error : json.error && json.error.code;
    return { ok: res.ok, status: res.status, json, code };
  }

  // A token good for the next request, renewed first when it is about to lapse.
  async accessToken(force = false) {
    const account = this.account();
    const tokens = this.tokens(account);
    if (!tokens || !tokens.refresh_token) throw new ChatGPTError('This model uses your ChatGPT plan, and you are signed out. Sign in with ChatGPT under Settings.');
    if (!(tokens.scopes || []).includes(PLAN_SCOPE)) throw new ChatGPTError('You are signed in with ChatGPT, but use of your plan was not allowed. Allow it under Settings, or pick a model with an API key.');
    if (!force && Date.now() < tokens.expires_at - 120000) return tokens.access_token;
    // One renewal at a time: the refresh token is replaced on every use.
    if (!this.refreshing) this.refreshing = this.refresh(account).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async refresh(account) {
    const tokens = this.tokens(account);
    const got = await this.post(this.endpoints.token, {
      grant_type: 'refresh_token',
      client_id: account.clientId,
      refresh_token: tokens.refresh_token,
      resource: RESOURCE,
    });
    if (got.ok && got.json.access_token) {
      const t = got.json;
      const scopes = t.scope ? String(t.scope).split(/\s+/).filter(Boolean) : tokens.scopes;
      // Access token, expiry, scopes and the new refresh token change together.
      this.keep(account, this.tokenSet({ ...t, refresh_token: t.refresh_token || tokens.refresh_token }, scopes, t.id_token || tokens.id_token));
      return t.access_token;
    }
    if (got.code && ENDED.has(got.code)) {
      // Over for good. The ID token stays as a hint for the next sign-in.
      this.keep(account, { id_token: tokens.id_token, scopes: [] });
      this.error = 'Your ChatGPT sign-in has ended. Sign in again to keep using your plan.';
      this.onChange();
      throw new ChatGPTError('Your ChatGPT sign-in has ended. Sign in again under Settings.');
    }
    if (got.code === 'invalid_client') throw new ChatGPTError('OpenAI no longer recognises this registration of Sauron (invalid_client). Sign out and use a different ChatGPT account entry under Settings.');
    // A bad connection or a busy server is no reason to throw the sign-in away.
    throw new ChatGPTError(got.network ? 'Could not reach OpenAI to renew the ChatGPT sign-in. Check the connection and ask again.'
      : `OpenAI could not renew the ChatGPT sign-in just now (${got.code || got.status}). Ask again in a moment.`);
  }

  // ---------- signing out

  // Ends the renewable session at OpenAI, then forgets the tokens here. The
  // registration (which account, which client id) and the host id are kept,
  // so signing in again is a return, not a new registration.
  async signOut() {
    this.cancel();
    this.error = null;
    this.notice = null;
    const account = this.account();
    const tokens = this.tokens(account);
    if (!account) return { revoked: true };
    let revoked = !(tokens && tokens.refresh_token);
    for (let attempt = 0; !revoked && attempt < 3; attempt += 1) {
      if (attempt) await new Promise((r) => setTimeout(r, 600 * attempt));
      const got = await this.post(this.endpoints.revoke, { token: tokens.refresh_token, token_type_hint: 'refresh_token', client_id: account.clientId });
      if (got.ok) revoked = true;
      else if (!got.network && got.status < 500) break; // refused outright; trying again will not help
    }
    this.keep(account, null);
    if (!revoked) this.notice = 'Signed out on this PC, but OpenAI did not confirm ending the session. You can disconnect Sauron yourself in ChatGPT settings.';
    this.onChange();
    return { revoked };
  }

  dispose() {
    this.cancel();
  }
}

module.exports = { ChatGPT, ChatGPTError, OPENAI, PLAN_SCOPE, USAGE_URL };
