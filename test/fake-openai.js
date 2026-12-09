'use strict';
const http = require('http');
const crypto = require('crypto');

// A pretend OpenAI: the sign-in pages' token, key and revocation endpoints, and
// the Responses API as it behaves for a ChatGPT plan. `approve` plays the
// person in the browser: it takes the address Sauron opened and returns the
// address the browser would be sent back to.
function fakeOpenAI() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const o = { codes: new Map(), access: new Set(), refresh: new Set(), revoked: [], responses: [], tokenCalls: [], n: 0, clients: 0, base: '' };
  const idToken = (claims) => {
    const body = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  const issue = (grant) => {
    o.n += 1;
    const access = `at-${o.n}`;
    const refresh = `rt-${o.n}`;
    o.access.add(access);
    o.refresh.add(refresh);
    return {
      access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: grant.scope,
      id_token: idToken({ iss: o.base, aud: grant.client_id, sub: grant.sub, email: grant.email, nonce: grant.nonce, exp: Math.floor(Date.now() / 1000) + 600 }),
    };
  };
  o.approve = (opened, { sub = 'user-ana', email = 'ana@example.test', scope = 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke', deny = false } = {}) => {
    const q = new URL(opened).searchParams;
    const back = new URL(q.get('redirect_uri'));
    back.searchParams.set('state', q.get('state'));
    if (deny) { back.searchParams.set('error', 'access_denied'); return back.href; }
    const registering = q.get('client_id') === 'dynamic_agent_client';
    const client_id = registering ? `oaiapp_test_${o.clients += 1}` : q.get('client_id');
    const code = `code-${o.codes.size + 1}`;
    o.codes.set(code, { client_id, sub, email, scope, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect_uri: q.get('redirect_uri') });
    back.searchParams.set('code', code);
    back.searchParams.set('scope', scope);
    if (registering) back.searchParams.set('client_id', client_id);
    return back.href;
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_test' }); res.end(JSON.stringify(obj)); };
      const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (req.url === '/jwks') return json(200, { keys: [jwk] });
      if (req.url === '/token') {
        const f = Object.fromEntries(new URLSearchParams(body));
        o.tokenCalls.push(f);
        if (f.resource !== 'https://api.openai.com/v1' || f.client_id === 'dynamic_agent_client') return json(400, { error: 'invalid_request' });
        if (f.grant_type === 'authorization_code') {
          const grant = o.codes.get(f.code);
          o.codes.delete(f.code);
          const proof = crypto.createHash('sha256').update(f.code_verifier || '').digest('base64url');
          if (!grant || grant.client_id !== f.client_id || grant.redirect_uri !== f.redirect_uri || grant.challenge !== proof) return json(400, { error: 'invalid_grant' });
          o.grant = grant;
          return json(200, issue(grant));
        }
        if (f.grant_type === 'refresh_token') {
          if (!o.refresh.delete(f.refresh_token)) return json(400, { error: 'invalid_grant' });
          const t = issue(o.grant);
          delete t.id_token;
          return json(200, t);
        }
        return json(400, { error: 'unsupported_grant_type' });
      }
      if (req.url === '/revoke') {
        const f = Object.fromEntries(new URLSearchParams(body));
        o.revoked.push(f);
        o.refresh.delete(f.token);
        res.writeHead(200);
        return res.end();
      }
      if (!o.access.has(bearer)) return json(401, { error: { code: 'subscription_sharing_invalid_user', message: 'no' } });
      if (req.url === '/v1/models') return json(200, { models: [{ slug: 'gpt-plan-vision', display_name: 'Plan Vision', visibility: 'list' }, { slug: 'internal', display_name: 'Internal', visibility: 'hide' }] });
      if (req.url === '/v1/responses') {
        const sent = JSON.parse(body);
        o.responses.push({ auth: req.headers.authorization, json: sent });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req_test' });
        const event = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        event({ type: 'response.created', response: { id: 'resp_1' } });
        event({ type: 'response.output_text.delta', delta: 'Plan says ' });
        if (sent.model === 'limited') {
          event({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } });
          return res.end();
        }
        if (sent.model === 'unfinished') return res.end();
        event({ type: 'response.output_text.delta', delta: 'hi.' });
        event({ type: 'response.completed', response: { model: sent.model } });
        return res.end();
      }
      return json(404, { error: { message: 'no such route' } });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    o.base = `http://127.0.0.1:${server.address().port}`;
    o.server = server;
    o.endpoints = { issuer: o.base, authorize: `${o.base}/authorize`, token: `${o.base}/token`, jwks: `${o.base}/jwks`, revoke: `${o.base}/revoke`, api: `${o.base}/v1` };
    resolve(o);
  }));
}

module.exports = { fakeOpenAI };
