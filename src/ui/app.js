'use strict';
// One interface for both doors. The desktop window gets the owner's controls;
// a remote link gets the view and the conversation.

const $ = (id) => document.getElementById(id);
let S = null; // last state from the hub
let events = null;
let services = [];

// ---------- talking to the hub

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) throw new Error((data && data.error) || `Sauron answered ${res.status}.`);
  return data;
}

function trouble(text, where = 'trouble') {
  const el = $(where);
  el.textContent = text || '';
  el.hidden = !text;
}

async function act(fn, where) {
  trouble('', where);
  try { return await fn(); } catch (err) { trouble(err.message, where); return null; }
}

// ---------- markdown, small and safe: escape first, then add structure

const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inline(text) {
  let s = esc(text);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0001`; });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0001(\d+)\u0001/g, (m, i) => `<code>${codes[i]}</code>`);
}

function md(text) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const out = [];
  let para = [];
  let list = null;
  const endPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const endList = () => { if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; } };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      endPara(); endList();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { code.push(lines[i]); i += 1; }
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const head = line.match(/^#{1,4}\s+(.*)$/);
    if (head) { endPara(); endList(); out.push(`<h3>${inline(head[1])}</h3>`); continue; }
    const item = line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/);
    if (item) {
      endPara();
      const tag = item[1] ? 'ul' : 'ol';
      if (list && list.tag !== tag) endList();
      if (!list) list = { tag, items: [] };
      list.items.push(item[3]);
      continue;
    }
    if (!line.trim()) { endPara(); endList(); continue; }
    if (list && /^\s{2,}\S/.test(line)) { list.items[list.items.length - 1] += ` ${line.trim()}`; continue; }
    endList();
    para.push(line);
  }
  endPara(); endList();
  return out.join('');
}

// ---------- the view

function watching() {
  return !!(S && S.region && !S.paused);
}

// The Eye burns only while it is open, on screen and allowed to move; shut or
// out of sight its clip is stopped. It burns faster while an answer is coming.
const stillness = window.matchMedia('(prefers-reduced-motion: reduce)');
function syncEyes() {
  const open = watching() && !document.hidden && !stillness.matches;
  for (const fire of document.querySelectorAll('.eye-fire')) {
    fire.playbackRate = S && S.busy ? 1.9 : 1;
    if (open && fire.offsetParent !== null) { if (fire.paused) fire.play().catch(() => {}); } else if (!fire.paused) fire.pause();
  }
}
stillness.addEventListener('change', syncEyes);

function renderView() {
  const owner = S.role === 'owner';
  const open = watching();
  document.body.classList.toggle('eye-closed', !open);
  document.body.classList.toggle('eye-busy', !!S.busy);

  const img = $('frame');
  const showFrame = open && !!S.frame;
  img.hidden = !showFrame;
  $('shut').hidden = showFrame;
  if (showFrame && img.dataset.seq !== String(S.frame.seq)) {
    const next = new Image();
    const seq = S.frame.seq;
    next.onload = () => { if (S.frame && S.frame.seq === seq) { img.src = next.src; img.dataset.seq = String(seq); } };
    next.src = `/api/frame.jpg?s=${seq}`;
    if (!img.dataset.seq) { img.src = next.src; img.dataset.seq = String(seq); }
  }
  if (!showFrame) delete img.dataset.seq;

  let title = 'The Eye is shut';
  let text = '';
  if (!S.region) {
    text = owner ? 'Sauron watches nothing until you choose what it may see.' : 'Nothing is being shared right now.';
  } else if (S.paused) {
    title = 'The Eye is resting';
    text = owner ? 'Paused. Nothing is captured or sent until you resume.' : 'The person sharing has paused the view.';
  } else {
    title = 'The Eye opens';
    text = 'Waiting for the first look.';
  }
  $('shut-title').textContent = title;
  syncEyes();
  $('shut-text').textContent = text;
  document.querySelector('.shut-actions').hidden = !!S.region;
  $('fresh-row').hidden = !owner || !!S.region;
  if (owner) $('fresh').checked = !!S.settings.freshOnStart;

  let caption = '';
  if (S.region && S.paused) caption = 'Paused';
  else if (S.region) {
    const size = S.frame ? `${S.frame.w} × ${S.frame.h}` : '';
    caption = S.region.whole ? `Watching all of ${S.region.label}` : `Watching part of ${S.region.label}`;
    if (size) caption += `, seen at ${size}`;
  }
  $('caption-text').textContent = caption;
  $('caption-tools').hidden = !S.region;
  $('pause').textContent = S.paused ? 'Resume' : 'Pause';

  if (owner) {
    const r = S.remote;
    const on = r.lan.on || r.tunnel.on;
    $('open-remote').classList.toggle('lit', on);
    $('open-remote').textContent = on ? (r.guests ? `Remote (${r.guests})` : 'Remote on') : 'Remote';
    const note = $('guest-note');
    note.hidden = !r.guests;
    note.textContent = r.guests === 1 ? 'One person is watching through a link.' : `${r.guests} people are watching through a link.`;
  }
}

// ---------- conversation

function turnNode(m) {
  const el = document.createElement('article');
  el.className = `turn ${m.role === 'user' ? 'q' : 'a'}${m.pending ? ' pending' : ''}`;
  el.dataset.id = m.id;
  const who = document.createElement('div');
  who.className = 'who';
  const body = document.createElement('div');
  body.className = 'body';
  if (m.role === 'user') {
    const mine = m.from === S.role;
    who.append(mine ? 'You' : m.from === 'owner' ? 'At the screen' : 'Through a link');
    const saw = document.createElement(m.saw ? 'button' : 'span');
    saw.className = m.saw ? 'link saw' : 'meta';
    saw.textContent = m.saw ? `Sauron looked at ${m.saw.w} × ${m.saw.h}` : 'asked without a view';
    if (m.saw) { saw.type = 'button'; saw.dataset.shot = m.id; }
    who.append(saw);
    body.textContent = m.text;
  } else {
    who.append('Sauron');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = m.model || '';
    who.append(meta);
    body.innerHTML = md(m.text);
  }
  el.append(who, body);
  for (const kind of ['note', 'error']) {
    if (m[kind]) {
      const p = document.createElement('p');
      p.className = kind;
      p.textContent = m[kind];
      el.append(p);
    }
  }
  // Some failures come with the one thing to do about them, e.g. "Manage usage".
  if (m.link && /^https:\/\//.test(m.link.url)) {
    const a = document.createElement('a');
    a.className = 'action';
    a.href = m.link.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = m.link.text;
    el.append(a);
  }
  return el;
}

function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

function renderThread() {
  const box = $('thread');
  box.textContent = '';
  if (!S.thread.length) {
    const p = document.createElement('p');
    p.className = 'thread-empty';
    if (S.role === 'owner' && !S.model) p.textContent = 'Add a model under Settings, choose an area, then ask anything about what is on it.';
    else if (!S.canAsk) p.textContent = 'You can watch. Asking is switched off for links.';
    else p.textContent = 'Ask anything about the watched area. Each question is sent with a fresh look at it.';
    box.append(p);
  } else if (S.role === 'owner') {
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'link start-over';
    again.textContent = 'Start a new conversation';
    again.onclick = () => act(() => api('/api/thread/clear', {}));
    box.append(again);
  }
  for (const m of S.thread) box.append(turnNode(m));
  box.scrollTop = box.scrollHeight;
}

function upsertTurn(m) {
  const i = S.thread.findIndex((x) => x.id === m.id);
  if (i >= 0) S.thread[i] = m; else S.thread.push(m);
  const box = $('thread');
  const stick = nearBottom(box);
  const old = box.querySelector(`[data-id="${m.id}"]`);
  const empty = box.querySelector('.thread-empty');
  if (empty) { renderThread(); return; }
  if (old) old.replaceWith(turnNode(m)); else box.append(turnNode(m));
  if (stick) box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const busy = !!S.busy;
  const send = $('send');
  send.textContent = busy ? 'Stop' : 'Ask';
  send.classList.toggle('primary', !busy);
  $('question').disabled = !S.canAsk;
  send.disabled = !S.canAsk;
  $('question').placeholder = S.canAsk ? 'Ask about what is on the screen' : 'Asking is switched off for links';
  document.body.classList.toggle('eye-busy', busy);
  syncEyes();
}

// ---------- settings

function renderModels() {
  services = S.services;
  const pick = $('model-pick');
  pick.textContent = '';
  if (!S.providers.length) {
    pick.append(new Option('No model yet', ''));
  }
  for (const p of S.providers) pick.append(new Option(`${p.model}`, p.id, false, p.id === S.activeProviderId));

  const list = $('model-list');
  list.textContent = '';
  if (!S.providers.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = 'None yet. Add one below.';
    list.append(li);
  }
  for (const p of S.providers) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'active-model';
    radio.checked = p.id === S.activeProviderId;
    radio.onchange = () => act(() => api('/api/providers/active', { id: p.id }), 'model-trouble');
    const name = document.createElement('span');
    name.textContent = p.model;
    const m = document.createElement('span');
    m.className = 'm';
    m.textContent = p.name;
    label.append(radio, name, m);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'link';
    rm.textContent = 'Remove';
    rm.onclick = () => act(() => api('/api/providers/delete', { id: p.id }), 'model-trouble');
    li.append(label, rm);
    list.append(li);
  }

  const svc = $('svc');
  if (!svc.options.length) {
    for (const s of services) svc.append(new Option(s.label, s.id));
    serviceChanged();
  }

  $('every').value = String(S.settings.capture.intervalMs);
  $('edge').value = String(S.settings.capture.maxEdge);
  $('on-top').checked = S.settings.keepOnTop;
  $('hotkeys').textContent = S.hotkeys ? `${S.hotkeys.pick} chooses an area from anywhere. ${S.hotkeys.ask} brings Sauron forward, ready for a question.` : '';
}

function currentService() {
  return services.find((s) => s.id === $('svc').value) || services[0];
}

function serviceChanged() {
  const s = currentService();
  $('addr-row').hidden = s.kind !== 'openai';
  $('addr').value = s.baseUrl;
  $('model-name').value = s.model;
  $('model-options').textContent = '';
  $('key').value = '';
  $('key-hint').innerHTML = s.id === 'anthropic'
    ? 'Leave the key empty if this PC is signed in with <code>ant auth login</code> or has <code>ANTHROPIC_API_KEY</code> set.'
    : s.needsKey ? 'The key is stored on this PC, locked to your user account.'
      : s.id === 'custom' ? 'Leave the key empty if the service needs none. A key is stored on this PC, locked to your user account.'
        : 'No key needed for a model running on this PC.';
  trouble('', 'model-trouble');
  renderChatGPT();
}

// ---------- the ChatGPT plan

async function findModels() {
  const b = $('find-models');
  b.disabled = true;
  const out = await act(() => api('/api/providers/models', modelForm()), 'model-trouble');
  b.disabled = false;
  if (!out) return;
  const list = $('model-options');
  list.textContent = '';
  for (const id of out.models) list.append(new Option(id, id));
  if (!out.models.length) trouble('The service listed no models.', 'model-trouble');
  else { trouble('', 'model-trouble'); $('model-name').focus(); if (!$('model-name').value) $('model-name').placeholder = `${out.models.length} found, type to search`; }
}

let planModelsFor = null; // the account whose models were last fetched
function renderChatGPT() {
  const c = S && S.chatgpt;
  if (!c || !services.length) return;
  const on = currentService().kind === 'chatgpt';
  const ready = c.status === 'in' && c.planUse;
  $('chatgpt-box').hidden = !on;
  $('key-row').hidden = on;
  $('key-hint').hidden = on;
  $('model-row').hidden = on && !ready;
  $('save-model').hidden = on && !ready;

  const who = c.email || 'your ChatGPT account';
  $('chatgpt-text').textContent = c.status === 'waiting' ? 'Finish signing in in your browser. Sauron is waiting for it.'
    : ready ? `Signed in as ${who}. A model saved here answers with the usage included in your ChatGPT plan, with no API key.`
      : c.status === 'in' ? `Signed in as ${who}, but use of your ChatGPT plan has not been allowed yet.`
        : `Use your ChatGPT plan: questions are answered with the usage included in your plan, with no API key.${c.known && c.email ? ` Continues as ${c.email}.` : ''}`;
  $('chatgpt-go').hidden = c.status === 'waiting' || ready;
  $('chatgpt-other').hidden = c.status === 'waiting' || !c.known;
  $('chatgpt-cancel').hidden = c.status !== 'waiting';
  $('chatgpt-out').hidden = c.status !== 'in';
  trouble(c.error || c.notice || '', 'chatgpt-trouble');

  // Signed in: offer this account's models without another click.
  if (on && ready && planModelsFor !== c.email) { planModelsFor = c.email; findModels(); }
  if (!ready) planModelsFor = null;

  const welcome = $('plan-welcome');
  if (c.welcome && !welcome.open) welcome.showModal();
}

function modelForm() {
  return { service: $('svc').value, baseUrl: $('addr').value.trim(), key: $('key').value.trim(), model: $('model-name').value.trim() };
}

// ---------- remote

function linkBox(el, info, kind) {
  el.textContent = '';
  el.hidden = true;
  const say = (text, cls = 'hint wide') => { const p = document.createElement('p'); p.className = cls; p.textContent = text; el.append(p); el.hidden = false; return p; };
  if (kind === 'tunnel') {
    if (info.status === 'missing') {
      say("This needs Cloudflare's tunnel client, a free program of about 60 MB that Sauron downloads from Cloudflare's page on GitHub.");
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wide';
      b.style.justifySelf = 'start';
      b.textContent = 'Download it and make the link';
      b.onclick = () => { b.disabled = true; act(() => api('/api/remote', { tunnel: true, download: true })); };
      el.append(b);
      return;
    }
    if (info.status === 'downloading') return void say('Downloading the tunnel client…');
    if (info.status === 'starting') return void say('Opening the tunnel…');
    if (info.status === 'failed') return void say(info.error || 'The tunnel failed.', 'trouble wide');
  }
  if (kind === 'lan' && info.noNetwork) return void say('This PC is not on a network right now.', 'trouble wide');
  if (!info.url) return;
  const url = document.createElement('div');
  url.className = 'url';
  url.textContent = info.url;
  const qr = document.createElement('div');
  qr.className = 'qr';
  qr.innerHTML = info.qr || '';
  const acts = document.createElement('div');
  acts.className = 'acts';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy link';
  copy.onclick = async () => { await navigator.clipboard.writeText(info.url); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy link'; }, 1500); };
  const renew = document.createElement('button');
  renew.type = 'button';
  renew.className = 'link';
  renew.textContent = 'Make a new link';
  renew.title = 'The current link stops working for everyone';
  renew.onclick = () => act(() => api('/api/remote', { renew: true }));
  acts.append(copy, renew);
  el.append(url, qr, acts);
  if (kind === 'lan') for (const o of info.others || []) { const p = say(`Also reachable through ${o.name}: `); const c = document.createElement('span'); c.className = 'url'; c.textContent = o.url; p.append(c); }
  el.hidden = false;
}

function renderRemote() {
  const r = S.remote;
  $('lan').checked = r.lan.on;
  $('tunnel').checked = r.tunnel.on || ['starting', 'downloading', 'failed'].includes(r.tunnel.status);
  linkBox($('lan-box'), r.lan, 'lan');
  linkBox($('tunnel-box'), r.tunnel, 'tunnel');
  $('guests-ask').checked = S.settings.guestsCanAsk;
  $('guest-count').textContent = r.guests ? (r.guests === 1 ? 'One person is connected through a link right now.' : `${r.guests} people are connected through a link right now.`) : '';
}

// ---------- state and events

function render() {
  document.body.classList.toggle('guest', S.role !== 'owner');
  document.body.classList.remove('loading');
  $('model-label').textContent = S.model ? S.model.model : '';
  renderView();
  renderComposer();
  if (S.role === 'owner') {
    renderModels();
    renderRemote();
    renderChatGPT();
    const active = S.providers.find((p) => p.id === S.activeProviderId);
    $('plan-note').hidden = !(active && active.kind === 'chatgpt');
  }
}

async function load() {
  const fresh = await api('/api/state');
  const threadChanged = !S || JSON.stringify(S.thread.map((m) => [m.id, m.pending])) !== JSON.stringify(fresh.thread.map((m) => [m.id, m.pending])) || S.canAsk !== fresh.canAsk || !!S.model !== !!fresh.model;
  S = fresh;
  render();
  if (threadChanged) renderThread();
}

function connect() {
  if (events) events.close();
  events = new EventSource('/api/events');
  events.addEventListener('state', () => load().catch(() => {}));
  events.addEventListener('frame', (e) => { if (!S) return; S.frame = JSON.parse(e.data); renderView(); });
  events.addEventListener('msg', (e) => { if (S) upsertTurn(JSON.parse(e.data)); });
  events.addEventListener('busy', (e) => { if (!S) return; S.busy = JSON.parse(e.data); renderComposer(); });
  events.addEventListener('delta', (e) => {
    if (!S) return;
    const d = JSON.parse(e.data);
    const m = S.thread.find((x) => x.id === d.id);
    if (!m) return;
    m.text += d.text;
    const box = $('thread');
    const stick = nearBottom(box);
    const body = box.querySelector(`[data-id="${d.id}"] .body`);
    if (body) body.innerHTML = md(m.text);
    if (stick) box.scrollTop = box.scrollHeight;
  });
  events.addEventListener('done', (e) => {
    if (!S) return;
    const d = JSON.parse(e.data);
    const m = S.thread.find((x) => x.id === d.id);
    S.busy = null;
    if (m) { m.pending = false; m.note = d.note; m.error = d.error; m.link = d.link; if (d.model) m.model = d.model; upsertTurn(m); }
    renderComposer();
  });
  events.onerror = () => {
    // A dead link answers 401 and the stream cannot reopen; say so once.
    if (events.readyState === EventSource.CLOSED) load().catch(() => { document.body.innerHTML = '<p style="padding:2rem">This link no longer works. Ask the person sharing their screen for a new one.</p>'; });
  };
}

// Nobody looking means nothing is captured, so let go of the stream while hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (events) { events.close(); events = null; } } else { connect(); load().catch(() => {}); }
  syncEyes();
});

// ---------- wiring

function wire() {
  const q = $('question');
  const grow = () => { q.style.height = 'auto'; q.style.height = `${Math.min(q.scrollHeight + 2, 150)}px`; };
  q.addEventListener('input', grow);
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
  });
  $('composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (S.busy) return void act(() => api('/api/stop', {}));
    const text = q.value.trim();
    if (!text) return;
    const ok = await act(() => api('/api/ask', { text }));
    if (ok) { q.value = ''; grow(); }
  });

  $('thread').addEventListener('click', (e) => {
    const b = e.target.closest('[data-shot]');
    if (!b) return;
    $('shot-img').src = `/api/shot.jpg?id=${b.dataset.shot}`;
    $('shot').showModal();
  });
  $('shot-img').addEventListener('error', () => { $('shot').close(); trouble('That picture is no longer kept. Sauron holds only the last few.'); });

  const pick = () => act(() => api('/api/region/pick', {}));
  const whole = () => act(() => api('/api/region/whole', {}));
  $('pick').onclick = pick;
  $('pick-first').onclick = pick;
  $('whole').onclick = whole;
  $('whole-first').onclick = whole;
  $('pause').onclick = () => act(() => api('/api/pause', { paused: !S.paused }));
  $('close-eye').onclick = () => act(() => api('/api/region/clear', {}));

  $('open-settings').onclick = () => $('settings').showModal();
  $('open-remote').onclick = () => $('remote').showModal();
  $('model-pick').onchange = (e) => { if (e.target.value) act(() => api('/api/providers/active', { id: e.target.value })); else $('settings').showModal(); };

  $('svc').onchange = serviceChanged;
  $('find-models').onclick = findModels;
  $('chatgpt-go').onclick = () => act(() => api('/api/chatgpt/signin', { consent: S.chatgpt.status === 'in' && !S.chatgpt.planUse }), 'chatgpt-trouble');
  $('chatgpt-other').onclick = () => act(() => api('/api/chatgpt/signin', { another: true }), 'chatgpt-trouble');
  $('chatgpt-cancel').onclick = () => act(() => api('/api/chatgpt/cancel', {}), 'chatgpt-trouble');
  $('chatgpt-out').onclick = () => act(() => api('/api/chatgpt/signout', {}), 'chatgpt-trouble');
  $('plan-welcome').addEventListener('close', () => act(() => api('/api/chatgpt/welcomed', {})));
  $('fresh').onchange = () => act(() => api('/api/settings', { freshOnStart: $('fresh').checked }));
  $('save-model').onclick = async () => {
    const ok = await act(() => api('/api/providers', modelForm()), 'model-trouble');
    if (ok) { $('key').value = ''; }
  };
  $('every').onchange = () => act(() => api('/api/settings', { capture: { intervalMs: Number($('every').value), maxEdge: Number($('edge').value) } }));
  $('edge').onchange = $('every').onchange;
  $('on-top').onchange = () => act(() => api('/api/settings', { keepOnTop: $('on-top').checked }));

  $('lan').onchange = () => act(() => api('/api/remote', { lan: $('lan').checked }));
  $('tunnel').onchange = () => act(() => api('/api/remote', { tunnel: $('tunnel').checked }));
  $('guests-ask').onchange = () => act(() => api('/api/settings', { guestsCanAsk: $('guests-ask').checked }));

  // The desktop shell calls this for the "ready to ask" shortcut.
  window.sauronFocus = () => q.focus();
}

// The link's secret has done its job once the cookie is set; take it out of the address bar.
if (location.search) history.replaceState(null, '', location.pathname);

wire();
load().then(connect).catch((err) => {
  document.body.classList.remove('loading');
  trouble(err.message);
});
