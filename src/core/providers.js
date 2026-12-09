'use strict';
// Talking to models. Three doors cover nearly everything:
//   anthropic  the official SDK
//   openai     any service that speaks the OpenAI chat-completions dialect
//              (OpenAI, Gemini, DeepSeek, OpenRouter, Ollama, LM Studio, vLLM, ...)
//   chatgpt    OpenAI's Responses API on the person's ChatGPT plan, with the
//              token from Sign in with ChatGPT instead of a key (see chatgpt.js)

const { Anthropic } = require('@anthropic-ai/sdk');

const SERVICES = [
  { id: 'anthropic', kind: 'anthropic', label: 'Anthropic (Claude)', baseUrl: '', model: 'claude-opus-5-5', needsKey: false },
  { id: 'openai', kind: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: '', needsKey: true },
  { id: 'chatgpt', kind: 'chatgpt', label: 'ChatGPT plan (sign in, no key)', baseUrl: 'https://api.openai.com/v1', model: '', needsKey: false },
  { id: 'gemini', kind: 'openai', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '', needsKey: true },
  // deepseek-flash reads pictures; deepseek-v4-pro is text only.
  { id: 'deepseek', kind: 'openai', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', needsKey: true },
  { id: 'openrouter', kind: 'openai', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '', needsKey: true },
  { id: 'ollama', kind: 'openai', label: 'Ollama on this PC', baseUrl: 'http://127.0.0.1:11434/v1', model: '', needsKey: false },
  { id: 'lmstudio', kind: 'openai', label: 'LM Studio on this PC', baseUrl: 'http://127.0.0.1:1234/v1', model: '', needsKey: false },
  { id: 'custom', kind: 'openai', label: 'Other (OpenAI-compatible)', baseUrl: '', model: '', needsKey: false },
];

// Claude models whose safety classifiers can decline a request; for these the
// API is asked to hand a declined request to another Claude model on its own.
const HAS_FALLBACK = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

class ProviderError extends Error {}

// How services word "this model takes no pictures". Kept narrow so that a
// complaint about a picture that is too large is not mistaken for this.
const BLIND = /unknown variant|only supported by certain models|(?:not|n't|no|cannot|can't) support\w*[^.]{0,40}(?:image|vision|multi-?modal)|(?:image|vision|multi-?modal)[^.]{0,40}(?:not|n't) (?:supported|available|enabled)|expected[^.]{0,12}string/i;

function anthropicClient(provider, key) {
  const opts = {};
  if (key) opts.apiKey = key;
  if (provider.baseUrl) opts.baseURL = provider.baseUrl;
  return new Anthropic(opts);
}

function explainAnthropic(err, model) {
  if (err instanceof Anthropic.APIUserAbortError) return null;
  if (err instanceof Anthropic.AuthenticationError) return 'Anthropic rejected the key. Check it under Models.';
  if (err instanceof Anthropic.PermissionDeniedError) return `This key may not use ${model}.`;
  if (err instanceof Anthropic.NotFoundError) return `Anthropic does not know the model "${model}".`;
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic is rate-limiting this key. Wait a moment and ask again.';
  if (err instanceof Anthropic.BadRequestError) return `Anthropic refused the request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach Anthropic. Check the connection.';
  if (err instanceof Anthropic.APIError) return `Anthropic error ${err.status ?? ''}: ${err.message}`;
  if (/api[_ ]?key|auth/i.test(String(err && err.message))) {
    return 'No Anthropic credentials found. Add a key under Models, or run "ant auth login" on this PC.';
  }
  return String((err && err.message) || err);
}

async function askAnthropic({ provider, key, system, turns, image, signal, onText }) {
  const messages = turns.map((t, i) => {
    const last = i === turns.length - 1;
    if (last && image) {
      return {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.toString('base64') } },
          { type: 'text', text: t.text },
        ],
      };
    }
    return { role: t.role, content: t.text };
  });
  const params = { model: provider.model, max_tokens: 64000, system, messages };
  try {
    const client = anthropicClient(provider, key);
    const stream = HAS_FALLBACK.has(provider.model)
      ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : client.messages.stream(params, { signal });
    stream.on('text', onText);
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') {
      const why = final.stop_details && final.stop_details.explanation;
      return { note: why ? `The model declined: ${why}` : 'The model declined to answer this.' };
    }
    if (final.stop_reason === 'max_tokens') return { note: 'The answer was cut off at the length limit.' };
    return { servedBy: final.model };
  } catch (err) {
    const msg = explainAnthropic(err, provider.model);
    if (msg === null) return { stopped: true };
    throw new ProviderError(msg);
  }
}

function openaiHeaders(key) {
  const h = { 'content-type': 'application/json' };
  if (key) h.authorization = `Bearer ${key}`;
  return h;
}

function trimBase(url) {
  return String(url || '').replace(/\/+$/, '');
}

async function askOpenAI({ provider, key, system, turns, image, signal, onText }) {
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && image) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: t.text },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } },
        ],
      });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });

  const name = provider.name || 'The model service';
  let res;
  try {
    res = await fetch(`${trimBase(provider.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: openaiHeaders(key),
      body: JSON.stringify({ model: provider.model, stream: true, messages }),
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') return { stopped: true };
    throw new ProviderError(`Could not reach ${name} at ${provider.baseUrl}. Is it running and is the address right?`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 400);
    let detail = body;
    try {
      const j = JSON.parse(body);
      detail = (j.error && (j.error.message || j.error)) || j.message || body;
      if (Array.isArray(j) && j[0] && j[0].error) detail = j[0].error.message || body;
    } catch { /* not JSON, keep the text */ }
    if (res.status === 401 || res.status === 403) throw new ProviderError(`${name} rejected the key (${res.status}). Check it under Models.`);
    if (res.status === 404) throw new ProviderError(`${name} does not know the model "${provider.model}" (404). ${detail}`.trim());
    // A text-only model handed a picture answers with a schema complaint that
    // means nothing to the person asking; say what is actually wrong.
    if (image && (res.status === 400 || res.status === 415 || res.status === 422) && BLIND.test(typeof detail === 'string' ? detail : JSON.stringify(detail))) {
      throw new ProviderError(`"${provider.model}" cannot read pictures, so it cannot see the screen. Pick a model that takes images under Settings. (${name} answered ${res.status}: ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 160)})`);
    }
    throw new ProviderError(`${name} answered ${res.status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }

  const decoder = new TextDecoder();
  let buf = '';
  let finish = null;
  const eat = (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let j;
    try { j = JSON.parse(payload); } catch { return; }
    const choice = j.choices && j.choices[0];
    if (!choice) return;
    const piece = choice.delta && choice.delta.content;
    if (typeof piece === 'string' && piece) onText(piece);
    if (choice.finish_reason) finish = choice.finish_reason;
  };
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        eat(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    }
    eat(buf.trim());
  } catch (err) {
    if (err.name === 'AbortError') return { stopped: true };
    throw new ProviderError(`The connection to ${name} dropped mid-answer.`);
  }
  if (finish === 'length') return { note: 'The answer was cut off at the length limit.' };
  if (finish === 'content_filter') return { note: 'The service filtered this answer.' };
  return {};
}

// ---------- the ChatGPT plan

const USAGE = { text: 'Manage usage', url: 'https://chatgpt.com/settings/usage' };

// What OpenAI's plan-usage errors mean, in words for the person asking. The
// code and request id are kept at the end so a failure can still be traced.
function explainPlan({ status, code, param, message, requestId, model, image }) {
  const trace = ` [${[status, code, requestId].filter(Boolean).join(', ')}]`;
  const err = (text, link) => Object.assign(new ProviderError(text + trace), link ? { link } : {});
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return err('Usage limit reached. This can be the limit of your ChatGPT plan or the one you set for Sauron; ChatGPT settings show which.', USAGE);
    case 'subscription_sharing_user_not_eligible':
      return err('This ChatGPT account, workspace or plan may not be used from other apps, so Sauron cannot answer with it. Pick a model with an API key instead.');
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return err('OpenAI could not check your ChatGPT plan just now. Ask again in a little while.');
    case 'subscription_sharing_unsupported_capability':
      if (image && /image|input|content/i.test(String(param || '') + String(message || ''))) {
        return err(`"${model}" cannot read pictures on a ChatGPT plan, so it cannot see the screen. Pick another model under Settings.`);
      }
      return err(`"${model}" cannot take this request on a ChatGPT plan${param ? ` (${param})` : ''}. Pick another model under Settings.`);
    case 'subscription_sharing_invalid_user':
      return err('OpenAI could not confirm the ChatGPT account for this request. If it keeps happening, sign out and in again under Settings.');
    case 'subscription_sharing_route_not_supported':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return err('OpenAI did not allow this kind of request on the ChatGPT sign-in. Sign out and in again under Settings, allowing use of your plan.');
    default:
  }
  if (status === 401) return err('OpenAI did not accept the ChatGPT sign-in for this request. Check under Settings that you are signed in and that use of your plan is allowed.');
  if (status === 403) return err(`OpenAI blocked this request${message ? `: ${message}` : '.'}`);
  if (status === 404) return err(`This ChatGPT account has no model called "${model}".`);
  if (status === 503) return err('Using a ChatGPT plan from Sauron is unavailable right now. Ask again in a little while.');
  return err(`OpenAI answered with an error${message ? `: ${message}` : '.'}`);
}

// auth.accessToken(force) gives the token from Sign in with ChatGPT. Requests
// on a plan must set store false and stream true, carry their own history,
// and leave out the fields OpenAI lists as unsupported (so no token limits).
async function askChatGPT({ provider, auth, system, turns, image, signal, onText }) {
  const input = turns.map((t, i) => {
    const last = i === turns.length - 1;
    if (last && image) {
      return {
        role: 'user',
        content: [
          { type: 'input_text', text: t.text },
          { type: 'input_image', image_url: `data:image/jpeg;base64,${image.toString('base64')}` },
        ],
      };
    }
    return { role: t.role, content: t.text };
  });
  const body = JSON.stringify({ model: provider.model, instructions: system, input, store: false, stream: true });
  const base = trimBase(provider.baseUrl);

  let res;
  for (let attempt = 0; ; attempt += 1) {
    const token = await auth.accessToken(attempt > 0);
    try {
      res = await fetch(`${base}/responses`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, signal });
    } catch (err) {
      if (err.name === 'AbortError') return { stopped: true };
      throw new ProviderError('Could not reach OpenAI. Check the connection.');
    }
    // A token refused once is renewed and tried a second time, no more.
    if (res.status === 401 && attempt === 0) { await res.body?.cancel().catch(() => {}); continue; }
    break;
  }
  const requestId = res.headers.get('x-request-id') || '';
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 600);
    let j = {};
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    const e = (j && typeof j.error === 'object' && j.error) || {};
    throw explainPlan({ status: res.status, code: e.code, param: e.param, message: e.message || (typeof j.detail === 'string' ? j.detail : ''), requestId, model: provider.model, image });
  }

  const decoder = new TextDecoder();
  let buf = '';
  let completed = false;
  let servedBy = null;
  let note = null;
  const eat = (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let j;
    try { j = JSON.parse(payload); } catch { return; }
    if (j.type === 'response.output_text.delta' || j.type === 'response.refusal.delta') {
      if (typeof j.delta === 'string' && j.delta) onText(j.delta);
    } else if (j.type === 'response.completed') {
      completed = true;
      servedBy = (j.response && j.response.model) || null;
    } else if (j.type === 'response.incomplete') {
      const why = j.response && j.response.incomplete_details && j.response.incomplete_details.reason;
      note = why === 'content_filter' ? 'OpenAI filtered this answer.' : 'The answer was cut off before it finished.';
    } else if (j.type === 'response.failed') {
      const e = (j.response && j.response.error) || {};
      throw explainPlan({ code: e.code, param: e.param, message: e.message, requestId, model: provider.model, image });
    } else if (j.type === 'error') {
      const e = j.error || j;
      throw explainPlan({ code: e.code, param: e.param, message: e.message, requestId, model: provider.model, image });
    }
  };
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        eat(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    }
    eat(buf.trim());
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err.name === 'AbortError') return { stopped: true };
    throw new ProviderError('The connection to OpenAI dropped mid-answer.');
  }
  if (note) return { note };
  // Only response.completed means the answer is whole.
  if (!completed) throw new ProviderError('The answer stopped before OpenAI said it was complete.');
  return servedBy ? { servedBy } : {};
}

// turns: [{ role: 'user' | 'assistant', text }], ending with the question being
// asked now. image: a JPEG Buffer of the watched area at this moment, or null.
function ask(args) {
  if (args.provider.kind === 'anthropic') return askAnthropic(args);
  if (args.provider.kind === 'chatgpt') return askChatGPT(args);
  return askOpenAI(args);
}

async function listModels(provider, key, auth) {
  if (provider.kind === 'chatgpt') {
    // The models this ChatGPT account may use, in the order OpenAI lists them.
    let res;
    try {
      res = await fetch(`${trimBase(provider.baseUrl)}/models`, { headers: { authorization: `Bearer ${await auth.accessToken()}` }, signal: AbortSignal.timeout(15000) });
    } catch (err) {
      if (err.plain) throw new ProviderError(err.message);
      throw new ProviderError('Could not reach OpenAI to ask which models your plan offers.');
    }
    if (!res.ok) throw new ProviderError(`OpenAI answered ${res.status} when asked which models your plan offers.`);
    const j = await res.json().catch(() => ({}));
    const list = Array.isArray(j.models) ? j.models : Array.isArray(j.data) ? j.data : [];
    return list.filter((m) => !m.visibility || m.visibility === 'list').map((m) => String(m.slug || m.id || '')).filter(Boolean);
  }
  if (provider.kind === 'anthropic') {
    try {
      const ids = [];
      for await (const m of anthropicClient(provider, key).models.list()) ids.push(m.id);
      return ids;
    } catch (err) {
      throw new ProviderError(explainAnthropic(err, provider.model) || 'Stopped.');
    }
  }
  let res;
  try {
    res = await fetch(`${trimBase(provider.baseUrl)}/models`, { headers: openaiHeaders(key), signal: AbortSignal.timeout(15000) });
  } catch {
    throw new ProviderError(`Could not reach ${provider.baseUrl}. Is it running and is the address right?`);
  }
  if (!res.ok) throw new ProviderError(`The service answered ${res.status} when asked for its models.`);
  const j = await res.json().catch(() => ({}));
  const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  return list.map((m) => String(m.id || m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
}

module.exports = { SERVICES, ask, listModels, ProviderError };
