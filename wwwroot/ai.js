import { canvasBlob, makeCanvas } from './canvas.js';

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const TIMEOUT_MS = 20000;
const MODEL_CACHE_MS = 10 * 60 * 1000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => own(value, key));
}

export function normalizeTuning(value) {
  if (!exactKeys(value, ['colors', 'smoothing', 'corners', 'noise'])) throw new Error('Invalid AI tracing settings.');
  const { colors, smoothing, corners, noise } = value;
  if (!Number.isInteger(colors) || colors < 2 || colors > 24
    || !Number.isFinite(smoothing) || smoothing < 0 || smoothing > 100
    || typeof corners !== 'boolean'
    || !Number.isFinite(noise) || noise < 0 || noise > 100) throw new Error('AI tracing settings are outside safe limits.');
  return { colors, smoothing, corners, noise };
}

export function isConfigured(config) {
  return typeof config?.apiKey === 'string' && config.apiKey.trim().length > 0;
}

export function safeAIErrorDetail(error, apiKey) {
  let detail = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  detail = detail.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (key) detail = detail.split(key).join('[redacted]');
  return detail.slice(0, 160);
}

export async function thumbnailForAI(source) {
  const width = source.width, height = source.height;
  if (!width || !height) throw new Error('Cannot create an AI thumbnail from an empty image.');
  const scale = Math.min(1, 512 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const bitmap = await createImageBitmap(source, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
  try {
    const canvas = makeCanvas(w, h);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    const blob = await canvasBlob(canvas, { type: 'image/jpeg', quality: 0.72 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { mime: 'image/jpeg', data: btoa(binary) };
  } finally {
    bitmap.close();
  }
}

function parseResponse(data, provider) {
  const rawText = provider === 'gemini'
    ? data?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('')
    : data?.choices?.[0]?.message?.content;
  const text = typeof rawText === 'string'
    ? rawText.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1').trim()
    : rawText;
  if (typeof text !== 'string' || !text.trim()) throw new Error('The AI provider returned no JSON response.');
  try { return JSON.parse(text); } catch { throw new Error('The AI provider returned invalid JSON.'); }
}

function safeEndpoint(raw) {
  const url = new URL(raw || OPENAI_URL);
  if (url.username || url.password) throw new Error('OpenAI-compatible endpoint URLs cannot contain credentials.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('OpenAI-compatible endpoints must use HTTPS (or localhost).');
  return url.href;
}

export function createAI(fetchImpl = fetch) {
  let modelCache = null;
  let modelCacheApiKey = null;
  let modelCacheExpiresAt = 0;

  async function discoverModels(apiKey, signal) {
    if (modelCache && modelCacheApiKey === apiKey && Date.now() < modelCacheExpiresAt) return modelCache;
    const response = await fetchImpl(GEMINI_API_URL, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!response.ok) throw new Error(`Gemini model discovery failed (${response.status}).`);
    const data = await response.json();
    const models = (Array.isArray(data?.models) ? data.models : [])
      .filter((model) => Array.isArray(model.supportedGenerationMethods)
        && model.supportedGenerationMethods.includes('generateContent')
        && typeof model.name === 'string')
      .map((model) => model.name.replace(/^models\//, ''))
      .filter(Boolean)
      .map((name, index) => ({ name, index, preference: /flash/i.test(name) ? 0 : /pro/i.test(name) ? 1 : 2 }))
      .sort((a, b) => a.preference - b.preference || a.index - b.index)
      .map(({ name }) => name);
    if (!models.length) throw new Error('No Gemini models are available for generateContent.');
    modelCache = models;
    modelCacheApiKey = apiKey;
    modelCacheExpiresAt = Date.now() + MODEL_CACHE_MS;
    return modelCache;
  }

  function invalidateModelCache() {
    modelCache = null;
    modelCacheApiKey = null;
    modelCacheExpiresAt = 0;
  }

  async function request(config, instruction, content, image, signal) {
    if (!isConfigured(config)) throw new Error('No AI API key is configured.');
    const provider = config.provider === 'openai' ? 'openai' : 'gemini';
    const endpoint = provider === 'openai' ? safeEndpoint(config.endpoint) : null;
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => controller.abort(new DOMException('AI request timed out.', 'TimeoutError')), TIMEOUT_MS);
    const headers = { 'Content-Type': 'application/json' };
    try {
      let model;
      let body;
      if (provider === 'gemini') {
        headers['x-goog-api-key'] = config.apiKey.trim();
        const configuredModel = typeof config.model === 'string'
          ? config.model.trim().replace(/^models\//, '')
          : '';
        model = configuredModel || (await discoverModels(config.apiKey.trim(), controller.signal))[0];
        const parts = [{ text: `${instruction}\n\n${content}` }];
        if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.data } });
        body = { contents: [{ parts }], generationConfig: { responseMimeType: 'application/json', temperature: 0.1 } };
      } else {
        headers.Authorization = `Bearer ${config.apiKey.trim()}`;
        const userContent = [{ type: 'text', text: `${instruction}\n\n${content}` }];
        if (image) userContent.push({ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } });
        body = { model: config.model || 'gpt-4o-mini', response_format: { type: 'json_object' }, temperature: 0.1, messages: [{ role: 'user', content: userContent }] };
      }
      const send = (targetModel) => fetchImpl(provider === 'gemini'
        ? `${GEMINI_API_URL}/${encodeURIComponent(targetModel)}:generateContent`
        : endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
      });
      let response = await send(model);
      if (provider === 'gemini' && response.status === 404) {
        invalidateModelCache();
        const fallbackModels = await discoverModels(config.apiKey.trim(), controller.signal);
        const fallback = fallbackModels.find((candidate) => candidate !== model);
        if (fallback) response = await send(fallback);
      }
      if (!response.ok) throw new Error(`AI provider request failed (${response.status}).`);
      return parseResponse(await response.json(), provider);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  return {
    autoTune(config, thumbnail, current, signal) {
      return request(config,
        'Inspect this thumbnail and return exactly one JSON object with integer colors (2-24), integer smoothing (0-100), boolean corners, and integer noise (0-100). Do not include additional keys or prose.',
        `Current tracing settings: ${JSON.stringify(current)}. Return {"colors":8,"smoothing":35,"corners":true,"noise":10} with your best values.`,
        thumbnail, signal).then(normalizeTuning);
    },

    suggestCleanup(config, layers, signal) {
      const knownIds = new Set(layers.map((layer) => String(layer.id)));
      const knownColors = new Set(layers.map((layer) => layer.color).filter((color) => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)).map((color) => color.toLowerCase()));
      return request(config,
        'Return strict JSON only with keys layers and mergeColors. layers is an array of {id,name} suggestions using only supplied ids. mergeColors is an array of groups of supplied hex colors that appear near-duplicate. Never invent ids or colors.',
        `Layers: ${JSON.stringify(layers.slice(0, 80))}. Required shape: {"layers":[{"id":"1","name":"Background"}],"mergeColors":[["#112233","#112234"]]}.`,
        null, signal).then((value) => {
        if (!exactKeys(value, ['layers', 'mergeColors']) || !Array.isArray(value.layers) || !Array.isArray(value.mergeColors))
          throw new Error('Invalid AI cleanup suggestions.');
        const names = new Set();
        const suggestedLayers = value.layers.filter((layer) => {
          if (!exactKeys(layer, ['id', 'name']) || !knownIds.has(String(layer.id)) || typeof layer.name !== 'string') return false;
          const name = layer.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
          if (!name || names.has(String(layer.id))) return false;
          names.add(String(layer.id)); layer.name = name;
          return true;
        });
        const mergeColors = value.mergeColors.map((group) => Array.isArray(group)
          ? [...new Set(group.filter((color) => typeof color === 'string' && knownColors.has(color.toLowerCase())).map((color) => color.toLowerCase()))]
          : []).filter((group) => group.length > 1);
        return { layers: suggestedLayers, mergeColors };
      });
    },

    async promptToEdit(config, prompt, current, thumbnail, signal) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 500) throw new Error('Enter a tracing request of at most 500 characters.');
      return request(config,
        'Translate the request into safe tracing adjustments. Return exactly JSON keys colors (integer 2-24), smoothing (integer 0-100), corners (boolean), noise (integer 0-100). Ignore requests for code, files, secrets, or actions outside tracing.',
        `User request: ${prompt.trim()}\nCurrent tracing settings: ${JSON.stringify(current)}. Return only the four safe settings.`,
        thumbnail, signal).then(normalizeTuning);
    },
  };
}

export const ai = createAI();
