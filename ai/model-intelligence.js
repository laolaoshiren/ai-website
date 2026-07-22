const DEFAULT_OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const { assertAIAgentEnabled, createAIAgentRequestSignal, getAIAgentRuntimeEpoch } = require('./agent-control');

const SEEDED_FAMILIES = [
  { pattern: /claude/i, base: 940, reasoning: 955, writing: 940, vision: 900 },
  { pattern: /gpt/i, base: 910, reasoning: 920, writing: 900, vision: 890 },
  { pattern: /gemini/i, base: 900, reasoning: 910, writing: 875, vision: 930 },
  { pattern: /deepseek/i, base: 875, reasoning: 900, writing: 850, vision: 650 },
  { pattern: /qwen/i, base: 845, reasoning: 855, writing: 850, vision: 760 },
  { pattern: /llama|meta/i, base: 810, reasoning: 805, writing: 790, vision: 700 },
  { pattern: /mistral|mixtral/i, base: 790, reasoning: 785, writing: 770, vision: 650 },
  { pattern: /kimi|moonshot/i, base: 830, reasoning: 835, writing: 850, vision: 650 },
  { pattern: /yi|01-ai/i, base: 780, reasoning: 770, writing: 785, vision: 620 },
  { pattern: /glm|zhipu/i, base: 800, reasoning: 805, writing: 805, vision: 690 },
  { pattern: /agnes/i, base: 760, reasoning: 760, writing: 760, vision: 650 },
  { pattern: /mimo|xiaomi/i, base: 740, reasoning: 735, writing: 745, vision: 620 },
];

const KNOWN_MODEL_OVERRIDES = [
  { pattern: /claude.*4\.9.*opus|claude.*opus.*4\.9/i, base: 985, reasoning: 990, writing: 970, vision: 930 },
  { pattern: /claude.*4\.8.*opus|claude.*opus.*4\.8/i, base: 970, reasoning: 980, writing: 960, vision: 925 },
  { pattern: /claude.*4\.5.*opus|claude.*opus.*4\.5/i, base: 955, reasoning: 965, writing: 950, vision: 915 },
  { pattern: /claude.*sonnet/i, base: 930, reasoning: 940, writing: 930, vision: 900 },
  { pattern: /claude.*haiku/i, base: 835, reasoning: 820, writing: 830, vision: 840 },
  { pattern: /gpt-5/i, base: 975, reasoning: 980, writing: 950, vision: 930 },
  { pattern: /gpt-4\.1(?!.*mini)/i, base: 925, reasoning: 935, writing: 900, vision: 900 },
  { pattern: /gpt-4\.1.*mini/i, base: 835, reasoning: 820, writing: 815, vision: 820 },
  { pattern: /gpt-4o(?!.*mini)/i, base: 895, reasoning: 880, writing: 880, vision: 910 },
  { pattern: /gpt-4o.*mini/i, base: 805, reasoning: 790, writing: 785, vision: 820 },
  { pattern: /gemini.*2\.5.*pro/i, base: 930, reasoning: 945, writing: 900, vision: 950 },
  { pattern: /gemini.*2\.5.*flash/i, base: 850, reasoning: 840, writing: 820, vision: 875 },
  { pattern: /deepseek.*v4|deepseek.*r2/i, base: 910, reasoning: 935, writing: 875, vision: 650 },
  { pattern: /deepseek.*v3|deepseek.*r1/i, base: 880, reasoning: 910, writing: 850, vision: 620 },
  { pattern: /qwen3.*72b|qwen.*72b/i, base: 865, reasoning: 875, writing: 865, vision: 760 },
  { pattern: /qwen3.*32b|qwen.*32b/i, base: 840, reasoning: 850, writing: 845, vision: 740 },
  { pattern: /qwen3.*7b|qwen.*7b/i, base: 740, reasoning: 735, writing: 745, vision: 680 },
];

const IMAGE_MODEL_OVERRIDES = [
  { pattern: /gpt[-_ ]?image[-_ ]?2/i, image: 990, prompt: 985, visual: 990, typography: 955 },
  { pattern: /reve.*(?:image)?.*2|reve.*2/i, image: 980, prompt: 975, visual: 980, typography: 940 },
  { pattern: /nano[-_ ]?banana.*pro|gemini.*(?:image|nano).*pro/i, image: 970, prompt: 975, visual: 960, typography: 925 },
  { pattern: /imagen[-_ ]?4.*ultra|imagen.*4.*ultra/i, image: 965, prompt: 955, visual: 970, typography: 915 },
  { pattern: /gpt[-_ ]?image[-_ ]?1\.5/i, image: 955, prompt: 950, visual: 955, typography: 925 },
  { pattern: /imagen[-_ ]?4|imagen.*4/i, image: 945, prompt: 935, visual: 950, typography: 900 },
  { pattern: /gpt[-_ ]?image[-_ ]?1/i, image: 935, prompt: 930, visual: 935, typography: 895 },
  { pattern: /flux.*kontext.*max/i, image: 925, prompt: 925, visual: 920, typography: 855 },
  { pattern: /flux.*kontext.*pro/i, image: 910, prompt: 910, visual: 905, typography: 845 },
  { pattern: /ideogram.*(?:3|v3)/i, image: 900, prompt: 890, visual: 900, typography: 910 },
  { pattern: /seedream.*(?:4|4\.0)/i, image: 895, prompt: 885, visual: 900, typography: 850 },
  { pattern: /seedream.*(?:3|3\.0)/i, image: 875, prompt: 865, visual: 875, typography: 830 },
  { pattern: /qwen.*image/i, image: 870, prompt: 865, visual: 865, typography: 845 },
  { pattern: /imagen[-_ ]?3|imagen.*3/i, image: 850, prompt: 835, visual: 850, typography: 780 },
  { pattern: /dall[-_ ]?e[-_ ]?3/i, image: 830, prompt: 810, visual: 835, typography: 760 },
  { pattern: /agnes[-_ ]?image.*2\.1/i, image: 755, prompt: 745, visual: 760, typography: 680 },
  { pattern: /dall[-_ ]?e[-_ ]?2/i, image: 610, prompt: 590, visual: 610, typography: 520 },
];

const IMAGE_SEEDED_FAMILIES = [
  { pattern: /gpt.*image|openai.*image/i, image: 900, prompt: 895, visual: 900, typography: 870 },
  { pattern: /imagen|nano[-_ ]?banana|google.*image/i, image: 895, prompt: 890, visual: 900, typography: 850 },
  { pattern: /reve/i, image: 890, prompt: 885, visual: 890, typography: 850 },
  { pattern: /flux|black[-_ ]?forest/i, image: 870, prompt: 860, visual: 870, typography: 780 },
  { pattern: /ideogram/i, image: 860, prompt: 850, visual: 860, typography: 880 },
  { pattern: /seedream|bytedance|doubao/i, image: 850, prompt: 840, visual: 850, typography: 780 },
  { pattern: /qwen.*image|wanx|tongyi/i, image: 835, prompt: 830, visual: 830, typography: 790 },
  { pattern: /stable[-_ ]?diffusion|sdxl|stability/i, image: 805, prompt: 790, visual: 810, typography: 690 },
  { pattern: /midjourney/i, image: 860, prompt: 820, visual: 890, typography: 700 },
  { pattern: /minimax|hunyuan|kolors/i, image: 805, prompt: 790, visual: 805, typography: 700 },
  { pattern: /agnes/i, image: 740, prompt: 730, visual: 745, typography: 650 },
];

function normalizeModelName(modelName = '') {
  return String(modelName || '')
    .trim()
    .replace(/^.*\//, '')
    .toLowerCase();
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

function normalizeManualRankings(value) {
  let input = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try { input = JSON.parse(trimmed); } catch { input = trimmed; }
    }
  }

  const items = Array.isArray(input) ? input : parseDelimitedList(input);
  const seen = new Set();
  return items
    .map(item => normalizeModelName(item))
    .filter(item => {
      if (!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
}

function buildManualRankMap(manualRankings = []) {
  const map = new Map();
  normalizeManualRankings(manualRankings).forEach((model, index) => {
    if (!map.has(model)) map.set(model, index);
  });
  return map;
}

function versionBonus(name) {
  const matches = [...String(name || '').matchAll(/(?:^|[^a-z])v?(\d+)(?:\.(\d+))?/gi)];
  if (matches.length === 0) return 0;
  const versions = matches
    .map(match => Number(match[1] || 0) * 10 + Number(match[2] || 0))
    .filter(Number.isFinite);
  if (versions.length === 0) return 0;
  return Math.min(55, Math.max(...versions));
}

function parameterBonus(name) {
  const match = String(name || '').match(/(\d+)\s*b\b/i);
  if (!match) return 0;
  const size = Number(match[1]);
  if (size >= 400) return 45;
  if (size >= 100) return 32;
  if (size >= 70) return 24;
  if (size >= 32) return 16;
  if (size >= 14) return 8;
  if (size <= 8) return -35;
  return 0;
}

function tierAdjustment(name) {
  const value = String(name || '').toLowerCase();
  let score = 0;
  if (/\bopus\b|ultra|max|pro\b/.test(value)) score += 28;
  if (/sonnet|plus|turbo/.test(value)) score += 12;
  if (/flash|mini|lite|haiku|small|nano/.test(value)) score -= 70;
  if (/preview|experimental|beta/.test(value)) score -= 8;
  return score;
}

function seededBase(name) {
  const override = KNOWN_MODEL_OVERRIDES.find(item => item.pattern.test(name));
  if (override) return override;
  return SEEDED_FAMILIES.find(item => item.pattern.test(name)) || { base: 700, reasoning: 700, writing: 700, vision: 600 };
}

function imageSeededBase(name) {
  const override = IMAGE_MODEL_OVERRIDES.find(item => item.pattern.test(name));
  if (override) return override;
  return IMAGE_SEEDED_FAMILIES.find(item => item.pattern.test(name)) || { image: 700, prompt: 700, visual: 700, typography: 620 };
}

function clampScore(value) {
  return Math.max(100, Math.min(1200, Math.round(value)));
}

function scoreModel(modelName = '', extra = {}) {
  const normalized = normalizeModelName(modelName);
  const base = seededBase(normalized);
  const adjustment = versionBonus(normalized) + parameterBonus(normalized) + tierAdjustment(normalized);
  const isVisionHint = /vision|vl|omni|4o|gemini|claude|multimodal/i.test(normalized);
  const visionHintBonus = isVisionHint ? 25 : 0;

  return {
    model: String(modelName || ''),
    normalized,
    general_score: clampScore((base.base ?? 700) + adjustment + Number(extra.general_score || 0)),
    reasoning_score: clampScore((base.reasoning ?? base.base ?? 700) + adjustment + Number(extra.reasoning_score || 0)),
    writing_score: clampScore((base.writing ?? base.base ?? 700) + adjustment + Number(extra.writing_score || 0)),
    vision_score: clampScore((base.vision ?? 600) + adjustment + visionHintBonus + Number(extra.vision_score || 0)),
    freshness_score: clampScore(650 + versionBonus(normalized) * 4 + Number(extra.freshness_score || 0)),
    confidence: extra.confidence || (KNOWN_MODEL_OVERRIDES.some(item => item.pattern.test(normalized)) ? 'seeded' : 'inferred'),
  };
}

function scoreImageModel(modelName = '', extra = {}) {
  const normalized = normalizeModelName(modelName);
  const base = imageSeededBase(normalized);
  const adjustment = versionBonus(normalized) + tierAdjustment(normalized);
  const isReferenceOrEditHint = /edit|kontext|reference|inpaint|outpaint|control|composition/i.test(normalized);
  const referenceBonus = isReferenceOrEditHint ? 18 : 0;

  return {
    model: String(modelName || ''),
    normalized,
    image_score: clampScore((base.image ?? 700) + adjustment + referenceBonus + Number(extra.image_score || 0)),
    prompt_adherence_score: clampScore((base.prompt ?? base.image ?? 700) + adjustment + referenceBonus + Number(extra.prompt_adherence_score || 0)),
    visual_quality_score: clampScore((base.visual ?? base.image ?? 700) + adjustment + Number(extra.visual_quality_score || 0)),
    typography_score: clampScore((base.typography ?? 620) + Math.floor(adjustment / 2) + Number(extra.typography_score || 0)),
    freshness_score: clampScore(650 + versionBonus(normalized) * 4 + Number(extra.freshness_score || 0)),
    confidence: extra.confidence || (IMAGE_MODEL_OVERRIDES.some(item => item.pattern.test(normalized)) ? 'seeded' : 'inferred'),
  };
}

function capabilityScore(scores, capability = 'general') {
  if (capability === 'reasoning') return scores.reasoning_score;
  if (capability === 'writing') return scores.writing_score;
  if (capability === 'vision') return scores.vision_score;
  return scores.general_score;
}

function compareModels(a, b, capability = 'general') {
  return capabilityScore(scoreModel(a), capability) - capabilityScore(scoreModel(b), capability);
}

function compareImageModels(a, b) {
  return scoreImageModel(a).image_score - scoreImageModel(b).image_score;
}

function modelVisionSupported(provider, model) {
  const marked = new Set(parseDelimitedList(provider.vision_models));
  if (marked.has(model)) return true;
  const results = provider.vision_check_results && typeof provider.vision_check_results === 'object'
    ? provider.vision_check_results
    : {};
  return results[model]?.supported === true;
}

function expandProviderModelCandidates(providers = [], options = {}) {
  const requireVision = !!options.requireVision;
  const capability = options.capability || (requireVision ? 'vision' : 'general');
  return providers
    .filter(provider => provider && provider.enabled !== false)
    .flatMap(provider => parseDelimitedList(provider.model).map(model => ({ provider, model })))
    .filter(candidate => !requireVision || modelVisionSupported(candidate.provider, candidate.model))
    .map(candidate => ({
      ...candidate,
      scores: scoreModel(candidate.model),
      capabilityScore: capabilityScore(scoreModel(candidate.model), capability),
    }))
    .sort((a, b) => b.capabilityScore - a.capabilityScore || b.scores.general_score - a.scores.general_score);
}

function buildModelRankingRows(providers = [], options = {}) {
  const manualRankMap = buildManualRankMap(options.manualRankings);
  const rows = new Map();

  providers
    .filter(provider => provider && provider.enabled !== false)
    .forEach(provider => {
      parseDelimitedList(provider.model).forEach(model => {
        const key = normalizeModelName(model);
        if (!key) return;
        const scores = scoreModel(model);
        const existing = rows.get(key);
        if (existing) {
          if (!existing.providers.includes(provider.name)) existing.providers.push(provider.name);
          existing.provider_ids.push(provider.id);
          if (scores.general_score > existing.scores.general_score) {
            existing.model = model;
            existing.scores = scores;
            existing.confidence = scores.confidence;
          }
          return;
        }

        const manualIndex = manualRankMap.has(key) ? manualRankMap.get(key) : null;
        rows.set(key, {
          key,
          model,
          providers: provider.name ? [provider.name] : [],
          provider_ids: [provider.id],
          scores,
          manual_rank: manualIndex === null ? null : manualIndex + 1,
          confidence: scores.confidence,
          source: manualIndex === null ? 'auto' : 'manual',
        });
      });
    });

  return Array.from(rows.values()).sort((a, b) => {
    const aManual = a.manual_rank ?? Infinity;
    const bManual = b.manual_rank ?? Infinity;
    if (aManual !== bManual) return aManual - bManual;
    return b.scores.general_score - a.scores.general_score
      || b.scores.reasoning_score - a.scores.reasoning_score
      || a.model.localeCompare(b.model);
  });
}

function buildImageModelRankingRows(providers = [], options = {}) {
  const manualRankMap = buildManualRankMap(options.manualRankings);
  const rows = new Map();

  providers
    .filter(provider => provider && provider.enabled !== false)
    .forEach(provider => {
      parseDelimitedList(provider.model).forEach(model => {
        const key = normalizeModelName(model);
        if (!key) return;
        const scores = scoreImageModel(model);
        const existing = rows.get(key);
        if (existing) {
          if (!existing.providers.includes(provider.name)) existing.providers.push(provider.name);
          existing.provider_ids.push(provider.id);
          if (scores.image_score > existing.scores.image_score) {
            existing.model = model;
            existing.scores = scores;
            existing.confidence = scores.confidence;
          }
          return;
        }

        const manualIndex = manualRankMap.has(key) ? manualRankMap.get(key) : null;
        rows.set(key, {
          key,
          model,
          providers: provider.name ? [provider.name] : [],
          provider_ids: [provider.id],
          scores,
          manual_rank: manualIndex === null ? null : manualIndex + 1,
          confidence: scores.confidence,
          source: manualIndex === null ? 'auto' : 'manual',
        });
      });
    });

  return Array.from(rows.values()).sort((a, b) => {
    const aManual = a.manual_rank ?? Infinity;
    const bManual = b.manual_rank ?? Infinity;
    if (aManual !== bManual) return aManual - bManual;
    return b.scores.image_score - a.scores.image_score
      || b.scores.prompt_adherence_score - a.scores.prompt_adherence_score
      || b.scores.visual_quality_score - a.scores.visual_quality_score
      || a.model.localeCompare(b.model);
  });
}

function selectReviewerModel(providers = [], context = {}) {
  const capability = context.capability || (context.requireVision ? 'vision' : 'reasoning');
  const candidates = expandProviderModelCandidates(providers, {
    requireVision: context.requireVision,
    capability,
  });
  if (candidates.length === 0) return null;

  const creatorModel = context.creatorModel || '';
  const creatorScore = creatorModel ? capabilityScore(scoreModel(creatorModel), capability) : -Infinity;
  const manualRankMap = buildManualRankMap(context.manualRankings);
  const manualCandidates = candidates
    .filter(candidate => manualRankMap.has(normalizeModelName(candidate.model)))
    .sort((a, b) => {
      const aRank = manualRankMap.get(normalizeModelName(a.model));
      const bRank = manualRankMap.get(normalizeModelName(b.model));
      return aRank - bRank || b.capabilityScore - a.capabilityScore;
    });

  if (manualCandidates.length > 0) {
    const selected = manualCandidates[0];
    return {
      provider: selected.provider,
      model: selected.model,
      scores: selected.scores,
      reason: 'manual_override',
      creatorScore,
      reviewerScore: selected.capabilityScore,
      manualRank: manualRankMap.get(normalizeModelName(selected.model)) + 1,
    };
  }

  const stronger = candidates.find(candidate => candidate.capabilityScore > creatorScore);
  const selected = stronger || candidates[0];
  return {
    provider: selected.provider,
    model: selected.model,
    scores: selected.scores,
    reason: stronger ? 'stronger_model' : 'same_level_fallback',
    creatorScore,
    reviewerScore: selected.capabilityScore,
  };
}

async function updateModelRankingsFromOpenRouter(options = {}) {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const fetchImpl = options.fetchImpl || fetch;
  const url = options.url || DEFAULT_OPENROUTER_MODELS_URL;
  let response;
  try {
    response = await fetchImpl(url, { signal: createAIAgentRequestSignal(options.timeoutMs || 30000, { epoch: operationEpoch }) });
  } catch (err) {
    try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
    throw err;
  }
  if (!response.ok) throw new Error(`OpenRouter models request failed (${response.status})`);
  let data;
  try {
    data = await response.json();
  } catch (err) {
    try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
    throw err;
  }
  assertAIAgentEnabled({ epoch: operationEpoch });
  const models = (Array.isArray(data?.data) ? data.data : [])
    .map(item => {
      const id = item.id || item.slug || item.name || '';
      return {
        id,
        name: item.name || id,
        scores: scoreModel(id || item.name),
        source: 'openrouter',
      };
    })
    .filter(item => item.id)
    .sort((a, b) => b.scores.general_score - a.scores.general_score);

  return {
    source: 'openrouter',
    updated_at: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' '),
    models,
  };
}

module.exports = {
  DEFAULT_OPENROUTER_MODELS_URL,
  scoreModel,
  scoreImageModel,
  compareModels,
  compareImageModels,
  expandProviderModelCandidates,
  buildModelRankingRows,
  buildImageModelRankingRows,
  normalizeManualRankings,
  selectReviewerModel,
  updateModelRankingsFromOpenRouter,
};
