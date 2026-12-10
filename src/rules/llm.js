// Minimal LLM client: Google Gemini, or any OpenAI-compatible API (OpenAI, Groq, OpenRouter, a local
// server) chosen by environment variables. Uses Node's built-in fetch, so there is no SDK to install.
//
//   LLM_PROVIDER   gemini | openai        (default: gemini when GEMINI_API_KEY is set, else openai)
//   GEMINI_API_KEY (or GOOGLE_API_KEY)    LLM_API_KEY (or OPENAI_API_KEY) for the OpenAI-compatible API
//   LLM_MODEL      model name             LLM_BASE_URL base URL of the OpenAI-compatible API
//
// Only JSON answers are asked for, with temperature 0. Rate limits and server errors are retried
// with a pause; a rejected key or a bad request is not.

export function llmSettings(env = process.env) {
  // Also accepts the providers' own variable names (GOOGLE_API_KEY, OPENAI_API_KEY), so a reviewer's
  // existing key works without renaming it.
  const geminiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  const openaiKey = env.LLM_API_KEY || env.OPENAI_API_KEY;
  const provider = (env.LLM_PROVIDER || (geminiKey ? 'gemini' : openaiKey ? 'openai' : '')).toLowerCase();
  if (provider === 'gemini') {
    return { provider, apiKey: geminiKey || env.LLM_API_KEY || '', model: env.LLM_MODEL || 'gemini-3.5-flash' };
  }
  if (provider === 'openai') {
    return { provider, apiKey: openaiKey || '', model: env.LLM_MODEL || 'gpt-4o-mini', baseUrl: (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '') };
  }
  return { provider: '', apiKey: '', model: '' };
}

export class LlmError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Take the JSON object out of a model answer (tolerates ```json fences or text around it). */
export function parseJsonAnswer(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(s.slice(start, end + 1));
  throw new LlmError('The model did not return JSON');
}

/**
 * Create a client. `messages` is [{role:'user'|'assistant', content}], `system` a string.
 * Returns the raw answer text.
 */
export function createLlm(settings = llmSettings(), { fetchImpl = globalThis.fetch, timeoutMs = 120_000, retries = 3, log = () => {} } = {}) {
  if (!settings.provider) throw new LlmError('No LLM configured. Set GEMINI_API_KEY (or LLM_PROVIDER=openai with LLM_API_KEY) in .env.');
  if (!settings.apiKey) throw new LlmError(`No API key for ${settings.provider}. Set ${settings.provider === 'gemini' ? 'GEMINI_API_KEY' : 'LLM_API_KEY'} in .env.`);

  const request = (system, messages) => {
    if (settings.provider === 'gemini') {
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 32768 },
        },
        read: (j) => {
          const c = j?.candidates?.[0];
          const text = (c?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
          if (!text) throw new LlmError(`Gemini returned no text (finishReason: ${c?.finishReason ?? j?.promptFeedback?.blockReason ?? 'unknown'})`);
          if (c?.finishReason === 'MAX_TOKENS') throw new LlmError('Gemini stopped early (MAX_TOKENS): the rules file may be too long');
          return text;
        },
      };
    }
    return {
      url: `${settings.baseUrl}/chat/completions`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
      body: { model: settings.model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, ...messages] },
      read: (j) => {
        const text = j?.choices?.[0]?.message?.content;
        if (!text) throw new LlmError('The model returned no text');
        return text;
      },
    };
  };

  return {
    settings: { provider: settings.provider, model: settings.model },
    async complete(system, messages) {
      const req = request(system, messages);
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        let res;
        try {
          res = await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
          lastErr = new LlmError(`Cannot reach ${settings.provider}: ${err.message}`);
          log(`  LLM call failed (${lastErr.message}); retrying`);
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        const raw = await res.text();
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON */ }
        if (res.ok) return req.read(json);
        const msg = json?.error?.message ?? raw.slice(0, 200);
        if (res.status === 429 || res.status >= 500) {
          lastErr = new LlmError(`${settings.provider} ${res.status}: ${msg}`);
          const wait = Number(res.headers?.get?.('retry-after')) * 1000 || 2000 * 2 ** attempt;
          log(`  LLM busy (${res.status}); waiting ${Math.round(wait / 1000)}s`);
          await sleep(Math.min(wait, 30_000));
          continue;
        }
        if (res.status === 401 || res.status === 403) throw new LlmError(`${settings.provider} rejected the API key (${res.status}): ${msg}`);
        if (res.status === 404) throw new LlmError(`${settings.provider} has no model "${settings.model}" for this key: ${msg} Set LLM_MODEL in .env to a model your key can use.`);
        throw new LlmError(`${settings.provider} error ${res.status}: ${msg}`);
      }
      throw lastErr ?? new LlmError('LLM call failed');
    },
  };
}
