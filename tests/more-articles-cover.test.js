const test = require('node:test');
const assert = require('node:assert/strict');
const ejs = require('ejs');
const path = require('node:path');

test('initial and fetched rows use the same cover gate, timestamps and escaped titles', async () => {
  const article = {
    title: '<b>一篇文章</b>', slug: 'sample-article', published_at: '2026-10-15 10:12:00',
    card_image: '/generated-images/ok.png', image_review_status: 'pass',
  };
  const views = path.join(__dirname, '../views/partials');
  const single = await ejs.renderFile(path.join(views, 'article-card.ejs'), { article });
  const batch = await ejs.renderFile(path.join(views, 'article-batch.ejs'), {
    articles: [article, { ...article, slug: 'another', card_image: '/unapproved.png', image_review_status: 'failed' }],
  });
  assert.ok(batch.includes(single));
  assert.match(batch, /card-media/);
  assert.match(batch, /generated-images\/ok.png/);
  assert.match(batch, /2026-10-15 10:12:00/);
  assert.doesNotMatch(batch, /unapproved.png|<b>一篇文章/);
});

