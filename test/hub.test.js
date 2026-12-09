'use strict';
// Exercises the hub over real HTTP with a pretend screen and a pretend model
// service that speaks the OpenAI dialect.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Hub } = require('../src/core/hub');
const { Store } = require('../src/core/store');
const { fakeOpenAI } = require('./fake-openai');

const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`frame-${n}`)]);

function fakeModelService() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'pretend-vision' }, { id: 'another' }] }));
      }
      const json = JSON.parse(body);
      seen.push({ auth: req.headers.authorization, json });
      // A text-only model, complaining the way such services do.
      if (json.model === 'blind' && Array.isArray(json.messages.at(-1).content)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Failed to deserialize the JSON body into the target type: messages[1]: unknown variant `image_url`, expected `text`' } }));
      }
      if (json.model === 'missing') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'no such model' } })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const say = (content, finish = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`);
      say('The button ');
      say('says **Save**.');
      if (json.model === 'slow') return; // never finishes; the test stops it
      say('', 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauron-test-'));
  const store = new Store(path.join(dir, 'settings.json'));
  const world = { region: { label: 'the screen', whole: false }, shots: 0, picked: 0, browsed: null };
  const openai = await fakeOpenAI();
  const hub = new Hub({
    store,
    openai: openai.endpoints,
    uiDir: path.join(__dirname, '..', 'src', 'ui'),
    binDir: path.join(dir, 'bin'),
    guestPort: 0,
    capture: async () => (world.region ? { jpeg: JPEG(++world.shots), w: 800, h: 600 } : null),
    native: {
      regionInfo: () => world.region,
      pickRegion: () => { world.picked += 1; },
      clearRegion: () => { world.region = null; },
      // As the desktop shell does: tell the hub when watching begins.
      wholeScreen: () => { const starting = !world.region; world.region = { label: 'the screen', whole: true }; if (starting) hub.watchingStarted(); },
      openExternal: async (url) => { world.browsed = url; },
    },
  });
  const { port } = await hub.start();
  const model = await fakeModelService();
  t.after(async () => { await hub.stop(); model.server.close(); openai.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const door = (base, token) => async (pathname, body, extra = {}) => {
    const res = await fetch(`${base}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie: token, 'content-type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), res };
  };
  const owner = door(`http://127.0.0.1:${port}`, `sauron_o=${hub.ownerToken}`);
  const until = async (fn, what) => {
    for (let i = 0; i < 200; i += 1) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
    assert.fail(`timed out waiting for ${what}`);
  };
  return { hub, store, world, model, openai, owner, door, port, until, dir };
}

test('the owner door needs its token and its own address', async (t) => {
  const { owner, port, hub } = await setup(t);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie: 'sauron_o=wrong' } })).status, 401);
  // fetch will not let a caller forge Host, so this one goes out by hand.
  const forged = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { host: 'evil.example', cookie: `sauron_o=${hub.ownerToken}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(forged, 403, 'a page that points its own name at 127.0.0.1 is turned away');

  const page = await fetch(`http://127.0.0.1:${port}/?k=${hub.ownerToken}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('set-cookie'), /sauron_o=.*HttpOnly/);
  assert.match(await page.text(), /<title>Sauron<\/title>/);

  const state = (await owner('/api/state')).body;
  assert.equal(state.role, 'owner');
  assert.equal(state.providers.length, 0);
  assert.ok(state.services.some((s) => s.id === 'anthropic'));
  assert.equal((await owner('/app.js')).status, 200);
  assert.equal((await owner('/../package.json')).status, 404);
});

test('a question goes to the model with a fresh look at the screen', async (t) => {
  const { hub, owner, model, until, store } = await setup(t);

  assert.equal((await owner('/api/ask', { text: 'hello?' })).status, 409, 'no model yet');
  assert.deepEqual((await owner('/api/providers/models', { service: 'custom', baseUrl: model.base })).body.models, ['another', 'pretend-vision']);

  const saved = await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'pretend-vision', key: 'sk-secret' });
  assert.equal(saved.status, 200);
  const onDisk = fs.readFileSync(store.file, 'utf8');
  assert.ok(!onDisk.includes('sk-secret'), 'the key is not written in the clear');
  const listed = (await owner('/api/state')).body.providers[0];
  assert.equal(listed.hasKey, true);
  assert.equal(listed.key, undefined, 'the key never comes back out');

  assert.equal((await owner('/api/ask', { text: 'What does the button say?' })).status, 200);
  await until(() => !hub.busy, 'the answer');

  const [q, a] = hub.thread;
  assert.deepEqual(q.saw, { w: 800, h: 600 });
  assert.equal(a.text, 'The button says **Save**.');
  assert.equal(a.pending, false);

  const sent = model.seen[0];
  assert.equal(sent.auth, 'Bearer sk-secret');
  assert.equal(sent.json.messages[0].role, 'system');
  const last = sent.json.messages.at(-1);
  assert.equal(last.content[0].text, 'What does the button say?');
  const shot = (await owner(`/api/shot.jpg?id=${q.id}`)).body;
  assert.equal(last.content[1].image_url.url, `data:image/jpeg;base64,${shot.toString('base64')}`, 'the model got the same picture the person can review');

  // A follow-up carries the earlier turns as text and only the newest picture.
  await owner('/api/ask', { text: 'And now?' });
  await until(() => !hub.busy, 'the second answer');
  const second = model.seen[1].json.messages;
  assert.deepEqual(second.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(typeof second[1].content, 'string');
  assert.notEqual(second[3].content[1].image_url.url, last.content[1].image_url.url, 'a new look each time');
});

test('pausing sends no picture, and errors from the service are told plainly', async (t) => {
  const { hub, owner, model, until } = await setup(t);
  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'pretend-vision' });

  await owner('/api/pause', { paused: true });
  assert.equal((await owner('/api/frame.jpg')).status, 404);
  await owner('/api/ask', { text: 'Can you see it?' });
  await until(() => !hub.busy, 'the answer');
  assert.equal(hub.thread[0].saw, null);
  assert.equal(typeof model.seen[0].json.messages.at(-1).content, 'string', 'text only while paused');

  await owner('/api/pause', { paused: false });
  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'missing', activate: true });
  await owner('/api/ask', { text: 'Again?' });
  await until(() => !hub.busy, 'the failure');
  assert.match(hub.thread.at(-1).error, /does not know the model "missing"/);

  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'blind', activate: true });
  await owner('/api/ask', { text: 'What is on the screen?' });
  await until(() => !hub.busy, 'the failure');
  assert.match(hub.thread.at(-1).error, /"blind" cannot read pictures/);

  const deepseek = (await owner('/api/state')).body.services.find((s) => s.id === 'deepseek');
  assert.deepEqual([deepseek.baseUrl, deepseek.model, deepseek.needsKey], ['https://api.deepseek.com', 'deepseek-flash', true]);

  await owner('/api/providers', { service: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'x', activate: true });
  await owner('/api/ask', { text: 'Anyone there?' });
  await until(() => !hub.busy, 'the failure');
  assert.match(hub.thread.at(-1).error, /Could not reach/);
});

test('an answer can be stopped, and only one runs at a time', async (t) => {
  const { hub, owner, model, until } = await setup(t);
  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'slow' });
  await owner('/api/ask', { text: 'Take your time' });
  await until(() => hub.thread[1] && hub.thread[1].text.includes('Save'), 'the first words');
  assert.equal((await owner('/api/ask', { text: 'Me too' })).status, 409);
  await owner('/api/stop', {});
  await until(() => !hub.busy, 'the stop');
  assert.equal(hub.thread[1].note, 'Stopped.');
  assert.equal(hub.thread[1].text, 'The button says **Save**.', 'what arrived is kept');
});

test('a guest link can watch and ask, and nothing more', async (t) => {
  const { hub, owner, door, model, until } = await setup(t);
  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'pretend-vision', key: 'sk-secret' });

  const info = (await owner('/api/remote', { lan: true })).body;
  assert.equal(info.lan.on, true);
  assert.match(info.lan.qr || '<svg', /<svg/);
  const guestPort = hub.guestServer.address().port;
  const base = `http://127.0.0.1:${guestPort}`;
  const guest = door(base, `sauron_g=${hub.guestToken}`);

  assert.equal((await fetch(`${base}/api/state`)).status, 401, 'no token, no entry');
  assert.equal((await door(base, `sauron_o=${hub.ownerToken}`)('/api/state')).status, 401, "the owner's token does not open the guest door");
  assert.equal((await door(`http://127.0.0.1:${hub.ownerPort}`, `sauron_g=${hub.guestToken}`)('/api/state')).status, 401, "the guest's token does not open the owner door");

  const state = (await guest('/api/state')).body;
  assert.equal(state.role, 'guest');
  assert.equal(state.providers, undefined);
  assert.equal(state.remote, undefined);
  assert.equal(state.settings, undefined);
  assert.ok(!JSON.stringify(state).includes('sk-secret'));

  for (const [p, body] of [['/api/region/pick', {}], ['/api/region/whole', {}], ['/api/region/clear', {}], ['/api/pause', { paused: true }], ['/api/providers', { service: 'custom', baseUrl: 'http://x/v1', model: 'm' }], ['/api/providers/delete', {}], ['/api/providers/active', {}], ['/api/providers/models', {}], ['/api/remote', { lan: false }], ['/api/settings', { guestsCanAsk: true }], ['/api/thread/clear', {}]]) {
    assert.equal((await guest(p, body)).status, 403, `${p} is closed to guests`);
  }

  // Watching: the event stream wakes the capture loop and the frame arrives.
  const stream = await fetch(`${base}/api/events`, { headers: { cookie: `sauron_g=${hub.guestToken}` } });
  await until(() => hub.frame, 'a frame');
  assert.equal((await guest('/api/frame.jpg')).status, 200);
  assert.equal(hub.guests(), 1);
  assert.equal((await owner('/api/state')).body.remote.guests, 1, 'the owner is told someone is watching');

  assert.equal((await guest('/api/ask', { text: 'What is on screen?' })).status, 200);
  await until(() => !hub.busy, 'the answer');
  assert.equal(hub.thread[0].from, 'guest');

  await owner('/api/settings', { guestsCanAsk: false });
  assert.equal((await guest('/api/ask', { text: 'One more?' })).status, 403);

  // A new link kills the old one; turning remote off kills the door itself.
  const old = hub.guestToken;
  await owner('/api/remote', { renew: true });
  assert.notEqual(hub.guestToken, old);
  assert.equal((await guest('/api/state')).status, 401);
  await stream.body.cancel().catch(() => {});

  await owner('/api/remote', { lan: false });
  assert.equal(hub.guestServer, null);
  assert.equal(hub.guestToken, null);
  await assert.rejects(fetch(`${base}/api/state`));
});

test('nothing is captured while nobody is looking', async (t) => {
  const { hub, owner, world, store, until } = await setup(t);
  await owner('/api/settings', { capture: { intervalMs: 250, maxEdge: 1568 } });
  assert.equal(store.data.capture.maxEdge, 1568);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(world.shots, 0, 'no viewer, no capture');

  const stream = await fetch(`http://127.0.0.1:${hub.ownerPort}/api/events`, { headers: { cookie: `sauron_o=${hub.ownerToken}` } });
  await until(() => world.shots >= 3, 'the loop to run');
  await stream.body.cancel().catch(() => {});
  await until(() => hub.clients.size === 0, 'the stream to close');
  const at = world.shots;
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(world.shots <= at + 1, 'the loop goes quiet again');

  await owner('/api/region/clear', {});
  assert.equal(world.region, null);
});

test('Sign in with ChatGPT answers on the plan, renews its token, and ends when signed out', async (t) => {
  const { hub, owner, world, openai, until, store } = await setup(t);
  const plan = async () => (await owner('/api/state')).body.chatgpt;

  assert.equal((await plan()).status, 'out');
  assert.equal((await owner('/api/providers', { service: 'chatgpt', model: 'gpt-plan-vision' })).status, 409, 'no model on a plan before signing in');

  // First sign-in registers this installation.
  assert.equal((await owner('/api/chatgpt/signin', {})).status, 200);
  assert.equal((await plan()).status, 'waiting');
  const first = new URL(world.browsed);
  const q = first.searchParams;
  assert.equal(first.origin + first.pathname, openai.endpoints.authorize);
  assert.equal(q.get('client_id'), 'dynamic_agent_client');
  assert.equal(q.get('agent_name_hint'), 'Sauron');
  assert.match(q.get('ext_agent_host_id'), /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(q.get('response_type'), 'code');
  assert.match(q.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.equal(q.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  assert.equal(q.get('resource'), 'https://api.openai.com/v1');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(q.get('state').length >= 32 && q.get('nonce').length >= 32 && q.get('code_challenge').length === 43);
  assert.equal(q.get('id_token_hint'), null);
  const hostId = q.get('ext_agent_host_id');

  // Something else knocking on the callback is turned away and changes nothing.
  const stray = await fetch(`${q.get('redirect_uri')}?code=stolen&state=guess&client_id=oaiapp_evil`);
  assert.equal(stray.status, 400);
  assert.equal((await fetch(q.get('redirect_uri').replace('/auth/callback', '/callback'))).status, 404, 'only the exact path answers');
  assert.equal((await plan()).status, 'waiting');

  const back = await fetch(openai.approve(world.browsed));
  assert.equal(back.status, 200);
  assert.match(await back.text(), /Signed in/);
  let now = await plan();
  assert.deepEqual([now.status, now.email, now.planUse, now.welcome, now.error], ['in', 'ana@example.test', true, true, null]);
  assert.equal(openai.tokenCalls[0].client_id, 'oaiapp_test_1', 'the issued client id is used for the exchange, never the registration one');
  const disk = JSON.parse(fs.readFileSync(store.file, 'utf8')).chatgpt;
  assert.equal(disk.accounts[0].clientId, 'oaiapp_test_1');
  assert.equal(disk.hostId, hostId);
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes('rt-1'), 'tokens are not written in the clear');
  // The listener is closing by now: either it refuses the replay or it is already gone.
  const replay = await fetch(openai.approve(world.browsed)).then((r) => r.status, () => 0);
  assert.ok(replay === 0 || replay >= 400, 'a finished sign-in cannot be replayed');

  await owner('/api/chatgpt/welcomed', {});
  assert.equal((await plan()).welcome, false, 'the first-time notice shows once');

  // The plan's models, then a question with the screen attached.
  assert.deepEqual((await owner('/api/providers/models', { service: 'chatgpt' })).body.models, ['gpt-plan-vision']);
  assert.equal((await owner('/api/providers', { service: 'chatgpt', model: 'gpt-plan-vision' })).status, 200);
  await owner('/api/ask', { text: 'What is on the screen?' });
  await until(() => !hub.busy, 'the answer');
  assert.equal(hub.thread.at(-1).text, 'Plan says hi.');
  assert.equal(hub.thread.at(-1).error, undefined);
  const sent = openai.responses[0];
  assert.equal(sent.auth, 'Bearer at-1');
  assert.deepEqual(Object.keys(sent.json).sort(), ['input', 'instructions', 'model', 'store', 'stream'], 'nothing the plan route rejects is sent');
  assert.deepEqual([sent.json.store, sent.json.stream], [false, true]);
  assert.ok(sent.json.instructions.length > 50);
  assert.deepEqual(sent.json.input.at(-1).content[0], { type: 'input_text', text: 'What is on the screen?' });
  assert.match(sent.json.input.at(-1).content[1].image_url, /^data:image\/jpeg;base64,/);
  assert.equal(sent.json.input.at(-1).content[1].type, 'input_image');

  // The access token stops working: it is renewed once and the question goes through.
  openai.access.clear();
  await owner('/api/ask', { text: 'And now?' });
  await until(() => !hub.busy, 'the second answer');
  assert.equal(hub.thread.at(-1).text, 'Plan says hi.');
  assert.equal(openai.responses.at(-1).auth, 'Bearer at-2');
  assert.deepEqual(openai.responses.at(-1).json.input.slice(0, 2), [{ role: 'user', content: 'What is on the screen?' }, { role: 'assistant', content: 'Plan says hi.' }], 'history goes along as text');
  const renewal = openai.tokenCalls.at(-1);
  assert.deepEqual([renewal.grant_type, renewal.client_id, renewal.refresh_token, renewal.scope], ['refresh_token', 'oaiapp_test_1', 'rt-1', undefined]);
  assert.ok(openai.refresh.has('rt-2') && !openai.refresh.has('rt-1'), 'the refresh token was replaced');

  // A usage limit arrives mid-answer and is told plainly, with where to manage it.
  await owner('/api/providers', { service: 'chatgpt', model: 'limited', activate: true });
  await owner('/api/ask', { text: 'More?' });
  await until(() => !hub.busy, 'the limit');
  assert.match(hub.thread.at(-1).error, /Usage limit reached.*subscription_sharing_usage_limit_exceeded/);
  assert.deepEqual(hub.thread.at(-1).link, { text: 'Manage usage', url: 'https://chatgpt.com/settings/usage' });
  await owner('/api/providers', { service: 'chatgpt', model: 'unfinished', activate: true });
  await owner('/api/ask', { text: 'More?' });
  await until(() => !hub.busy, 'the cut stream');
  assert.match(hub.thread.at(-1).error, /stopped before OpenAI said it was complete/);

  // Signing out ends the session at OpenAI and forgets the tokens here.
  const out = (await owner('/api/chatgpt/signout', {})).body;
  assert.equal(out.revoked, true);
  assert.deepEqual(openai.revoked.at(-1), { token: 'rt-2', token_type_hint: 'refresh_token', client_id: 'oaiapp_test_1' });
  now = await plan();
  assert.deepEqual([now.status, now.known, now.email], ['out', true, 'ana@example.test']);
  await owner('/api/ask', { text: 'Still there?' });
  await until(() => !hub.busy, 'the refusal');
  assert.match(hub.thread.at(-1).error, /you are signed out/);

  // Coming back is a return to the same registration, not a new one.
  await owner('/api/chatgpt/signin', {});
  const again = new URL(world.browsed).searchParams;
  assert.equal(again.get('client_id'), 'oaiapp_test_1');
  assert.equal(again.get('agent_name_hint'), null);
  assert.equal(again.get('ext_agent_host_id'), hostId);
  assert.equal(again.get('login_hint'), 'ana@example.test');
  assert.equal(again.get('id_token_hint'), null, 'no hint after signing out');
  assert.notEqual(again.get('state'), q.get('state'));

  // Someone else's account cannot slip into this registration.
  assert.equal((await fetch(openai.approve(world.browsed, { sub: 'user-bia', email: 'bia@example.test' }))).status, 400);
  now = await plan();
  assert.equal(now.status, 'out');
  assert.match(now.error, /different ChatGPT account/);

  // Declining changes nothing.
  await owner('/api/chatgpt/signin', {});
  assert.equal((await fetch(openai.approve(world.browsed, { deny: true }))).status, 400);
  now = await plan();
  assert.equal(now.status, 'out');
  assert.match(now.error, /declined/);

  // Signing in without allowing plan use keeps the sign-in but answers nothing.
  await owner('/api/chatgpt/signin', {});
  await fetch(openai.approve(world.browsed, { scope: 'email offline_access openid profile' }));
  now = await plan();
  assert.deepEqual([now.status, now.planUse], ['in', false]);
  await owner('/api/providers/active', { id: hub.store.data.providers[0].id });
  await owner('/api/ask', { text: 'Now?' });
  await until(() => !hub.busy, 'the refusal');
  assert.match(hub.thread.at(-1).error, /use of your plan was not allowed/);

  // Allowing it later asks for consent again and then works.
  await owner('/api/chatgpt/signin', { consent: true });
  assert.equal(new URL(world.browsed).searchParams.get('prompt'), 'consent');
  assert.ok(new URL(world.browsed).searchParams.get('id_token_hint'), 'a known, signed-in account is named by its ID token');
  await fetch(openai.approve(world.browsed));
  assert.deepEqual([(await plan()).status, (await plan()).planUse], ['in', true]);
});

test('a guest cannot touch the ChatGPT sign-in', async (t) => {
  const { hub, owner, door } = await setup(t);
  await owner('/api/remote', { lan: true });
  const guest = door(`http://127.0.0.1:${hub.guestPort}`, `sauron_g=${hub.guestToken}`);
  for (const route of ['/api/chatgpt/signin', '/api/chatgpt/signout', '/api/chatgpt/cancel', '/api/chatgpt/welcomed']) {
    assert.equal((await guest(route, {})).status, 403, route);
  }
  assert.equal((await guest('/api/state')).body.chatgpt, undefined, 'a guest is not told who is signed in');
});

test('watching can start with a new conversation or keep the one there is', async (t) => {
  const { hub, owner, model, until } = await setup(t);
  await owner('/api/providers', { service: 'custom', baseUrl: model.base, model: 'pretend-vision' });
  const talk = async () => { await owner('/api/ask', { text: 'Hello?' }); await until(() => !hub.busy, 'the answer'); };
  const restart = async (body) => { await owner('/api/region/clear', {}); await owner('/api/region/whole', body); };

  await talk();
  await restart({});
  assert.equal(hub.thread.length, 2, 'kept by default');

  assert.equal((await owner('/api/settings', { freshOnStart: true })).status, 200);
  assert.equal((await owner('/api/state')).body.settings.freshOnStart, true);
  await restart({});
  assert.equal(hub.thread.length, 0, 'the setting starts a new conversation');

  await talk();
  await restart({ fresh: false });
  assert.equal(hub.thread.length, 2, 'the request can keep it this once');
  await owner('/api/region/whole', { fresh: true });
  assert.equal(hub.thread.length, 2, 'changing the area while watching is not a start');

  await owner('/api/settings', { freshOnStart: false });
  await restart({ fresh: true });
  assert.equal(hub.thread.length, 0, 'or start over this once');
});
