const test = require('node:test');
const assert = require('node:assert/strict');

function successResponse(model = 'model') {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model,
      choices: [{ message: { content: 'ok' } }],
      usage: { total_tokens: 3 },
    }),
  };
}

async function captureProviderBody(provider, options = {}) {
  const { callProvider } = require('../ai/client');
  const originalFetch = global.fetch;
  let captured;
  global.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return successResponse(provider.model);
  };
  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true, maxTokens: 512, ...options });
    return captured;
  } finally {
    global.fetch = originalFetch;
  }
}

test('GPT-5.6 chat requests use max reasoning effort and omit sampling parameters', { concurrency: false }, async () => {
  const captured = await captureProviderBody({
    id: 501,
    name: 'GPT Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-sol',
  }, { temperature: 0.2 });

  assert.equal(captured.body.reasoning_effort, 'max');
  assert.equal('temperature' in captured.body, false);
  assert.ok(captured.body.max_tokens > 512 || captured.body.max_completion_tokens > 512);
});

test('GPT-5.5 and older reasoning models receive their highest supported effort', { concurrency: false }, async () => {
  const gpt55 = await captureProviderBody({
    id: 502,
    name: 'GPT Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.5',
  });
  const o3 = await captureProviderBody({
    id: 503,
    name: 'GPT Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'o3',
  });
  const gpt52 = await captureProviderBody({
    id: 511,
    name: 'GPT Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.2',
  });

  assert.equal(gpt55.body.reasoning_effort, 'xhigh');
  assert.equal(gpt52.body.reasoning_effort, 'xhigh');
  assert.equal(o3.body.reasoning_effort, 'high');
});

test('Gemini and DeepSeek reasoning models use their provider-compatible highest settings', { concurrency: false }, async () => {
  const gemini = await captureProviderBody({
    id: 504,
    name: 'Google',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    api_key: 'key',
    model: 'gemini-3.5-flash',
  });
  const deepseek = await captureProviderBody({
    id: 505,
    name: 'DeepSeek Gateway',
    base_url: 'https://api.deepseek.com/v1',
    api_key: 'key',
    model: 'deepseek-v4-pro',
  });

  assert.equal(gemini.body.reasoning_effort, 'high');
  assert.deepEqual(deepseek.body.thinking, { type: 'enabled' });
  assert.equal(deepseek.body.reasoning_effort, 'max');
  assert.equal('temperature' in deepseek.body, false);
});

test('OpenRouter uses its normalized reasoning object and skips dynamic router models', { concurrency: false }, async () => {
  const reasoning = await captureProviderBody({
    id: 506,
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_key: 'key',
    model: 'openai/gpt-oss-120b:free',
  });
  const dynamic = await captureProviderBody({
    id: 507,
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_key: 'key',
    model: 'openrouter/free',
  });
  const qwen = await captureProviderBody({
    id: 512,
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_key: 'key',
    model: 'qwen/qwen3-72b',
  });
  const claude = await captureProviderBody({
    id: 513,
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_key: 'key',
    model: 'anthropic/claude-4.5-sonnet',
  });

  assert.deepEqual(reasoning.body.reasoning, { effort: 'max' });
  assert.equal('reasoning_effort' in reasoning.body, false);
  assert.equal('reasoning' in dynamic.body, false);
  assert.equal('reasoning_effort' in dynamic.body, false);
  assert.equal(dynamic.body.temperature, 0.7);
  assert.deepEqual(qwen.body.reasoning, { effort: 'max' });
  assert.deepEqual(claude.body.reasoning, { effort: 'max' });
});

test('DeepSeek retries provider dialects and keeps explicit high ahead of thinking-only fallback', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const originalFetch = global.fetch;
  const attempts = [];
  const provider = {
    id: 514,
    name: 'DeepSeek Compatible',
    base_url: 'https://api.deepseek.com/v1',
    api_key: 'key',
    model: 'deepseek-v4-high-fallback',
  };
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    attempts.push({ effort: body.reasoning_effort || 'none', thinking: !!body.thinking });
    if (body.reasoning_effort === 'max') {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unsupported value max for reasoning_effort', param: 'reasoning_effort' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true });
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(attempts, [
    { effort: 'max', thinking: true },
    { effort: 'max', thinking: false },
    { effort: 'high', thinking: true },
  ]);
});

test('DeepSeek can fall back to thinking-only when the gateway rejects reasoning_effort fields', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const originalFetch = global.fetch;
  const attempts = [];
  const provider = {
    id: 515,
    name: 'DeepSeek Thinking Gateway',
    base_url: 'https://api.deepseek.com/v1',
    api_key: 'key',
    model: 'deepseek-v4-thinking-only',
  };
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    attempts.push({ effort: body.reasoning_effort || 'none', thinking: !!body.thinking });
    if (body.reasoning_effort) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unknown parameter reasoning_effort', param: 'reasoning_effort' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true });
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(attempts, [
    { effort: 'max', thinking: true },
    { effort: 'max', thinking: false },
    { effort: 'none', thinking: true },
  ]);
});

test('ordinary non-reasoning models retain the legacy request shape', { concurrency: false }, async () => {
  const captured = await captureProviderBody({
    id: 508,
    name: 'Plain Text',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-4.1-mini',
  }, { temperature: 0.25 });

  assert.equal('reasoning_effort' in captured.body, false);
  assert.equal('reasoning' in captured.body, false);
  assert.equal('thinking' in captured.body, false);
  assert.equal(captured.body.temperature, 0.25);
  assert.equal(captured.body.max_tokens, 512);
});

test('lightweight health calls keep a reasoning-safe request shape without enabling effort', { concurrency: false }, async () => {
  const captured = await captureProviderBody({
    id: 516,
    name: 'GPT Health Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-health-shape',
  }, { reasoning: false, maxTokens: 5 });

  assert.equal('reasoning_effort' in captured.body, false);
  assert.equal('temperature' in captured.body, false);
  assert.equal(captured.body.max_tokens, 5);
});

test('reasoning effort falls back internally and caches the highest accepted level', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const provider = {
    id: 509,
    name: 'Adaptive GPT Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-adaptive-test',
  };
  const originalFetch = global.fetch;
  const efforts = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    efforts.push(body.reasoning_effort || 'none');
    if (body.reasoning_effort === 'max') {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unsupported value max for reasoning_effort', param: 'reasoning_effort' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true });
    await callProvider(provider, [{ role: 'user', content: 'hi again' }], { first: true });
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(efforts, ['max', 'xhigh', 'xhigh']);
});

test('unsupported reasoning parameters fall back to a plain request and remain cached', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const provider = {
    id: 510,
    name: 'Legacy Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-legacy-test',
  };
  const originalFetch = global.fetch;
  const attempts = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    attempts.push(body.reasoning_effort || 'none');
    if (body.reasoning_effort) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unknown parameter reasoning_effort', param: 'reasoning_effort' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true });
    const checkedAt = provider.reasoning_check_results[provider.model].checked_at;
    await callProvider(provider, [{ role: 'user', content: 'hi again' }], { first: true });
    assert.equal(provider.reasoning_check_results[provider.model].checked_at, checkedAt);
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(attempts, ['max', 'none', 'none']);
});

test('plain fallback tries max_completion_tokens without temperature for reasoning-only model shapes', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const provider = {
    id: 517,
    name: 'Strict Reasoning Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-strict-shape',
  };
  const originalFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.reasoning_effort) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unknown parameter reasoning_effort', param: 'reasoning_effort' } }),
      };
    }
    if ('max_tokens' in body) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Unknown parameter max_tokens', param: 'max_tokens' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true });
    await callProvider(provider, [{ role: 'user', content: 'hi again' }], { first: true });
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(bodies.length, 4);
  assert.equal(bodies[0].reasoning_effort, 'max');
  assert.equal('temperature' in bodies[1], false);
  assert.equal('max_tokens' in bodies[1], true);
  assert.equal('max_completion_tokens' in bodies[2], true);
  assert.equal('max_completion_tokens' in bodies[3], true);
});

test('cached compact reasoning budgets do not inflate later lightweight probes', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const provider = {
    id: 518,
    name: 'Limited Reasoning Gateway',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'gpt-5.6-limited-budget',
  };
  const originalFetch = global.fetch;
  const limits = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    limits.push(body.max_tokens);
    if (body.max_tokens > 4096) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'max_tokens exceeds maximum 4096', param: 'max_tokens' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'long task' }], { first: true, maxTokens: 4096 });
    await callProvider(provider, [{ role: 'user', content: 'probe' }], {
      first: true,
      maxTokens: 80,
      reasoningBudgetTokens: 2048,
    });
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(limits, [16384, 4096, 2048]);
});

test('Anthropic thinking budget errors retry with the requested completion budget', { concurrency: false }, async () => {
  const { callProvider } = require('../ai/client');
  const provider = {
    id: 519,
    name: 'Anthropic Compatible',
    base_url: 'https://api.example.com/v1',
    api_key: 'key',
    model: 'claude-4.5-sonnet',
  };
  const originalFetch = global.fetch;
  const budgets = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    budgets.push(body.thinking?.budget_tokens || 0);
    if ((body.thinking?.budget_tokens || 0) > 4096) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'thinking.budget_tokens must be at most 4096' } }),
      };
    }
    return successResponse(provider.model);
  };

  try {
    await callProvider(provider, [{ role: 'user', content: 'hi' }], { first: true, maxTokens: 3072 });
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(budgets, [12288, 2304]);
});
