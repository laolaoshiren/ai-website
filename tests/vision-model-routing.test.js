const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

function pngBase64(width = 1024, height = 768, payloadSize = 40000) {
  const buffer = Buffer.alloc(payloadSize, 23);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 4, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8;
  buffer[25] = 2;
  buffer[26] = 0;
  buffer[27] = 0;
  buffer[28] = 0;
  return buffer.toString('base64');
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPngDataUrl(dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const buffer = Buffer.from(dataUrl.split(',')[1], 'base64');
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = buffer.readUInt32BE(offset + 8 + length);
    assert.equal(crc32(Buffer.concat([type, data])), expectedCrc);
    const name = type.toString('ascii');
    if (name === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    }
    if (name === 'IDAT') idat.push(data);
    offset += 12 + length;
    if (name === 'IEND') break;
  }

  const pixels = zlib.inflateSync(Buffer.concat(idat));
  return { width, height, pixels };
}

test('detects and marks multimodal models on a text AI provider', async () => {
  const { testProviderVisionCapabilities } = require('../ai/client');
  const calls = [];

  const result = await testProviderVisionCapabilities(
    {
      id: 9,
      name: 'Mixed Text AI',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-demo',
      model: 'text-only, vision-model',
      enabled: true,
    },
    {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        const probe = inspectPngDataUrl(body.messages[0].content[1].image_url.url);
        assert.ok(probe.width >= 32);
        assert.ok(probe.height >= 32);
        assert.ok(probe.pixels.length > 0);
        if (body.model === 'vision-model') {
          return {
            ok: true,
            json: async () => ({ choices: [{ message: { content: '{"vision":true,"color":"red"}' } }] }),
          };
        }
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"vision":false,"color":"unknown"}' } }] }),
        };
      },
    },
  );

  assert.deepEqual(calls.map(call => call.body.model), ['text-only', 'vision-model']);
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.deepEqual(result.visionModels, ['vision-model']);
  assert.equal(result.results['text-only'].supported, false);
  assert.equal(result.results['vision-model'].supported, true);
});

test('vision scan stops rotating keys after a model conclusively rejects image input', async () => {
  const { testProviderVisionCapabilities } = require('../ai/client');
  const calls = [];

  const result = await testProviderVisionCapabilities(
    {
      id: 12,
      name: 'Mixed Gateway',
      base_url: 'https://api.example.com/v1',
      api_key: 'key-one,key-two',
      model: 'text-only,next-model',
      enabled: true,
    },
    {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ model: body.model, authorization: init.headers.Authorization });
        if (body.model === 'text-only') {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: { message: 'Model does not support image input', param: 'image_url' } }),
          };
        }
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"vision":false,"color":"unknown"}' } }] }),
        };
      },
    },
  );

  assert.deepEqual(calls.map(call => call.model), ['text-only', 'next-model']);
  assert.equal(result.results['text-only'].supported, false);
  assert.equal(result.results['text-only'].error_type, 'unsupported');
});

test('vision scan still rotates keys after a generic key-scoped 400 response', async () => {
  const { testProviderVisionCapabilities } = require('../ai/client');
  const calls = [];
  const result = await testProviderVisionCapabilities(
    {
      id: 13,
      name: 'Key Rotation Gateway',
      base_url: 'https://api.example.com/v1',
      api_key: 'limited-key,healthy-key',
      model: 'vision-model',
      enabled: true,
    },
    {
      fetchImpl: async (url, init) => {
        calls.push(init.headers.Authorization);
        if (init.headers.Authorization === 'Bearer limited-key') {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: { message: 'Project balance is insufficient' } }),
          };
        }
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"vision":true,"color":"red"}' } }] }),
        };
      },
    },
  );

  assert.deepEqual(calls, ['Bearer limited-key', 'Bearer healthy-key']);
  assert.equal(result.results['vision-model'].supported, true);
});

test('vision capability cache is refreshed only when the probe version is stale', async () => {
  const { ensureVisionProviderCapabilities, VISION_PROBE_VERSION } = require('../ai/client');
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"vision":true,"color":"red"}' } }] }),
    };
  };
  const fresh = {
    id: 0,
    name: 'Fresh Cache',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'vision-model',
    enabled: true,
    vision_models: 'vision-model',
    vision_checked_at: new Date().toISOString(),
    vision_check_results: {
      'vision-model': { supported: true, probe_version: VISION_PROBE_VERSION, checked_at: new Date().toISOString() },
    },
  };

  await ensureVisionProviderCapabilities([fresh], { fetchImpl });
  assert.equal(calls, 0);

  const terminalRejection = {
    ...fresh,
    vision_models: '',
    vision_check_results: {
      'vision-model': {
        supported: false,
        probe_version: VISION_PROBE_VERSION,
        checked_at: new Date().toISOString(),
        error_type: 'request_rejected',
        terminal: true,
      },
    },
  };
  await ensureVisionProviderCapabilities([terminalRejection], { fetchImpl });
  assert.equal(calls, 0);

  const stale = {
    ...fresh,
    vision_check_results: {
      'vision-model': { supported: false, checked_at: new Date().toISOString() },
    },
  };
  await ensureVisionProviderCapabilities([stale], { fetchImpl });
  assert.equal(calls, 1);
  assert.equal(stale.vision_check_results['vision-model'].probe_version, VISION_PROBE_VERSION);
  assert.equal(stale.vision_check_results['vision-model'].supported, true);
});

test('vision refresh scans only stale models and preserves last-known-good support on transient failures', async () => {
  const { ensureVisionProviderCapabilities, VISION_PROBE_VERSION } = require('../ai/client');
  const calls = [];
  const now = new Date();
  const stale = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const provider = {
    id: 0,
    name: 'Incremental Vision Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'fresh-model,stale-model',
    enabled: true,
    vision_models: 'fresh-model,stale-model',
    vision_checked_at: stale,
    vision_check_results: {
      'fresh-model': { supported: true, probe_version: VISION_PROBE_VERSION, checked_at: now.toISOString(), error_type: null },
      'stale-model': { supported: true, probe_version: VISION_PROBE_VERSION, checked_at: stale, error_type: null },
    },
  };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    return {
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ error: { message: 'Service temporarily unavailable' } }),
    };
  };

  await ensureVisionProviderCapabilities([provider], { fetchImpl });
  assert.deepEqual(calls, ['stale-model']);
  assert.equal(provider.vision_check_results['fresh-model'].supported, true);
  assert.equal(provider.vision_check_results['stale-model'].supported, true);
  assert.equal(provider.vision_check_results['stale-model'].last_probe_error_type, 'server');
  assert.equal(provider.vision_models, 'fresh-model,stale-model');

  await ensureVisionProviderCapabilities([provider], { fetchImpl });
  assert.deepEqual(calls, ['stale-model']);
});

test('manual connection test force-checks vision even for a disabled provider', { concurrency: false }, async () => {
  const { testConnection } = require('../ai/client');
  const originalFetch = global.fetch;
  const calls = [];
  const provider = {
    id: 0,
    name: 'Disabled Vision Provider',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'vision-model',
    enabled: false,
    vision_models: '',
    vision_check_results: {},
  };
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (calls.length === 1) return {
      ok: true,
      json: async () => ({ model: 'vision-model', choices: [{ message: { content: '连接成功' } }] }),
    };
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"vision":true,"color":"red"}' } }] }),
    };
  };

  try {
    const result = await testConnection(provider);
    assert.equal(result.success, true);
    assert.deepEqual(result.vision.visionModels, ['vision-model']);
    assert.equal(calls.length, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('vision-capable provider candidates keep only marked multimodal models', () => {
  const { visionCapableProviderCandidates } = require('../ai/client');

  const candidates = visionCapableProviderCandidates([
    {
      id: 1,
      name: 'Mixed',
      enabled: true,
      model: 'text-only,vision-a,vision-b',
      vision_check_results: {
        'text-only': { supported: false },
        'vision-a': { supported: true },
        'vision-b': { supported: true },
      },
    },
    {
      id: 2,
      name: 'Unmarked',
      enabled: true,
      model: 'maybe-text',
    },
  ]);

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, 'Mixed');
  assert.equal(candidates[0].model, 'vision-a,vision-b');
});

test('semantic image review requires a vision-capable text AI model', async () => {
  const { reviewArticleImage } = require('../ai/article-image');
  const client = require('../ai/client');
  const original = client.callAIForJSON;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-review-'));
  const filePath = path.join(root, 'cover.png');
  fs.writeFileSync(filePath, Buffer.from(pngBase64(), 'base64'));

  client.callAIForJSON = async (messages, options) => {
    assert.equal(options.taskType, 'image_review');
    assert.equal(options.requireVision, true);
    assert.equal(options.moa, false);
    assert.equal(messages[1].content[1].type, 'image_url');
    return {
      data: { status: 'pass', score: 82, reason: 'basically relevant and coherent', issues: [] },
      provider: 'Vision Text AI',
      model: 'vision-model',
    };
  };

  try {
    const review = await reviewArticleImage({
      filePath,
      prompt: 'Warm bowl of miso ramen on a dinner table, no text, no logos.',
      article: { title: 'Winter miso ramen guide', summary: 'Food guide', category_name: 'Food' },
    });

    assert.equal(review.status, 'pass');
    assert.equal(review.semantic_score, 82);
    assert.equal(review.reviewer_provider, 'Vision Text AI');
    assert.equal(review.reviewer_model, 'vision-model');
  } finally {
    client.callAIForJSON = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('semantic image review carries creator model into reviewer routing', async () => {
  const { reviewArticleImage } = require('../ai/article-image');
  const client = require('../ai/client');
  const original = client.callAIForJSON;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-review-routing-'));
  const filePath = path.join(root, 'cover.png');
  fs.writeFileSync(filePath, Buffer.from(pngBase64(), 'base64'));
  let capturedOptions = null;

  client.callAIForJSON = async (messages, options) => {
    capturedOptions = options;
    return {
      data: { status: 'pass', score: 84, reason: 'usable and relevant', issues: [] },
      provider: 'Vision Text AI',
      model: 'gemini-2.5-pro',
    };
  };

  try {
    const review = await reviewArticleImage(
      {
        filePath,
        prompt: 'Fresh vegetables on a kitchen table, no text, no logos.',
        article: { title: 'Seasonal cooking notes', summary: 'Food guide', ai_model: 'gpt-4.1-mini' },
      },
      { creatorModel: 'gpt-4.1-mini' },
    );

    assert.equal(review.status, 'pass');
    assert.equal(review.reviewer_provider, 'Vision Text AI');
    assert.equal(review.reviewer_model, 'gemini-2.5-pro');
    assert.equal(capturedOptions.taskType, 'image_review');
    assert.equal(capturedOptions.requireVision, true);
    assert.equal(capturedOptions.reviewCapability, 'vision');
    assert.equal(capturedOptions.preferReviewerOverModel, 'gpt-4.1-mini');
  } finally {
    client.callAIForJSON = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
