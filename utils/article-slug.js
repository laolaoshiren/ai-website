const { slugify } = require('../ai/utils');

function allocateArticleSlug(title, id, occupied) {
  const base = slugify(String(title || '')) || 'article-' + id;
  let slug = base;
  if (occupied.has(slug)) slug = base + '-' + id;
  for (let suffix = 2; occupied.has(slug); suffix++) slug = base + '-' + id + '-' + suffix;
  return slug;
}

// 仅为没有地址的旧记录分配一次地址。所有状态的已用地址都保留。
function repairMissingArticleSlugs(pages) {
  const occupied = new Set(pages.map(page => page.slug));
  let repaired = 0;
  for (const page of pages) {
    if (String(page.slug || '').trim()) continue;
    page.slug = allocateArticleSlug(page.title, page.id, occupied);
    occupied.add(page.slug);
    repaired++;
  }
  return repaired;
}

module.exports = { allocateArticleSlug, repairMissingArticleSlugs };
