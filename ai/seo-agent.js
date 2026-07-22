/**
 * SEO Agent - 技术 SEO 优化
 */
const fs = require('fs');
const path = require('path');
const { callAIForJSON } = require('./client');
const { getSEOPrompt } = require('./prompts');
const { getPublishedPages, getCategories } = require('../db/database');
const { getConfig } = require('../config');
const { assertAIAgentEnabled, isAIAgentDisabledError, getAIAgentRuntimeEpoch } = require('./agent-control');
const {
  buildSitemapIndex,
  buildCategorySitemap,
  buildArticleSitemap,
  buildImageSitemap,
  buildRobotsTxt,
  encodeSlug,
  escapeXml,
  filterIndexableArticles,
} = require('../utils/seo');

async function updateSEO() {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const pages = getPublishedPages(1000);
  const categories = getCategories();
  const config = getConfig();
  const siteUrl = config.site_url || 'http://localhost:3000';

  // 同时更新 sitemap 和 robots.txt（这些可以本地生成，不需要 AI）
  generateSitemaps(pages, categories, config, siteUrl);
  generateRobotsTxt(siteUrl);
  generateRSS(filterIndexableArticles(pages, { config }), config, siteUrl);

  // 可选：让 AI 分析 SEO 问题
  if (pages.length > 5) {
    try {
      const messages = getSEOPrompt(pages, categories, siteUrl);
      const { data, model, tokensUsed, provider } = await callAIForJSON(messages, {
        taskType: 'seo_update',
        maxTokens: 4096,
      });
      assertAIAgentEnabled({ epoch: operationEpoch });

      // 处理 AI 返回的 SEO 问题
      if (data.seo_issues) {
        const { updatePage } = require('../db/database');
        for (const issue of data.seo_issues) {
          const page = pages.find(p => p.slug === issue.page_slug);
          if (page && issue.fix) {
            // 记录建议，但不自动修改（避免破坏内容）
            console.log(`SEO 建议 [${issue.page_slug}]: ${issue.issue} → ${issue.fix}`);
          }
        }
      }
      return { pages: pages.length, model, tokensUsed, provider, issues: data.seo_issues?.length || 0 };
    } catch (err) {
      if (isAIAgentDisabledError(err)) throw err;
      console.error('SEO Agent 分析失败（已跳过）:', err.message);
    }
  }

  return { pages: pages.length };
}

function writePublicFile(name, content) {
  fs.writeFileSync(path.join(__dirname, '..', 'public', name), content, 'utf8');
}

function generateSitemaps(pages, categories, config, siteUrl) {
  writePublicFile('sitemap.xml', buildSitemapIndex({ siteUrl }));
  writePublicFile('sitemap-index.xml', buildSitemapIndex({ siteUrl }));
  writePublicFile('sitemap-categories.xml', buildCategorySitemap({ siteUrl, categories }));
  writePublicFile('sitemap-articles.xml', buildArticleSitemap({ siteUrl, articles: pages, config }));
  writePublicFile('sitemap-images.xml', buildImageSitemap({ siteUrl, articles: pages, config }));
}

function generateRobotsTxt(siteUrl) {
  writePublicFile('robots.txt', buildRobotsTxt({ siteUrl }));
}

function generateRSS(pages, config, siteUrl) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>\n';
  xml += `  <title>${escapeXml(config.site_title || 'AI 智能网站')}</title>\n`;
  xml += `  <link>${siteUrl}</link>\n`;
  xml += `  <description>${escapeXml(config.site_description || '')}</description>\n`;
  xml += `  <language>${config.site_language || 'zh-CN'}</language>\n`;
  xml += `  <atom:link href="${siteUrl}/rss.xml" rel="self" type="application/rss+xml"/>\n`;
  for (const page of pages.slice(0, 20)) {
    xml += '  <item>\n';
    xml += `    <title>${escapeXml(page.title)}</title>\n`;
    xml += `    <link>${siteUrl}/article/${encodeSlug(page.slug)}</link>\n`;
    xml += `    <guid isPermaLink="true">${siteUrl}/article/${encodeSlug(page.slug)}</guid>\n`;
    xml += `    <description>${escapeXml(page.summary || '')}</description>\n`;
    if (page.published_at) xml += `    <pubDate>${new Date(page.published_at).toUTCString()}</pubDate>\n`;
    xml += '  </item>\n';
  }
  xml += '</channel></rss>';

  const filePath = path.join(__dirname, '..', 'public', 'rss.xml');
  fs.writeFileSync(filePath, xml, 'utf8');
}

module.exports = { updateSEO };
