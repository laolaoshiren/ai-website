// 词面证据比对。仅证明采集片段里存在对应表述，不保证原文正确，也不推断因果。
const { createHash } = require('node:crypto');
const { normalizeSource } = require('../ai/research');
const DAY = 86400000;
const CLAIM = /(?:19|20)\d\d(?:年\d{1,2}月(?:\d{1,2}日)?|[-/.]\d{1,2}[-/.]\d{1,2})|(?:\bv|版本|version)\s*\d+(?:\.\d+){1,3}(?:-[a-z0-9]+)?|(?:[A-Z][\w+-]{1,24}[- ]?)\d+\.\d+(?:\.\d+)?|(?:[$¥€]\s*)?\d+(?:,\d{3})*(?:\.\d+)?\s*(?:个百分点|%|(?:万亿|亿|万|千)?(?:美元|人民币|欧元|日元|港元|英镑|元|人次|人|户|家|台|辆|枚|吨|件|次|份|条|个用户|个样本|tokens?)|(?:万亿|亿|万)|倍|天|小时|分钟|毫秒|微秒|秒|[kmgtp]i?b|[kmgt]?w|ms|[kmgt]hz|公里|千米|平方米)|[$¥€]\s*\d+(?:,\d{3})*(?:\.\d+)?|(?:表示|指出|宣称|称|透露|说|宣布)[：:\s]*[“"]([^”"\n]{5,150})[”"]/giu;
const METRIC = /营业收入|营收|净利润|毛利润|毛利率|利润|净利|营业额|销售额|销量|交付量|出货量|产量|市值|估值|融资|成本|价格|单价|市场份额|用户数|准确率|错误率|延迟|时延|功耗|吞吐量|支出|研发投入|投资额|订单量/;
const DIRECTION = /增至|升至|降至|降为|提高到|增长|上涨|上升|增加|提升|提高|下滑|下降|减少|下跌|降低|下调|降价|涨价|缩短|延长/;
const EXPECTED = /预计|有望|预测|估计|目标|可能|或将|计划|预期|力争/;
const NEGATIVE = /并未|未能|没有|并非|未达|否认|不超过|不足|不到|低于/;

function visibleText(page) {
  const body = String(page.content_html || page.content_md || '')
    .replace(/<(pre|code|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|li|h[1-6]|td|section)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/~~~[\s\S]*?~~~|\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60]*\x60/g, ' ')
    .replace(/https?:\/\/[^\s)）<>]+/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&quot;/gi, '"').replace(/&#(?:37|x25);/gi, '%');
  return [page.title, page.summary, page.seo_title, page.seo_description, body].filter(Boolean).join('\n');
}

function compact(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, '').replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/营业收入/g, '营收').replace(/时延/g, '延迟').replace(/毫秒/g, 'ms')
    .replace(/(?:上升|增加|上涨|提高|提升|涨价|延长)/g, '增长')
    .replace(/(?:下滑|减少|下跌|降低|下调|降价|缩短)/g, '下降');
}

function claims(text) {
  const found = [];
  const unique = new Set();
  for (const raw of text.normalize('NFKC').split(/[。；;！？!?\n，]|,(?!\d{3})/)) {
    for (const match of raw.matchAll(CLAIM)) {
      const quote = !!match[1];
      const key = compact(match[1] || match[0]);
      const context = raw.slice(Math.max(0, match.index - 70), match.index + match[0].length + 44).trim();
      const signature = key + '\n' + compact(context);
      if (unique.has(signature)) continue;
      unique.add(signature);
      found.push({ key, context, quote, claim: match[0] });
      if (found.length >= 100) return found;
    }
  }
  return found;
}

function contextMatches(claim, source) {
  if (claim.key !== source.key || claim.quote !== source.quote) return false;
  const a = compact(claim.context);
  const b = compact(source.context);
  if (a === b) return true;
  for (const check of [EXPECTED, NEGATIVE]) if (check.test(a) !== check.test(b)) return false;
  for (const check of [METRIC, DIRECTION, /同比|环比/, /(?:19|20)\d\d年(?:第?[一二三四1-4]季度)?/]) {
    const term = a.match(check)?.[0];
    if (term && term !== b.match(check)?.[0]) return false;
  }
  const subject = a.match(/[\p{Script=Han}a-z0-9]{1,16}(?:公司|集团|银行|科技|大学|研究院|实验室|汽车)/u)?.[0];
  if (subject && !b.includes(subject.replace(/^.*(?:根据|据悉|来自|据|显示|关于|报道|披露|称)/, ''))) return false;
  const before = a.split(METRIC)[0].replace(/^.*(?:根据|来自|关于|显示|据|称)/, '')
    .replace(/(的|本季|今年|去年|第三季度|上半年|下半年|今天|今日|已|共|为|宣布|获得)+$/g, '');
  if (a.match(METRIC) && /^[\p{Script=Han}a-z]{2,12}$/u.test(before) && !b.includes(before)) return false;
  for (const word of a.match(/[a-z][a-z0-9-]{2,}/g) || []) {
    if (!claim.key.includes(word) && !b.includes(word)) return false;
  }
  if (claim.quote) return true;
  const context = a.replace(claim.key, '');
  if (context.length < 2) return false;
  for (let i = 0; i < context.length - 1; i++) {
    if (b.includes(context.slice(i, i + 2))) return true;
  }
  return false;
}

function timely(claim, item, now) {
  const published = Date.parse(item.date);
  if (Number.isFinite(published) && published > now + 3600000) return false;
  const text = claim.context;
  const days = /今天|今日|刚刚|昨天|昨日/.test(text) ? 2 : /本周|近日/.test(text) ? 7 :
    /最新|本月|近期/.test(text) ? 31 : 0;
  return !days || (Number.isFinite(published) && now - published <= days * DAY);
}

function savedSources(page) {
  try {
    const values = typeof page.source_urls === 'string' ? JSON.parse(page.source_urls) : page.source_urls;
    return Array.isArray(values) ? values : [];
  } catch { return []; }
}

function evidenceSignature(page) {
  return createHash('sha256').update(JSON.stringify([page.title, page.summary, page.seo_title || '',
    page.seo_description || '', page.content_html || page.content_md, page.source_urls])).digest('hex');
}

function auditEvidence(page, sources = savedSources(page), now = Date.now()) {
  const materials = sources.slice(0, 8).map(normalizeSource).filter(row => row?.snippet)
    .map(row => ({ ...row, claims: claims(row.snippet) }));
  const statements = claims(visibleText(page));
  const matches = [], missing = [];
  for (const statement of statements) {
    let linked = false;
    for (const item of materials) {
      if (!timely(statement, item, now)) continue;
      const match = item.claims.find(other => contextMatches(statement, other));
      if (!match) continue;
      matches.push({ claim: statement.claim, context: statement.context, passage: match.context, url: item.url });
      linked = true;
      break;
    }
    if (!linked) missing.push({ claim: statement.claim, context: statement.context });
  }
  if (statements.length >= 100) missing.push({ claim: '超过可核对数量', context: '请缩小主题' });
  return {
    status: missing.length ? 'unsupported' : matches.length ? 'matched' : 'no_claims',
    total: statements.length, supported: matches.length, checked_at: now, signature: evidenceSignature(page),
    matches: matches.slice(0, 24), missing: missing.slice(0, 12),
  };
}

module.exports = { auditEvidence, evidenceSignature, savedSources };
