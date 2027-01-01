// /api/chat — server-side proxy to OpenRouter for Mo AI, with a Groq fallback.
//
// The keys live in the Vercel project environment (OPENROUTER_API_KEY,
// GROQ_API_KEY) and are never sent to the browser. The frontend calls this
// route only when the visitor has no OpenRouter key of their own; a visitor
// who pastes a key in the app talks to OpenRouter directly and never touches
// this function.
//
// Environment:
//   OPENROUTER_API_KEY  required — the shared key
//   GROQ_API_KEY        optional — free-tier Groq key; when OpenRouter answers
//                       429 or 5xx (or can't be reached) the request is retried
//                       once on Groq so the visitor gets an answer instead of
//                       an error
//   GROQ_MODEL          optional — Groq model for that fallback
//                       (default: openai/gpt-oss-120b)
//   MOAI_ALLOW_PAID     set to "1" to let the shared key run paid models
//                       (default: free models only, so the shared key can't
//                       run up a bill through a public page)

const ALLOWED_MODELS = new Set([
  'anthropic/claude-haiku-5.5',
  'anthropic/claude-opus-5',
  'anthropic/claude-opus-5.5',
  'anthropic/claude-opus-5.6',
  'anthropic/claude-sonnet-4.6',
  'anthropic/claude-sonnet-5.5',
  'deepseek/deepseek-chat',
  'deepseek/deepseek-v3.2',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-pro-0813',
  'deepseek/deepseek-v4.1-flash',
  'google/gemini-3.1-pro-preview',
  'google/gemini-3.5-flash',
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.8-flash',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'liquid/lfm-3-1.7b:free',
  'meta-llama/llama-3.3-70b-instruct',
  'meta-llama/llama-4-maverick',
  'meta-llama/llama-4-scout',
  'minimax/minimax-m2.7',
  'minimax/minimax-m4',
  'mistralai/mistral-large-2512',
  'mistralai/mistral-large-4-0',
  'mistralai/mistral-medium-3-5',
  'moonshotai/kimi-k2.6',
  'moonshotai/kimi-k3',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3-super-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'openai/gpt-5.4',
  'openai/gpt-5.4-mini',
  'openai/gpt-5.5',
  'openai/gpt-6-sol',
  'openai/gpt-6.2-astra',
  'openai/gpt-6.2-cyber',
  'openai/gpt-6.3-astra',
  'particle-ai/particle-1:free',
  'prime-intellect/intellect-4:free',
  'qwen/qwen3.5-397b-a17b',
  'qwen/qwen3.7-plus',
  'qwen/qwen3.8-max-0902',
  'qwen/qwen3.8-max-prime',
  'qwen/qwen4-max',
  'x-ai/grok-4.20',
  'x-ai/grok-4.6',
  'x-ai/grok-4.7',
  'xiaomi/mimo-v2.6-pro',
  'z-ai/glm-5.3',
  'z-ai/glm-5.3-flash',
  'z-ai/glm-5.3:free',
  'z-ai/glm-5.4'
]);

// Vision pre-processing uses this model even on the shared key; it is capped
// to 1024 output tokens per image and is the cheapest model in the list.
const VISION_MODEL = 'google/gemini-3.5-flash-lite';

// Groq is the fallback when OpenRouter rate-limits the shared free key.
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
// Groq's free tier meters tokens per minute, so an oversized conversation is
// skipped instead of being turned into a different error for the visitor.
const GROQ_MAX_BODY_CHARS = 24000;

const MAX_TOKENS_CAP = 2048;
const MAX_BODY_CHARS = 3 * 1024 * 1024;
const MAX_MESSAGES = 60;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 40;

const hits = new Map();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now - rec.start > RATE_WINDOW_MS) {
    if (hits.size > 5000) hits.clear();
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_MAX;
}

function num(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// One attempt on Groq. Returns null when no fallback is possible (no key, a
// payload Groq can't take), otherwise { ok, status, text } in OpenRouter's
// OpenAI-compatible shape, which is what the frontend already parses.
async function callGroq(payload) {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;
  // The default Groq model has no vision: leave image turns to OpenRouter.
  if (payload.messages.some(m => Array.isArray(m.content))) return null;

  const model = process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL;
  const groqPayload = {
    model,
    messages: payload.messages,
    temperature: payload.temperature,
    top_p: payload.top_p,
    max_tokens: payload.max_tokens,
    stream: false
  };
  // gpt-oss reasons before answering; low effort keeps the fallback quick.
  if (/^openai\/gpt-oss/.test(model)) groqPayload.reasoning_effort = 'low';

  let serialized;
  try {
    serialized = JSON.stringify(groqPayload);
  } catch (e) {
    return null;
  }
  if (serialized.length > GROQ_MAX_BODY_CHARS) return null;

  try {
    const upstream = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json'
      },
      body: serialized
    });
    const text = await upstream.text();
    return { ok: upstream.ok, status: upstream.status, text };
  } catch (err) {
    return { ok: false, status: 502, text: '' };
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: { message: 'POST only' } });
  }

  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    return res.status(503).json({
      error: { message: 'Mo AI has no shared key configured. Add your own OpenRouter key with the key button.' }
    });
  }

  if (rateLimited(clientIp(req))) {
    return res.status(429).json({
      error: { message: 'Too many messages from this network. Wait a few minutes, or add your own OpenRouter key.' }
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
    return res.status(400).json({ error: { message: 'Bad request: messages[] is required' } });
  }
  if (body.messages.length > MAX_MESSAGES) {
    return res.status(400).json({ error: { message: 'Conversation too long for the shared key.' } });
  }

  const model = String(body.model || '');
  if (!ALLOWED_MODELS.has(model) && model !== VISION_MODEL) {
    return res.status(400).json({ error: { message: 'Unknown model.' } });
  }
  const paidAllowed = process.env.MOAI_ALLOW_PAID === '1';
  if (!paidAllowed && !/:free$/.test(model) && model !== VISION_MODEL) {
    return res.status(402).json({
      error: { message: 'The shared key only runs free models. Pick a model marked (free), or add your own OpenRouter key with the key button.' }
    });
  }

  const payload = {
    model,
    messages: body.messages.map(m => ({ role: m.role, content: m.content })),
    temperature: num(body.temperature, 0, 2, 0.7),
    top_p: num(body.top_p, 0, 1, 1),
    max_tokens: num(body.max_tokens, 1, MAX_TOKENS_CAP, MAX_TOKENS_CAP)
  };
  if (body.frequency_penalty != null) payload.frequency_penalty = num(body.frequency_penalty, -2, 2, 0);
  if (body.presence_penalty != null) payload.presence_penalty = num(body.presence_penalty, -2, 2, 0);

  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch (e) {
    return res.status(400).json({ error: { message: 'Bad request' } });
  }
  if (serialized.length > MAX_BODY_CHARS) {
    return res.status(413).json({
      error: { message: 'That request is too large for the shared key (image too big). Add your own key or send a smaller image.' }
    });
  }

  const sendJson = (status, text, provider) => {
    res.status(status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-MoAI-Provider', provider);
    return res.send(text);
  };

  const sendUpstream = () => fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + key,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://mo-ai-mocha.vercel.app',
      'X-Title': 'Mo AI'
    },
    body: serialized
  });

  let upstream;
  try {
    upstream = await sendUpstream();
  } catch (err) {
    // OpenRouter unreachable: the fallback is the only way to answer.
    const fallback = await callGroq(payload);
    if (fallback && fallback.ok) return sendJson(fallback.status, fallback.text, 'groq');
    return res.status(502).json({
      error: { message: 'Upstream request failed: ' + ((err && err.message) || 'unknown') }
    });
  }

  if (upstream.status === 429 || upstream.status >= 500) {
    // Rate limit or upstream outage on the shared key: answer from Groq.
    const fallback = await callGroq(payload);
    if (fallback && fallback.ok) return sendJson(fallback.status, fallback.text, 'groq');

    if (upstream.status === 429) {
      // No usable fallback. Free shared-key models have tight limits, so
      // retry once after a brief pause; never fan out or retry other
      // upstream errors.
      await new Promise(resolve => setTimeout(resolve, 3000));
      try {
        upstream = await sendUpstream();
      } catch (err) {
        return res.status(502).json({
          error: { message: 'Upstream request failed: ' + ((err && err.message) || 'unknown') }
        });
      }
      if (upstream.status === 429) {
        return res.status(429).json({
          error: {
            message: 'OpenRouter is still rate-limiting this request after one automatic retry. Wait about a minute, or choose another free model. / لسه OpenRouter محدد عدد الطلبات بعد إعادة المحاولة. استنى دقيقة أو اختار موديل مجاني تاني.'
          }
        });
      }
    }
  }

  const text = await upstream.text();
  return sendJson(upstream.status, text, 'openrouter');
};
