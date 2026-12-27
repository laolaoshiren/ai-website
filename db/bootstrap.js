/**
 * 一键启动脚本
 * 自动初始化数据库、准备安全的管理员首次设置、迁移旧配置
 */
const {
  initDb,
  addAIProvider,
  getAIProviders,
  setSetting,
  getSetting,
  getAdmin,
  saveDb,
} = require('./database');
const {
  ADMIN_SETUP_TOKEN_HASH_SETTING,
  ADMIN_SETUP_TOKEN_CREATED_AT_SETTING,
  generateAdminSetupToken,
  hashAdminSetupToken,
  isInsecureDefaultAdmin,
} = require('../utils/admin-security');

function prepareAdminSetup() {
  const admin = getAdmin();
  if (isInsecureDefaultAdmin(admin)) {
    admin.password = '';
    admin.setup = false;
    admin.auth_version = (parseInt(admin.auth_version, 10) || 0) + 1;
    setSetting('_sessions', '{}');
    console.log('⚠️  检测到不安全的默认后台密码，已强制重新初始化');
  }

  if (admin.setup) {
    if (getSetting(ADMIN_SETUP_TOKEN_HASH_SETTING)) setSetting(ADMIN_SETUP_TOKEN_HASH_SETTING, '');
    if (getSetting(ADMIN_SETUP_TOKEN_CREATED_AT_SETTING)) setSetting(ADMIN_SETUP_TOKEN_CREATED_AT_SETTING, '');
    return;
  }

  const configuredToken = String(process.env.ADMIN_SETUP_TOKEN || '').trim();
  if (configuredToken && configuredToken.length < 20) {
    throw new Error('ADMIN_SETUP_TOKEN 至少需要 20 个字符');
  }
  const setupToken = configuredToken || generateAdminSetupToken();
  setSetting(ADMIN_SETUP_TOKEN_HASH_SETTING, hashAdminSetupToken(setupToken));
  setSetting(ADMIN_SETUP_TOKEN_CREATED_AT_SETTING, String(Date.now()));
  setSetting('_sessions', '{}');
  saveDb();

  if (configuredToken) {
    console.log('🔐 后台尚未初始化，请使用 ADMIN_SETUP_TOKEN 完成首次设置');
  } else {
    console.log(`🔐 一次性后台初始化令牌（60 分钟有效）: ${setupToken}`);
    console.log('   请访问 /admin/setup，完成后该令牌立即失效');
  }
}

async function bootstrap() {
  await initDb();
  prepareAdminSetup();

  // 在服务进程中一次性读取环境变量，避免容器预启动进程先恢复了主库。
  let imported = false;
  const siteUrl = getSetting('site_url');
  if (process.env.SITE_URL && (!siteUrl || siteUrl === 'http://localhost:3000')) {
    setSetting('site_url', process.env.SITE_URL);
    if (process.env.SITE_TITLE) setSetting('site_title', process.env.SITE_TITLE);
    if (process.env.SITE_DESCRIPTION) setSetting('site_description', process.env.SITE_DESCRIPTION);
    imported = true;
    console.log('✅ 从环境变量导入网站设置');
  }

  // 检查是否有 AI 提供商
  if (getAIProviders().length === 0) {
    // 检查环境变量
    const envKey = process.env.AI_API_KEY;
    const envUrl = process.env.AI_BASE_URL || 'https://api.openai.com/v1';
    const envModel = process.env.AI_MODEL || 'gpt-4o';
    const envName = process.env.AI_NAME || 'AI Provider';

    if (envKey) {
      addAIProvider({ name: envName, base_url: envUrl, api_key: envKey, model: envModel });
      console.log(`✅ 从环境变量添加提供商: ${envModel}`);
      setSetting('ai_loop_enabled', '1');
      imported = true;
    } else {
      console.log('');
      console.log('⚠️  没有配置 AI 提供商！请通过以下方式之一配置:');
      console.log('   1. 设置环境变量: AI_API_KEY=你的key npm start');
      console.log('   2. 访问 http://localhost:3000/admin/providers 手动添加');
      console.log('');
    }
  }
  if (imported) saveDb();
}

module.exports = { bootstrap, prepareAdminSetup };
