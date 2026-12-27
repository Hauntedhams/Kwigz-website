const DEFAULT_BASE = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-image-2.6-sunburst';

function createOpenAIImageClient({ apiKey, base = DEFAULT_BASE, model = DEFAULT_MODEL, quality = 'medium', fetchImpl = fetch, timeoutMs = 180000 } = {}) {
  if (!apiKey) throw new Error('OpenAI is not configured on the server (set OPENAI_API_KEY).');
  base = base.replace(/\/+$/, '');

  async function generateImage({ prompt, images = [] }) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A prompt is required.');
    const references = images.filter((image) => image?.data && ['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)).slice(0, 16);
    const body = { model, prompt, size: '1440x592', quality, output_format: 'png', n: 1 };
    if (references.length) {
      body.images = references.map((image) => ({ image_url: `data:${image.mimeType};base64,${Buffer.isBuffer(image.data) ? image.data.toString('base64') : String(image.data)}` }));
      body.store = false;
    }
    let response;
    try {
      response = await fetchImpl(`${base}/images/${references.length ? 'edits' : 'generations'}`, {
        method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(error.name === 'TimeoutError' || error.name === 'AbortError' ? 'OpenAI image generation timed out.' : 'Could not reach OpenAI image generation.');
    }
    let result;
    try { result = await response.json(); } catch { throw new Error('OpenAI returned an invalid response.'); }
    if (!response.ok) {
      const error = result?.error || {};
      if (response.status === 401) throw new Error('OpenAI rejected the API key. Check OPENAI_API_KEY.');
      if (response.status === 429) throw new Error('OpenAI quota or rate limit reached. Check API billing and usage limits.');
      throw new Error(error.message || `OpenAI image generation failed (${response.status}).`);
    }
    const encoded = result?.data?.[0]?.b64_json;
    const buffer = typeof encoded === 'string' ? Buffer.from(encoded, 'base64') : Buffer.alloc(0);
    if (buffer.length < 8 || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('OpenAI returned no valid PNG image.');
    return { buffer, mimeType: 'image/png', model: result.model || model };
  }

  return { generateImage, model };
}

module.exports = { createOpenAIImageClient, DEFAULT_MODEL };