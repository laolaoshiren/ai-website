/**
 * 站点地图、RSS 与 robots 由公开路由实时提供。定时任务只负责检查和补偿。
 */
const { assertAIAgentEnabled, getAIAgentRuntimeEpoch } = require('./agent-control');
const { getPublicationCatalog } = require('../utils/publication');
const { drainIndexQueue } = require('../utils/search-engine-submit');
const { inspectSite } = require('../utils/search-console');
const { collectPerformance } = require('../utils/search-feedback');

async function updateSEO() {
  const epoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch });
  await drainIndexQueue({ epoch });
  assertAIAgentEnabled({ epoch });
  const inspection = await inspectSite();
  assertAIAgentEnabled({ epoch });
  const performance = await collectPerformance();
  assertAIAgentEnabled({ epoch });
  const { summary } = getPublicationCatalog();
  return { pages: summary.eligible, blocked: summary.blocked, inspection, performance };
}

module.exports = { updateSEO };
