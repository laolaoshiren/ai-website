function cleanText(value) {
  return String(value || '').trim().toLowerCase();
}

function keywordTokens(article = {}) {
  return String(article.seo_keywords || '')
    .split(/[,，、]/)
    .map(cleanText)
    .filter(Boolean);
}

function titleTokens(article = {}) {
  return Array.from(new Set(
    cleanText(article.title)
      .match(/[a-z0-9+#.-]{3,}|[\u4e00-\u9fa5]{2,}/g) || []
  ));
}

const tokens = new WeakMap();
function describe(article) {
  const previous = tokens.get(article);
  if (previous && previous.rawTitle === article.title && previous.rawKeywords === article.seo_keywords) return previous;
  const info = {
    rawTitle: article.title, rawKeywords: article.seo_keywords, title: cleanText(article.title),
    words: new Set(titleTokens(article)), keywords: keywordTokens(article),
  };
  tokens.set(article, info);
  return info;
}

function relationScore(current, candidate) {
  let score = 0;
  const from = describe(current);
  const to = describe(candidate);

  if (current.category_id && candidate.category_id === current.category_id) score += 8;

  for (const keyword of from.keywords) {
    if (to.keywords.includes(keyword)) score += 8;
    else if (keyword.length >= 3 && to.title.includes(keyword)) score += 6;
  }

  for (const token of from.words) {
    if (to.words.has(token)) score += 2;
  }

  score += Math.min(Number(candidate.view_count || 0) / 100, 3);
  return score;
}

function buildArticleRelations(article, allArticles = [], options = {}) {
  const relatedLimit = options.relatedLimit || 3;
  const pathLimit = options.pathLimit || 4;
  const limit = Math.max(relatedLimit, pathLimit);
  const best = [];
  const current = article || {};
  const compare = (a, b) => b.score - a.score ||
    String(b.page.published_at || '').localeCompare(String(a.page.published_at || '')) ||
    Number(b.page.view_count || 0) - Number(a.page.view_count || 0);
  for (const page of allArticles) {
    if (!page || page.id === current.id || (page.status && page.status !== 'published')) continue;
    const score = relationScore(current, page);
    if (score <= 0 || (best.length >= limit && score < best[limit - 1].score)) continue;
    const item = { page, score };
    const index = best.findIndex(other => compare(item, other) < 0);
    if (index >= 0) best.splice(index, 0, item);
    else if (best.length < limit) best.push(item);
    if (best.length > limit) best.pop();
  }
  const candidates = best.map(item => item.page);

  return {
    relatedArticles: candidates.slice(0, relatedLimit),
    topicPath: candidates.slice(0, pathLimit),
  };
}

module.exports = {
  buildArticleRelations,
  relationScore,
};
