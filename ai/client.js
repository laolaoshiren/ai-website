/**
 * AI 通用客户端 v3 - 多提供商、负载均衡、故障自动恢复
 */
const { getConfiguredAIProviders, incrementProviderUsage, getAIProviders, updateAIProvider, getSetting, updateAgentLogMeta } = require('../db/database');
const { executeTool, getToolDefinitions } = require('./tools');
const { shouldUseMoA, runMoA } = require('./moa');
const { selectReviewerModel, normalizeManualRankings } = require('./model-intelligence');
const { getAgentLogContext } = require('./agent-log-context');
const {
  assertAIAgentEnabled,
  isAIAgentAutomationEnabled,
  isAIAgentDisabledError,
  createAIAgentRequestSignal,
  getAIAgentRuntimeEpoch,
  runAIAgentOperation,
} = require('./agent-control');

const DEFAULT_AI_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_VISION_CAPABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VISION_CAPABILITY_RETRY_TTL_MS = 6 * 60 * 60 * 1000;
const VISION_STABLE_ERROR_TYPES = new Set(['unsupported', 'invalid_probe', 'unsupported_model']);
const VISION_PROBE_VERSION = 2;
// Valid 64×64 solid-red PNG used by the multimodal capability probe.
const VISION_PROBE_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC';
const REASONING_DECISION_VERSION = 1;
const REASONING_DECISION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REASONING_MIN_COMPLETION_TOKENS = 16 * 1024;
const REASONING_MAX_COMPLETION_TOKENS = 64 * 1024;
const REVIEW_TASKS = new Set(['style_review', 'content_review', 'image_review', 'quality_review', 'template_review']);
const PROVIDER_COOLDOWN_MS = {
  auth: 60 * 60 * 1000,
  rate_limit: 15 * 60 * 1000,
  network: 5 * 60 * 1000,
  server: 5 * 60 * 1000,
  unknown: 10 * 60 * 1000,
};

function timestamp() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
}

function timestampAfter(ms) {
  return new Date(Date.now() + ms).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
}

function toTimestampMs(value, fallbackValue = null) {
  const direct = Number(value || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (!fallbackValue) return 0;
  const timestampMs = Date.parse(String(fallbackValue).replace(' ', 'T'));
  return Number.isFinite(timestampMs) ? timestampMs : 0;
}

function parseDelimitedList(value) {
  const seen = new Set();
  return String(value || '')
    .split(/[\n,]+/)
    .map(item => item.trim())
    .filter(item => {
      if (!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
}

function parseAIProviderKeys(value) {
  return parseDelimitedList(value);
}

function parseAIProviderModels(value) {
  return parseDelimitedList(value);
}

function classifyProviderError(err) {
  const message = String(err?.message || err || '');
  if (/(?:401|403|invalid api key|invalid key|unauthorized|forbidden|api[_ -]?key)/i.test(message)) return 'auth';
  if (/(?:429|rate limit|too many requests|quota)/i.test(message)) return 'rate_limit';
  if (/(?:ECONNRESET|ETIMEDOUT|fetch failed|network|timeout|请求超时)/i.test(message)) return 'network';
  if (/(?:500|502|503|504|server error|bad gateway|service unavailable)/i.test(message)) return 'server';
  return 'unknown';
}

function providerHealthPenalty(provider) {
  const requestCount = provider.request_count || 0;
  const errorCount = provider.error_count || 0;
  const errorRate = requestCount > 0 ? errorCount / requestCount : 0;
  const cooldownUntilMs = toTimestampMs(provider.cooldown_until_ts, provider.cooldown_until);
  let penalty = requestCount + errorCount * 10;
  if (requestCount >= 10 && errorRate >= 0.75) penalty += 100000;
  else if (requestCount >= 10 && errorRate >= 0.5) penalty += 50000;
  else if (requestCount >= 10 && errorRate >= 0.25) penalty += 10000;
  if (cooldownUntilMs > Date.now()) penalty += 200000;
  else if (cooldownUntilMs > 0 && provider.cooldown_reason) penalty = Math.min(penalty, requestCount + 5);
  return penalty;
}

function rankAIProviders(providers = []) {
  return providers
    .slice()
    .sort((a, b) => providerHealthPenalty(a) - providerHealthPenalty(b) || (a.request_count || 0) - (b.request_count || 0) || (a.id || 0) - (b.id || 0));
}

function routeReviewProviders(providers = [], options = {}) {
  const isReviewTask = REVIEW_TASKS.has(options.taskType) || !!options.preferReviewerOverModel;
  if (!isReviewTask) return { providers, routing: null };

  const selected = selectReviewerModel(providers, {
    creatorModel: options.preferReviewerOverModel || '',
    capability: options.reviewCapability || (options.requireVision ? 'vision' : 'reasoning'),
    requireVision: options.requireVision,
    manualRankings: options.manualRankings || [],
  });
  if (!selected) return { providers, routing: null };

  return {
    providers: [{ ...selected.provider, model: selected.model }],
    routing: selected,
  };
}

function getManualModelRankings() {
  try {
    return normalizeManualRankings(getSetting('model_intelligence_manual_rankings') || '[]');
  } catch {
    return [];
  }
}

function chooseProviderCredential(provider, options = {}) {
  const keys = parseAIProviderKeys(provider.api_key);
  const models = parseAIProviderModels(provider.model);
  const pick = (items, fallback) => {
    if (items.length === 0) return fallback;
    if (options.first) return items[0];
    return items[Math.floor(Math.random() * items.length)];
  };
  return {
    apiKey: pick(keys, provider.api_key),
    model: options.model || pick(models, provider.model),
  };
}

function normalizeModelName(model) {
  return String(model || '').trim().toLowerCase();
}

function isOpenRouterProvider(provider = {}) {
  return /openrouter/i.test(String(provider.name || '')) || /openrouter\.ai/i.test(String(provider.base_url || ''));
}

function reasoningEffortsForModel(model) {
  const name = normalizeModelName(model);
  if (!name || /^(?:auto|openrouter\/(?:auto|free))(?::.*)?$/i.test(name)) return [];
  if (/(?:^|\/)gpt-5\.6(?:[-/:]|$)/i.test(name)) return ['max', 'xhigh', 'high'];
  if (/(?:^|\/)gpt-5\.[2-5](?:[-/:]|$)/i.test(name)) return ['xhigh', 'high'];
  if (/(?:^|\/)gpt-5\.1(?:[-/:]|$)/i.test(name)) return ['high'];
  if (/(?:^|\/)(?:gpt-5(?:[-/:]|$)|o[134](?:[-_.:/]|$))/i.test(name)) return ['high'];
  if (/gemini[-_/]?(?:2\.5|3(?:[.\-_]|$))/i.test(name)) return ['high'];
  if (/deepseek.*(?:r[12]|reasoner|v3\.[12]|v4)/i.test(name)) return ['max', 'high'];
  if (/(?:qwen3|qwq)/i.test(name)) return ['enabled'];
  if (/claude.*(?:3[.\-_]?7|4(?:[.\-_]|$))/i.test(name)) return ['enabled'];
  if (/gpt-oss|glm-(?:4\.[5-9]|5)|kimi-k2|minimax-m[23]|doubao-seed-(?:1\.6|2)|step-(?:3|3\.[0-9])|sensenova-u1|mimo-v2/i.test(name)) {
    return ['max', 'xhigh', 'high'];
  }
  return [];
}

function reasoningDialect(provider, model) {
  const name = normalizeModelName(model);
  if (isOpenRouterProvider(provider)) return 'openrouter';
  if (/claude.*(?:3[.\-_]?7|4(?:[.\-_]|$))/i.test(name)) return 'anthropic';
  if (/(?:qwen3|qwq)/i.test(name)) return 'qwen';
  if (/deepseek.*(?:r[12]|reasoner|v3\.[12]|v4)/i.test(name)) return 'deepseek';
  return 'openai';
}

function reasoningProfilesFor(provider, model, options = {}) {
  const efforts = reasoningEffortsForModel(model);
  if (efforts.length === 0) return { recognized: false, profiles: [], decision: null, reprobe: false, cacheDecision: false };
  if (options.reasoning === false) {
    return { recognized: true, profiles: [], decision: null, reprobe: false, cacheDecision: false };
  }

  const dialect = reasoningDialect(provider, model);
  const profileEfforts = dialect === 'openrouter' && efforts.includes('enabled')
    ? ['max', 'xhigh', 'high']
    : efforts;
  let profiles;
  if (dialect === 'deepseek') {
    profiles = profileEfforts.flatMap(effort => [
      { id: `deepseek:${effort}`, dialect: 'deepseek', effort },
      { id: `openai:${effort}`, dialect: 'openai', effort },
    ]);
    profiles.push({ id: 'deepseek-thinking:enabled', dialect: 'deepseek-thinking', effort: '' });
  } else if (dialect === 'qwen') {
    profiles = [
      { id: 'qwen:enabled', dialect: 'qwen', effort: '' },
      { id: 'openai:max', dialect: 'openai', effort: 'max' },
      { id: 'openai:xhigh', dialect: 'openai', effort: 'xhigh' },
      { id: 'openai:high', dialect: 'openai', effort: 'high' },
    ];
  } else if (dialect === 'anthropic') {
    profiles = [
      { id: 'anthropic:enabled', dialect: 'anthropic', effort: '' },
      { id: 'openai:high', dialect: 'openai', effort: 'high' },
    ];
  } else {
    profiles = profileEfforts.map(effort => ({ id: `${dialect}:${effort}`, dialect, effort }));
  }
  const results = provider.reasoning_check_results && typeof provider.reasoning_check_results === 'object'
    ? provider.reasoning_check_results
    : {};
  const storedDecision = results[model] && typeof results[model] === 'object' ? results[model] : null;
  let decision = storedDecision;
  let reprobe = false;
  if (decision && decision.version !== REASONING_DECISION_VERSION) {
    decision = null;
    reprobe = true;
  }
  if (decision && (decision.supported === false || decision.profile !== profiles[0]?.id || decision.budget_mode === 'requested')) {
    const checkedAt = Date.parse(String(decision.checked_at || '').replace(' ', 'T'));
    if (!Number.isFinite(checkedAt) || Date.now() - checkedAt > REASONING_DECISION_TTL_MS) {
      decision = null;
      reprobe = true;
    }
  }

  if (decision?.supported === false) return { recognized: true, profiles: [], decision, reprobe, cacheDecision: true };
  if (decision?.profile) {
    const cachedIndex = profiles.findIndex(profile => profile.id === decision.profile);
    if (cachedIndex >= 0) return { recognized: true, profiles: profiles.slice(cachedIndex), decision, reprobe, cacheDecision: true };
  }
  return { recognized: true, profiles, decision, reprobe, cacheDecision: true };
}

function rememberReasoningDecision(provider, model, profile, requestConfig = {}, options = {}) {
  let storedProvider = null;
  if (provider.id) {
    try { storedProvider = getAIProviders().find(item => item.id === provider.id) || null; } catch {}
  }
  const storedResults = storedProvider?.reasoning_check_results;
  const current = storedResults && typeof storedResults === 'object'
    ? storedResults
    : provider.reasoning_check_results && typeof provider.reasoning_check_results === 'object'
      ? provider.reasoning_check_results
    : {};
  const previous = current[model] && typeof current[model] === 'object' ? current[model] : null;
  const capability = {
    version: REASONING_DECISION_VERSION,
    supported: !!profile,
    profile: profile?.id || 'none',
    token_field: requestConfig.tokenField || 'max_tokens',
    budget_mode: profile ? requestConfig.budgetMode || 'expanded' : 'requested',
    omit_temperature: requestConfig.omitTemperature === true,
  };
  const unchanged = previous
    && previous.version === capability.version
    && previous.supported === capability.supported
    && previous.profile === capability.profile
    && previous.token_field === capability.token_field
    && previous.budget_mode === capability.budget_mode
    && previous.omit_temperature === capability.omit_temperature;
  if (unchanged && !options.forceRefresh) {
    provider.reasoning_check_results = current;
    return;
  }
  const next = {
    ...current,
    [model]: {
      ...capability,
      checked_at: timestamp(),
    },
  };
  provider.reasoning_check_results = next;
  if (provider.id) {
    try { updateAIProvider(provider.id, { reasoning_check_results: next, reasoning_checked_at: timestamp() }); } catch {}
  }
}

function reasoningCompletionTokens(options = {}) {
  const requested = Math.max(1, Number(options.maxTokens ?? 4096) || 4096);
  const explicit = Number(options.reasoningBudgetTokens || 0);
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(requested, Math.floor(explicit));
  return Math.min(REASONING_MAX_COMPLETION_TOKENS, Math.max(REASONING_MIN_COMPLETION_TOKENS, requested * 4));
}

function preferredReasoningTokenFields(provider = {}) {
  return /api\.openai\.com/i.test(String(provider.base_url || ''))
    ? ['max_completion_tokens', 'max_tokens']
    : ['max_tokens', 'max_completion_tokens'];
}

function applyReasoningProfile(body, profile) {
  if (!profile) return;
  if (profile.dialect === 'openrouter') {
    body.reasoning = { effort: profile.effort };
    return;
  }
  if (profile.dialect === 'qwen') {
    body.enable_thinking = true;
    return;
  }
  if (profile.dialect === 'deepseek-thinking') {
    body.thinking = { type: 'enabled' };
    return;
  }
  if (profile.dialect === 'anthropic') return;
  if (profile.dialect === 'deepseek') body.thinking = { type: 'enabled' };
  if (profile.effort) body.reasoning_effort = profile.effort;
}

function buildChatCompletionBody(provider, model, messages, options = {}, profile = null, requestConfig = {}) {
  const requestedTokens = Math.max(1, Number(options.maxTokens ?? 4096) || 4096);
  const body = { model, messages };
  if (profile) {
    applyReasoningProfile(body, profile);
    const tokenField = requestConfig.tokenField || preferredReasoningTokenFields(provider)[0];
    let completionTokens = requestConfig.budgetMode === 'requested'
      ? Math.max(requestedTokens, Number(options.reasoningBudgetTokens || 0) || 0)
      : reasoningCompletionTokens(options);
    if (profile.dialect === 'anthropic') completionTokens = Math.max(2048, completionTokens);
    body[tokenField] = completionTokens;
    if (profile.dialect === 'anthropic') {
      body.thinking = {
        type: 'enabled',
        budget_tokens: Math.max(1024, Math.min(completionTokens - 1, Math.floor(completionTokens * 0.75))),
      };
    }
  } else {
    if (!requestConfig.omitTemperature) body.temperature = options.temperature ?? 0.7;
    body[requestConfig.tokenField || 'max_tokens'] = requestedTokens;
  }
  if (options.jsonMode) body.response_format = { type: 'json_object' };
  if (options.useTools) body.tools = getToolDefinitions();
  return body;
}

function reasoningCompatibilityScope(status, errorText) {
  if (status !== 400 && status !== 422) return null;
  const text = String(errorText || '');
  if (!/(reasoning(?:[_ .-]?effort)?|thinking|enable[_-]?thinking)/i.test(text)) return null;
  if (/(unknown|unrecognized|unexpected|extra fields?|extra_forbidden|unsupported_parameter)/i.test(text)) return 'dialect';
  if (/(unsupported|not support|not allowed|not permitted)/i.test(text) && !/(value|one of|allowed values?|supported values?)/i.test(text)) return 'dialect';
  if (/(invalid|must be one of|should be|literal_error|invalidparameter|invalid_value|unsupported value|supported values?)/i.test(text)) return 'profile';
  return null;
}

function isReasoningTokenParameterError(status, errorText) {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  const text = String(errorText || '');
  const mentionsTokenField = /(max_completion_tokens|max_tokens|budget_tokens|thinking_budget|thinking budget)/i.test(text);
  const mentionsTokenLimit = /(maximum context length|output token limit|too many (?:output )?tokens|requested \d+ tokens|completion tokens?.*(?:limit|maximum))/i.test(text);
  return (mentionsTokenField || mentionsTokenLimit)
    && /(unknown|unsupported|invalid|not support|too (?:large|high|many)|maximum|must be (?:less|below)|at most|not allowed|exceed|limit)/i.test(text);
}

function reasoningRequestConfigs(provider, profile, decision = null, recognized = false) {
  if (!profile) {
    if (!recognized) return [{ tokenField: 'max_tokens', budgetMode: 'requested', omitTemperature: false }];
    const fields = preferredReasoningTokenFields(provider);
    const configs = [];
    if (decision?.supported === false && decision.token_field) {
      configs.push({
        tokenField: decision.token_field,
        budgetMode: 'requested',
        omitTemperature: decision.omit_temperature !== false,
      });
    }
    configs.push(
      { tokenField: fields[0], budgetMode: 'requested', omitTemperature: true },
      { tokenField: fields[1], budgetMode: 'requested', omitTemperature: true },
      { tokenField: 'max_tokens', budgetMode: 'requested', omitTemperature: false },
    );
    const seen = new Set();
    return configs.filter(config => {
      const key = `${config.tokenField}:${config.omitTemperature}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const fields = preferredReasoningTokenFields(provider);
  const configs = [];
  if (decision?.profile === profile.id && decision.token_field) {
    configs.push({
      tokenField: decision.token_field,
      budgetMode: decision.budget_mode || 'expanded',
    });
  }
  configs.push(
    { tokenField: fields[0], budgetMode: 'expanded' },
    { tokenField: fields[0], budgetMode: 'requested' },
    { tokenField: fields[1], budgetMode: 'requested' },
  );
  const seen = new Set();
  return configs.filter(config => {
    const key = `${config.tokenField}:${config.budgetMode}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function requestChatCompletion(provider, credential, messages, options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const fetchImpl = options.fetchImpl || fetch;
  const { apiKey, model } = credential;
  const usageEntry = { provider, model, task: options.taskType, articleId: options.articleId };
  const { recordUsage } = require('./usage');
  const url = `${provider.base_url.replace(/\/+$/, '')}/chat/completions`;
  const plan = reasoningProfilesFor(provider, model, options);
  const candidates = [...plan.profiles, null];
  const unsupportedDialects = new Set();
  let lastCompatibilityFailure = null;

  for (const profile of candidates) {
    if (profile && unsupportedDialects.has(profile.dialect)) continue;
    const configs = reasoningRequestConfigs(provider, profile, plan.decision, plan.recognized);
    for (const requestConfig of configs) {
      assertAIAgentEnabled({ epoch: operationEpoch });
      const body = buildChatCompletionBody(provider, model, messages, options, profile, requestConfig);
      let response;
      let data;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: createAIAgentRequestSignal(options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS, { epoch: operationEpoch }),
        });
        if (response.ok && typeof response.json === 'function') data = await response.json();
      } catch (err) {
        recordUsage({ ...usageEntry, ok: false });
        try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
        throw err;
      }
      recordUsage({ ...usageEntry, ok: response.ok, usage: data?.usage });
      assertAIAgentEnabled({ epoch: operationEpoch });

      if (response.ok) {
        if (plan.cacheDecision) rememberReasoningDecision(provider, model, profile, requestConfig, { forceRefresh: plan.reprobe });
        return { response, data, body, profile, requestConfig, url };
      }

      let errorText;
      try {
        errorText = await response.text();
      } catch (err) {
        try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
        throw err;
      }
      assertAIAgentEnabled({ epoch: operationEpoch });
      const failure = { response, errorText, body, profile, requestConfig, url };
      if (profile && isReasoningTokenParameterError(response.status, errorText)) {
        lastCompatibilityFailure = failure;
        continue;
      }
      const compatibilityScope = profile ? reasoningCompatibilityScope(response.status, errorText) : null;
      if (profile && compatibilityScope) {
        lastCompatibilityFailure = failure;
        if (compatibilityScope === 'dialect') unsupportedDialects.add(profile.dialect);
        break;
      }
      if (profile && (response.status === 400 || response.status === 422) && /image|image_url|response_format|messages?|content|tools?/i.test(errorText)) {
        if (plan.cacheDecision) rememberReasoningDecision(provider, model, profile, requestConfig, { forceRefresh: plan.reprobe });
      }
      if (!profile && plan.recognized && isReasoningTokenParameterError(response.status, errorText)) {
        lastCompatibilityFailure = failure;
        continue;
      }
      return failure;
    }
  }

  return lastCompatibilityFailure;
}

function buildVisionProbeMessages() {
  return [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Look at the attached single-color image. Reply only JSON: {"vision":true,"color":"dominant color name"}. If you cannot inspect images, reply {"vision":false,"color":"unknown"}.',
        },
        {
          type: 'image_url',
          image_url: {
            url: VISION_PROBE_DATA_URL,
          },
        },
      ],
    },
  ];
}

function isVisionProbeSuccess(content) {
  const text = String(content || '').trim();
  const lower = text.toLowerCase();
  if (/(cannot|can't|unable|no image|not able|do not have|don't have|as an ai text|无法|不能|看不到|无法查看|不能查看)/i.test(text)) {
    return false;
  }

  const parsed = tryParseJsonCandidate(text);
  if (parsed && typeof parsed === 'object') {
    const vision = parsed.vision === true || parsed.supports_vision === true || parsed.can_see_image === true;
    const color = String(parsed.color || parsed.answer || parsed.result || '').toLowerCase();
    return vision && /red|#f00|ff0000|红/.test(color);
  }

  return /red|#f00|ff0000|红/.test(lower);
}

function classifyVisionProbeFailure(status, errorText) {
  const text = String(errorText || '');
  if (/(model .*not support image|does not support image|image input .*not support|unsupported.*image|不支持.*(?:图片|图像)|(?:图片|图像).*不支持)/i.test(text)) {
    return { errorType: 'unsupported', terminal: true };
  }
  if (/(image data .*not .*valid|invalid image|image dimensions .*too small|minimum allowed dimension|width\s*=\s*1.*height\s*=\s*1)/i.test(text)) {
    return { errorType: 'invalid_probe', terminal: true };
  }
  if (/(model .*not found|unknown model|invalid model|model_not_found|模型不存在)/i.test(text)) {
    return { errorType: 'unsupported_model', terminal: true };
  }
  if (status === 404) return { errorType: 'request_rejected', terminal: true };
  if ((status === 400 || status === 422) && /(image_url|image input|image data|content.*type|messages?.*(?:invalid|required))/i.test(text)) {
    return { errorType: 'request_rejected', terminal: true };
  }
  if (status === 400 || status === 422) return { errorType: 'request_rejected', terminal: false };
  if (status === 401 || status === 403) return { errorType: 'auth', terminal: false };
  if (status === 429) return { errorType: 'rate_limit', terminal: false };
  if (status >= 500) return { errorType: 'server', terminal: false };
  return { errorType: 'transient', terminal: false };
}

async function testProviderVisionCapabilities(provider, options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const timeoutMs = options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  const keys = parseAIProviderKeys(provider.api_key);
  const models = parseAIProviderModels(provider.model);
  const checkedAt = timestamp();
  const results = {};
  const visionModels = [];

  if (keys.length === 0) {
    return { checkedAt, visionModels, results, error: 'missing_api_key' };
  }

  for (const model of models) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    let lastError = null;
    let lastErrorType = 'transient';
    try {
      for (const apiKey of keys) {
        assertAIAgentEnabled({ epoch: operationEpoch });
        const request = await requestChatCompletion(provider, { apiKey, model }, buildVisionProbeMessages(), {
          ...options,
          taskType: 'vision_model_scan',
          temperature: 0,
          maxTokens: 80,
          reasoningBudgetTokens: 2048,
          timeoutMs,
        });
        const response = request.response;

        if (!response.ok) {
          const errorText = request.errorText || '';
          lastError = `HTTP ${response.status}: ${errorText.slice(0, 160)}`;
          const failure = classifyVisionProbeFailure(response.status, errorText);
          lastErrorType = failure.errorType;
          if (failure.terminal) {
            results[model] = {
              supported: false,
              checked_at: checkedAt,
              probe_version: VISION_PROBE_VERSION,
              error_type: failure.errorType,
              terminal: true,
              error: lastError.slice(0, 180),
            };
            lastError = null;
            break;
          }
          continue;
        }

        const data = request.data;
        assertAIAgentEnabled({ epoch: operationEpoch });
        const content = data.choices?.[0]?.message?.content || '';
        const supported = isVisionProbeSuccess(content);
        results[model] = {
          supported,
          checked_at: checkedAt,
          probe_version: VISION_PROBE_VERSION,
          error_type: null,
          terminal: false,
          response: String(content || '').slice(0, 160),
        };
        if (supported) visionModels.push(model);
        lastError = null;
        break;
      }

      if (!results[model]) {
        results[model] = {
          supported: false,
          checked_at: checkedAt,
          probe_version: VISION_PROBE_VERSION,
          error_type: lastErrorType,
          terminal: false,
          error: String(lastError || 'vision_probe_failed').slice(0, 180),
        };
      }
    } catch (err) {
      if (isAIAgentDisabledError(err)) throw err;
      results[model] = {
        supported: false,
        checked_at: checkedAt,
        probe_version: VISION_PROBE_VERSION,
        error_type: 'transient',
        terminal: false,
        error: String(err?.message || err || '').slice(0, 180),
      };
    }
  }

  assertAIAgentEnabled({ epoch: operationEpoch });
  return { checkedAt, visionModels, results };
}

function markProviderVisionCapabilities(provider, capability = {}) {
  if (!provider?.id) return;
  try {
    updateAIProvider(provider.id, {
      vision_models: (capability.visionModels || []).join(','),
      vision_check_results: capability.results || {},
      vision_checked_at: capability.checkedAt || timestamp(),
    });
  } catch {}
}

function modelVisionSupported(provider, model) {
  const currentModels = new Set(parseAIProviderModels(provider.model));
  if (!currentModels.has(model)) return false;
  const marked = new Set(parseAIProviderModels(provider.vision_models));
  if (marked.has(model)) return true;
  const results = provider.vision_check_results && typeof provider.vision_check_results === 'object'
    ? provider.vision_check_results
    : {};
  return results[model]?.supported === true;
}

function visionCapableProviderCandidates(providers = []) {
  return providers
    .filter(provider => provider.enabled !== false)
    .map(provider => {
      const visionModels = parseAIProviderModels(provider.model).filter(model => modelVisionSupported(provider, model));
      if (visionModels.length === 0) return null;
      return { ...provider, model: visionModels.join(',') };
    })
    .filter(Boolean);
}

function visionModelsNeedingRefresh(provider, options = {}) {
  const models = parseAIProviderModels(provider.model);
  if (models.length === 0) return [];
  if (options.forceVisionCheck) return models;
  const results = provider.vision_check_results && typeof provider.vision_check_results === 'object'
    ? provider.vision_check_results
    : {};
  const stableTtlMs = options.visionCapabilityTtlMs ?? DEFAULT_VISION_CAPABILITY_TTL_MS;
  const retryTtlMs = options.visionCapabilityRetryTtlMs ?? VISION_CAPABILITY_RETRY_TTL_MS;

  return models.filter(model => {
    const result = results[model];
    if (!result || result.probe_version !== VISION_PROBE_VERSION) return true;
    const retryingKnownGood = !!result.last_probe_error_type;
    const checkedAt = Date.parse(String(
      retryingKnownGood ? result.last_probe_at : result.checked_at || provider.vision_checked_at || '',
    ).replace(' ', 'T'));
    if (!Number.isFinite(checkedAt)) return true;
    const stable = !retryingKnownGood
      && (result.supported === true || result.terminal === true || VISION_STABLE_ERROR_TYPES.has(result.error_type) || !result.error_type);
    return Date.now() - checkedAt > (stable ? stableTtlMs : retryTtlMs);
  });
}

function mergeVisionCapability(provider, capability, checkedModels) {
  const currentModels = parseAIProviderModels(provider.model);
  const currentSet = new Set(currentModels);
  const existing = provider.vision_check_results && typeof provider.vision_check_results === 'object'
    ? provider.vision_check_results
    : {};
  const merged = { ...existing };

  for (const model of checkedModels) {
    const next = capability.results?.[model];
    if (!next) continue;
    const previous = existing[model];
    if (previous?.supported === true && next.supported !== true && next.error_type && next.terminal !== true) {
      merged[model] = {
        ...previous,
        last_probe_at: next.checked_at,
        last_probe_error_type: next.error_type,
        last_probe_error: next.error || '',
      };
    } else {
      merged[model] = next;
    }
  }

  for (const model of Object.keys(merged)) {
    if (!currentSet.has(model)) delete merged[model];
  }

  return {
    checkedAt: capability.checkedAt,
    results: merged,
    visionModels: currentModels.filter(model => merged[model]?.supported === true),
  };
}

async function ensureVisionProviderCapabilities(providers = [], options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  for (const provider of providers) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    if (!provider.enabled) continue;
    const modelsToCheck = visionModelsNeedingRefresh(provider, options);
    if (modelsToCheck.length === 0) continue;
    const partial = await testProviderVisionCapabilities({ ...provider, model: modelsToCheck.join(',') }, options);
    assertAIAgentEnabled({ epoch: operationEpoch });
    const capability = mergeVisionCapability(provider, partial, modelsToCheck);
    markProviderVisionCapabilities(provider, capability);
    provider.vision_models = capability.visionModels.join(',');
    provider.vision_check_results = capability.results;
    provider.vision_checked_at = capability.checkedAt;
  }
}

function markProviderFailure(provider, err) {
  const errorType = classifyProviderError(err);
  const cooldownMs = PROVIDER_COOLDOWN_MS[errorType] || PROVIDER_COOLDOWN_MS.unknown;
  const updates = {
    last_error: String(err?.message || err || '').slice(0, 500),
    last_error_type: errorType,
    last_error_at: timestamp(),
    cooldown_until: timestampAfter(cooldownMs),
    cooldown_until_ts: Date.now() + cooldownMs,
    cooldown_reason: errorType,
  };
  try { updateAIProvider(provider.id, updates); } catch {}
  return errorType;
}

function markProviderSuccess(provider, result = {}) {
  try {
    updateAIProvider(provider.id, {
      last_success_at: timestamp(),
      last_error_type: null,
      last_error: null,
      cooldown_until: null,
      cooldown_until_ts: null,
      cooldown_reason: null,
      disabled_reason: provider.disabled_reason === 'manual' ? 'manual' : null,
      error_count: Math.max(0, Number(provider.error_count || 0) - 1),
      last_model: result.model || '',
    });
  } catch {}
}

function attachAIErrorMeta(err, provider = {}, model = '') {
  if (!err || typeof err !== 'object') return err;
  if (!err.ai_provider) err.ai_provider = provider.name || '';
  if (!err.ai_provider_id) err.ai_provider_id = provider.id || null;
  if (!err.ai_model) err.ai_model = model || '';
  return err;
}

function copyAIErrorMeta(target, source = {}) {
  if (!target || typeof target !== 'object') return target;
  if (source.ai_provider) target.ai_provider = source.ai_provider;
  if (source.ai_provider_id) target.ai_provider_id = source.ai_provider_id;
  if (source.ai_model) target.ai_model = source.ai_model;
  return target;
}

function notifyProviderSelected(provider = {}, model = '', options = {}) {
  const meta = {
    provider: provider.name || '',
    model: model || '',
    provider_id: provider.id || null,
  };

  if (typeof options.onProviderSelected === 'function') {
    try { options.onProviderSelected(meta, provider); } catch {}
  }

  const context = getAgentLogContext();
  const logIds = [
    ...new Set([
      ...(context.logIds || []),
      ...(Array.isArray(options.agentLogIds) ? options.agentLogIds : []),
      options.agentLogId,
    ].filter(Boolean)),
  ];

  for (const logId of logIds) {
    try { updateAgentLogMeta(logId, meta); } catch {}
  }
}

// ============ 故障恢复系统 ============
const outageState = {
  active: false,        // 是否处于故障状态
  startedAt: null,      // 故障开始时间
  lastCheck: null,      // 上次检查时间
  checkInterval: null,  // 定时器句柄
  failCount: 0,         // 连续失败次数
  onRecover: null,      // 恢复回调
  generation: 0,       // 防止已停止的旧探针在重启后提交结果
};

const CHECK_INTERVAL = 3 * 60 * 1000; // 每 3 分钟检查一次

/**
 * 启动故障恢复轮询
 */
function startRecovery() {
  if (outageState.checkInterval) return; // 已经在轮询
  if (!isAIAgentAutomationEnabled()) return;

  outageState.active = true;
  outageState.startedAt = outageState.startedAt || new Date().toISOString();
  const recoveryGeneration = ++outageState.generation;
  console.log(`🚨 AI 提供商全部故障，启动自动恢复轮询（每 ${CHECK_INTERVAL / 1000}s 检查一次）`);

  outageState.checkInterval = setInterval(async () => {
    if (!isAIAgentAutomationEnabled()) {
      stopRecovery();
      return;
    }
    outageState.lastCheck = new Date().toISOString();
    try {
      await runAIAgentOperation(async () => {
        const providers = rankAIProviders(getConfiguredAIProviders());
        if (providers.length === 0) return;

        // 用最轻量的请求探测 provider 是否恢复
        const provider = providers[0];
        const { apiKey, model } = chooseProviderCredential(provider, { first: true });
        const request = await requestChatCompletion(provider, { apiKey, model }, [{ role: 'user', content: 'hi' }], {
          taskType: 'provider_recovery',
          maxTokens: 5,
          reasoning: false,
          timeoutMs: 10000,
        });
        if (recoveryGeneration !== outageState.generation || !isAIAgentAutomationEnabled()) return;
        const response = request.response;

        if (response.ok) {
          // 恢复了！
          const duration = Math.round((Date.now() - new Date(outageState.startedAt).getTime()) / 60000);
          console.log(`✅ AI 提供商已恢复！故障持续 ${duration} 分钟`);
          stopRecovery();

          // 触发补偿任务
          if (outageState.onRecover) {
            console.log('🔄 触发故障恢复补偿任务...');
            try { await outageState.onRecover(); } catch (e) { console.error('补偿任务失败:', e.message); }
          }
        } else {
          outageState.failCount++;
          console.log(`⏳ AI 提供商仍不可用 (${response.status})，已检测 ${outageState.failCount} 次`);
        }
      });
    } catch (err) {
      if (isAIAgentDisabledError(err)) {
        stopRecovery();
        return;
      }
      outageState.failCount++;
      console.log(`⏳ AI 提供商仍不可用 (${err.message})，已检测 ${outageState.failCount} 次`);
    }
  }, CHECK_INTERVAL);
}

/**
 * 停止故障恢复轮询
 */
function stopRecovery() {
  outageState.generation += 1;
  if (outageState.checkInterval) {
    clearInterval(outageState.checkInterval);
    outageState.checkInterval = null;
  }
  outageState.active = false;
  outageState.failCount = 0;
  outageState.startedAt = null;
}

/**
 * 获取故障恢复状态
 */
function getOutageStatus() {
  return {
    active: outageState.active,
    startedAt: outageState.startedAt,
    lastCheck: outageState.lastCheck,
    failCount: outageState.failCount,
    durationMinutes: outageState.startedAt ? Math.round((Date.now() - new Date(outageState.startedAt).getTime()) / 60000) : 0,
  };
}

/**
 * 设置恢复回调（scheduler 注册）
 */
function setRecoveryCallback(fn) {
  outageState.onRecover = fn;
}

// ============ 核心调用 ============

/**
 * 调用 AI API（自动选择提供商、故障转移、自动重试、故障恢复）
 */
async function callAI(messages, options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  let providers = rankAIProviders(getConfiguredAIProviders());
  if (options.requireVision) {
    await ensureVisionProviderCapabilities(providers, options);
    assertAIAgentEnabled({ epoch: operationEpoch });
    providers = rankAIProviders(visionCapableProviderCandidates(providers));
    if (providers.length === 0) throw new Error('没有可用的多模态文字 AI 模型，无法执行图片审核');
  }
  if (providers.length === 0) throw new Error('没有可用的 AI 提供商，请在后台添加');

  const reviewRoute = routeReviewProviders(providers, {
    ...options,
    manualRankings: options.manualRankings || getManualModelRankings(),
  });
  providers = reviewRoute.providers;

  let moaFallbackError = null;
  try {
    const config = require('../config').getConfig();
    if (!reviewRoute.routing && !options.requireVision && shouldUseMoA(options, config)) {
      const moaResult = await runMoA(messages, options, {
        getProviders: getConfiguredAIProviders,
        rankProviders: rankAIProviders,
        callProvider,
        onSuccess: (provider, result) => {
          incrementProviderUsage(provider.id, true);
          markProviderSuccess(provider, result);
        },
        onFailure: (provider, err) => {
          if (isAIAgentDisabledError(err)) return;
          incrementProviderUsage(provider.id, false);
          markProviderFailure(provider, err);
        },
        isCancellation: isAIAgentDisabledError,
      });
      assertAIAgentEnabled({ epoch: operationEpoch });
      return moaResult;
    }
  } catch (err) {
    if (isAIAgentDisabledError(err)) throw err;
    moaFallbackError = err;
    console.log('MoA 模式降级为单模型:', err.message);
  }

  let lastError = null;
  for (const provider of providers) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        assertAIAgentEnabled({ epoch: operationEpoch });
        const result = await callProvider(provider, messages, options);
        assertAIAgentEnabled({ epoch: operationEpoch });
        incrementProviderUsage(provider.id, true);
        markProviderSuccess(provider, result);
        // 如果之前在故障状态，成功后停止恢复轮询
        if (outageState.active) stopRecovery();
        const routedResult = reviewRoute.routing ? { ...result, reviewRouting: reviewRoute.routing } : result;
        return moaFallbackError ? applyMoAFallbackMarker(routedResult, moaFallbackError) : routedResult;
      } catch (err) {
        if (isAIAgentDisabledError(err)) throw err;
        incrementProviderUsage(provider.id, false);
        const errorType = markProviderFailure(provider, err);
        lastError = err;
        const retryable = errorType === 'network' || errorType === 'rate_limit' || errorType === 'server';
        if (attempt === 0 && retryable) {
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }
        break;
      }
    }
  }

  // 所有 provider 都失败 → 启动故障恢复
  if (!outageState.active && isAIAgentAutomationEnabled()) startRecovery();

  const finalError = new Error(`所有 AI 提供商均失败，最后错误: ${lastError?.message}`);
  throw copyAIErrorMeta(finalError, lastError);
}

async function callProvider(provider, messages, options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  // 多密钥/多模型：逗号分隔，随机选择实现负载均衡
  const { apiKey, model } = chooseProviderCredential(provider, options);
  notifyProviderSelected(provider, model, options);

  try {
    const request = await requestChatCompletion(provider, { apiKey, model }, messages, options);
    const response = request.response;

    if (!response.ok) {
      const errorText = request.errorText || '';
      let errorMsg;
      try { errorMsg = JSON.parse(errorText).error?.message || errorText; } catch { errorMsg = errorText; }
      throw attachAIErrorMeta(new Error(`API 错误 (${response.status}): ${errorMsg}`), provider, model);
    }

    const data = request.data;
    assertAIAgentEnabled({ epoch: operationEpoch });
    const content = data.choices?.[0]?.message?.content || '';
    const tokensUsed = data.usage?.total_tokens || 0;
    const toolCalls = data.choices?.[0]?.message?.tool_calls || null;

    return { content, model: data.model || model, tokensUsed, provider: provider.name, providerId: provider.id, toolCalls };
  } catch (err) {
    try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
    throw attachAIErrorMeta(err, provider, model);
  }
}

function applyMoAFallbackMarker(result = {}, err) {
  return {
    ...result,
    moaFallback: true,
    moaError: String(err?.message || err || ''),
  };
}

/**
 * 带工具调用的 AI 对话（自动执行工具并循环）
 */
async function callAIWithTools(messages, options = {}, maxRounds = 3) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const allMessages = [...messages];
  let totalTokens = 0;
  let provider = '';

  for (let round = 0; round < maxRounds; round++) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    const result = await callAI(allMessages, { ...options, useTools: true });
    assertAIAgentEnabled({ epoch: operationEpoch });
    totalTokens += result.tokensUsed;
    provider = result.provider;

    // 如果没有工具调用，直接返回
    if (!result.toolCalls || result.toolCalls.length === 0) {
      return { content: result.content, tokensUsed: totalTokens, provider, rounds: round + 1 };
    }

    // 执行工具调用
    allMessages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls });

    for (const toolCall of result.toolCalls) {
      const fnName = toolCall.function.name;
      let args;
      try { args = JSON.parse(toolCall.function.arguments); } catch { args = {}; }

      console.log(`  🔧 调用工具: ${fnName}(${JSON.stringify(args).slice(0, 60)})`);
      let toolResult;
      try {
        toolResult = await executeTool(fnName, args);
      } catch (e) {
        if (isAIAgentDisabledError(e)) throw e;
        toolResult = { error: e.message };
      }
      assertAIAgentEnabled({ epoch: operationEpoch });

      allMessages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(toolResult).slice(0, 4000),
      });
    }
  }

  // 最后一轮不带工具
  assertAIAgentEnabled({ epoch: operationEpoch });
  const finalResult = await callAI(allMessages, { ...options, useTools: false });
  assertAIAgentEnabled({ epoch: operationEpoch });
  return { content: finalResult.content, tokensUsed: totalTokens + finalResult.tokensUsed, provider, rounds: maxRounds };
}

/**
 * 调用 AI 并解析 JSON 响应
 */
async function callAIForJSON(messages, options = {}) {
  if (require('./autonomy-executor').strictJsonMode()) {
    options = { ...options, moa: false, temperature: Math.min(Number(options.temperature ?? 0.2), 0.2) };
  }
  try {
    const result = await callAI(messages, { ...options, jsonMode: true });
    try {
      return { ...result, data: parseJSON(result.content) };
    } catch (parseErr) {
      if (shouldFallbackFromMoAParseError(result, parseErr)) {
        const fallback = await callAI(messages, { ...options, jsonMode: true, moa: false });
        return { ...fallback, data: parseJSON(fallback.content), moaFallback: true, moaError: parseErr.message };
      }
      throw attachAIErrorMeta(parseErr, { name: result.provider || '', id: result.providerId || null }, result.model || '');
    }
  } catch (err) {
    if (err.message.includes('response_format') || err.message.includes('json_object')) {
      const result = await callAI(messages, { ...options, jsonMode: false });
      return { ...result, data: parseJSON(result.content) };
    }
    throw err;
  }
}

function shouldFallbackFromMoAParseError(result, err) {
  return !!result?.moa && /JSON|解析|parse|empty|为空/i.test(String(err?.message || err || ''));
}

function repairJsonText(text) {
  return String(text || '')
    .trim()
    .replace(/,\s*([}\]])/g, '$1');
}

function tryParseJsonCandidate(candidate) {
  const trimmed = String(candidate || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  try { return JSON.parse(repairJsonText(trimmed)); } catch {}
  return null;
}

function fencedJsonCandidates(text) {
  const candidates = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencePattern.exec(text))) {
    candidates.push(match[1]);
  }
  return candidates;
}

function balancedJsonCandidates(text, openChar, closeChar) {
  const source = String(text || '');
  const candidates = [];

  for (let start = 0; start < source.length; start += 1) {
    if (source[start] !== openChar) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }

      if (char === '"') {
        inString = true;
      } else if (char === openChar) {
        depth += 1;
      } else if (char === closeChar) {
        depth -= 1;
        if (depth === 0) {
          candidates.push(source.slice(start, index + 1));
          break;
        }
      }
    }
  }

  return candidates;
}

function parseJSON(text) {
  if (!String(text || '').trim()) throw new Error('AI 返回内容为空');
  const candidates = [
    text,
    ...fencedJsonCandidates(text),
    ...balancedJsonCandidates(text, '{', '}'),
    ...balancedJsonCandidates(text, '[', ']'),
  ];
  const seen = new Set();

  for (const candidate of candidates) {
    const key = String(candidate || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const parsed = tryParseJsonCandidate(candidate);
    if (parsed !== null) return parsed;
  }

  throw new Error('无法从 AI 响应中解析 JSON');
}

/**
 * 测试连接
 */
async function testConnection(provider) {
  try {
    assertAIAgentEnabled();
    const operationEpoch = getAIAgentRuntimeEpoch();
    const { apiKey, model } = chooseProviderCredential(provider, { first: true });
    const request = await requestChatCompletion(provider, { apiKey, model }, [{ role: 'user', content: '回复"连接成功"' }], {
      taskType: 'provider_check',
      maxTokens: 50,
      reasoningBudgetTokens: 2048,
    });
    const response = request.response;
    if (!response.ok) return { success: false, error: `HTTP ${response.status}: ${String(request.errorText || '').slice(0, 200)}` };
    const data = request.data;
    assertAIAgentEnabled({ epoch: operationEpoch });
    const visionTarget = provider.enabled ? provider : { ...provider, enabled: true };
    await ensureVisionProviderCapabilities([visionTarget], { forceVisionCheck: true });
    const vision = {
      checkedAt: visionTarget.vision_checked_at || null,
      visionModels: parseAIProviderModels(visionTarget.vision_models),
      results: visionTarget.vision_check_results || {},
    };
    const visionMessage = vision.visionModels.length > 0
      ? `；视觉审核模型 ${vision.visionModels.length}/${parseAIProviderModels(provider.model).length} 个可用：${vision.visionModels.join(', ')}`
      : `；未检测到可用于图片审核的多模态模型`;
    return { success: true, model: data.model, message: `${data.choices?.[0]?.message?.content?.trim() || '连接成功'}${visionMessage}`, vision };
  } catch (err) { return { success: false, error: err.message }; }
}

module.exports = { callAI, callProvider, callAIWithTools, callAIForJSON, parseJSON, testConnection, getOutageStatus, setRecoveryCallback, stopRecovery, DEFAULT_AI_TIMEOUT_MS, DEFAULT_VISION_CAPABILITY_TTL_MS, VISION_PROBE_VERSION, rankAIProviders, routeReviewProviders, classifyProviderError, chooseProviderCredential, parseAIProviderKeys, parseAIProviderModels, testProviderVisionCapabilities, visionCapableProviderCandidates, ensureVisionProviderCapabilities, shouldFallbackFromMoAParseError, applyMoAFallbackMarker, markProviderFailure, markProviderSuccess, buildChatCompletionBody };
