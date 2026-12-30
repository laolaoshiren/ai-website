const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const { auditEvidence } = require('../utils/evidence');
const { collectArticleSources, checkPublication, buildPublicationCatalog } = require('../utils/publication');
const { buildQualityRetryGuidance } = require('../ai/writer');
test.before(initTestDb);

function inspect(claim, text, extra = {}) {
  return auditEvidence({ content_html: '<p>' + claim + '</p>' }, [
    { url: 'https://company.example/report', title: '公开资料', snippet: text, ...extra },
  ]);
}

test('numbers must refer to the same subject, metric, amount, period and direction in the evidence', () => {
  const claim = '甲公司营收同比增长 12.5％';
  for (const wrong of [
    '乙公司营收同比增长12.5%', '甲公司利润同比增长12.5%，营收同比增长3%',
    '甲公司营收同比下降12.5%', '甲公司营收环比增长12.5%', '甲公司营收同比增长112.5%',
    '甲公司营收同比增长12.5个百分点', '甲公司预计营收同比增长12.5%', '甲公司营收同比增长3%。天气湿度为12.5%。',
  ]) assert.equal(inspect(claim, wrong).status, 'unsupported', wrong);
  const match = inspect(claim, '甲公司营业收入同比上升了12.5%，现金流稳定。');
  assert.equal(match.status, 'matched');
  assert.equal(match.supported, 1);
  assert.equal(match.matches[0].url, 'https://company.example/report');
  assert.match(match.matches[0].passage, /营业收入/);
  assert.equal(inspect('北辰科技融资 5 亿元', '北辰科技融资5亿美元').status, 'unsupported');
  assert.equal(inspect('北辰科技融资 5 亿元', '北辰科技融资5亿元').status, 'matched');
});

test('version, measured quantity, date and direct quotes are separately grounded, examples in code are ignored', () => {
  const text = '飞舟系统于2026年5月2日发布，飞舟系统 v2.8 版本延迟降至 38 毫秒。负责人表示：“我们只向内部团队开放测试”。';
  const report = inspect(text, text);
  assert.equal(report.total, 4);
  assert.equal(report.status, 'matched');
  for (const claim of ['飞舟系统于2026年5月3日发布', '飞舟系统 v2.9 版本', '飞舟系统延迟降至 39 毫秒', '负责人表示：“我们只向公众开放测试”']) {
    assert.equal(inspect(claim, text).status, 'unsupported', claim);
  }
  assert.equal(inspect('示例<code>50%</code><pre>113万元</pre><a href="https://a.example/45%">链接</a>', '').total, 0);
});

test('a title-only result, a pasted hyperlink or an undated old clipping cannot certify a new claim', () => {
  const claim = '星辉公司今天宣布获得 2 亿元融资';
  assert.equal(inspect(claim, '', { title: claim }).status, 'unsupported');
  assert.equal(inspect(claim, claim, { date: '2020-11-02' }).status, 'unsupported');
  assert.equal(inspect(claim, claim, { date: new Date().toISOString() }).status, 'matched');
  assert.equal(inspect(claim, claim).status, 'unsupported');
  assert.equal(inspect(claim, claim, { url: 'javascript:alert(1)' }).status, 'unsupported');
});

test('failed claims block the catalog even with relaxed SEO settings and give the next draft specific guidance', () => {
  const sources = collectArticleSources([{ url: 'https://company.example/report', title: '财报', snippet: '甲公司营收增长了3%' }]);
  const page = {
    id: 1, slug: 'revenue-report', category_id: 1, category_slug: 'finance', status: 'published',
    title: '甲公司营收增长 23% 的背后', summary: '营收变化的构成。'.repeat(12),
    content_html: '<p>' + '财报中的收入变化值得研究。'.repeat(100) + '</p>', source_urls: JSON.stringify(sources),
  };
  page.fact_check = auditEvidence(page, sources);
  assert.ok(checkPublication(page, { generated: true, sources }).includes('unsupported_claim'));
  const catalog = buildPublicationCatalog([page], { indexing_quality_gate_enabled: '0' });
  assert.equal(catalog.articles.length, 0);
  assert.equal(catalog.summary.counts.unsupported_claim, 1);
  const retry = buildQualityRetryGuidance({ ...page, last_error: 'publication_gate:unsupported_claim' });
  assert.match(retry, /23%/);
  const passed = { ...page, title: '甲公司营收增长 3% 的背后' };
  passed.fact_check = auditEvidence(passed, sources);
  assert.equal(passed.fact_check.status, 'matched');
  assert.equal(buildPublicationCatalog([passed], { indexing_quality_gate_enabled: '0' }).articles.length, 1);
  assert.ok(checkPublication({ ...passed, title: page.title }).includes('unsupported_claim'));
  assert.ok(checkPublication({ ...passed, content_html: passed.content_html + '<a href="https://unknown.example/">资料</a>' }).includes('unknown_reference'));
});
