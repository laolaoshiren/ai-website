# 🤖 AI 智能网站 - 完全由 AI 驱动的自动运营网站系统

一个**零人工干预**的 AI 驱动网站系统。通过多 Agent 协同工作，自动规划栏目、联网搜索最新资讯、撰写和润色文章、生成文章配图、优化 SEO、分析流量数据、持续自我改进。

**🌐 在线演示：** https://aiweb.bt199.com

## 🚀 一键安装

在一台新 Linux 服务器上执行下面一条命令，即可用 Docker 自动部署项目：

```bash
curl -fsSL https://raw.githubusercontent.com/laolaoshiren/ai-website/master/install.sh | sudo bash
```

运行后只会询问是否需要自动设置反代域名。输入域名会自动启用 Caddy HTTPS 反向代理；直接回车则跳过反代，只通过服务器 `3001` 端口访问。安装脚本只负责把系统跑起来，其余网站设置、AI 提供商、Tavily、生图等配置都进入后台完成。

Docker 一键安装会同时安装“后台网页更新执行器”。之后进入后台 `系统更新`，即可检测当前服务器是否为 GitHub 最新版；发现新版本时可直接点击更新，无需再登录服务器执行命令。

## ✨ 核心特性

### 🧠 多 Agent 协同系统（13 个角色）

| 角色 | 职责 |
|---|---|
| 🏢 站长 | 统筹全局，启动冷启动，故障恢复协调 |
| 🧠 规划师 | 分析热点，规划栏目和内容计划 |
| 📡 新闻采集 | 多引擎搜索获取最新资讯 |
| ✍️ 写手 | 基于最新资讯撰写文章 |
| 🔍 审核 | 审查文章质量后发布 |
| ✏️ 编辑 | 润色和优化现有文章 |
| 🖼️ 配图设计师 | 根据文章内容设计配图提示词并调用生图模型 |
| 👁️ 配图审核员 | 审核图片可用性、相关性和基础质量 |
| 📊 SEO 专家 | 深度 SEO 审计，指导维护策略 |
| 👤 测评员 | 渲染七类页面，仅对有足够停留与阅读深度样本的文章提出复核建议 |
| 📈 分析师 | 分析流量数据，发现趋势 |
| 🔧 技术员 | 维护模板和系统 |
| ✨ 润色师 | 降低 AI 味、模板味和报告味，提升文章可读性 |

### ⚡ 两种工作模式

| 模式 | 说明 |
|------|------|
| 🧠 **智能模式** | 按定时任务调度，每天固定时间工作，省资源 |
| 🔥 **狂暴模式** | AI 无休止持续工作，1-10 档并发控制，档位越高产出越大 |

### 🔍 多引擎智能搜索

- **搜索引擎为主**：DuckDuckGo + Bing 并发搜索，零配置，支持任意主题
- **Tavily 为加强**：有 API Key 就用，支持多 Key 管理、验证和轮询使用
- **RSS 补充来源**：Bing News、Google News 及数据库中已托管的主题源
- **兜底策略**：Tavily 不可用时，仍会继续使用免费搜索引擎和 RSS，不阻塞采集 Agent
- 搜索词自动带上网站主题上下文，换个美食网站也能正常工作

### 📝 文章质量与配图

- **文章质量闸门**：发布前检测空内容、短内容、报告味、模板味和明显 AI 套话
- **自动重写**：质量未达标的草稿不会发布，会带着失败原因进入重写流程
- **MoA 写作模式**：可选开启，多模型候选聚合；失败时自动回退单模型写作
- **站标生成**：AI 可自动生成与网站主题相关的 SVG 站标
- **独立生图提供商**：文字 AI 与生图 AI 分开配置，互不污染用量和故障统计
- **自动文章配图**：系统判断文章是否需要配图，生成后必须通过审核才写入文章
- **缩略图优先**：首页和列表页使用缩略图，文章页才使用原图，降低加载压力
- **图片容错**：图片缺失、审核失败、提供商异常时自动降级为无图文章，不产生 404 配图

### 🛡️ 故障自动恢复

- AI 提供商故障时自动启动后台轮询（每 3 分钟检测）
- 恢复后自动触发补偿任务，补上错过的文章
- 管理后台实时显示故障状态和持续时间
- 容器重启后自动恢复上次的工作模式

### 资料、核对与自主修订

- 「内容维护」可查看采集资料、待复核文章、维护结果与决策。资料库按站点、主题、方向和语言隔离，保存最近使用的 1,200 条记录。默认优先复用 6 小时内的相关材料，检索失败时新闻最长可回看 1 天、专题资料 7 天。复用不改变采集时间。原文日期未知时不能作为旧文更新依据。
- 新 AI 稿件在文风审校之后、配图之前，核对标题、摘要、搜索元数据和正文中的数字、金额、日期、版本和直接引语。系统比对来源摘要的数值、单位和局部语境，未匹配的陈述会进入重写反馈。读者可以展开参考来源中的对照片段。匹配结果只说明摘要中出现过对应信息，不能替代独立事实调查。
- 心跳每轮最多执行一项有冷却时间的维护。文章复核优先使用有展现但点击少的页面、旧文建议和时间敏感主题。通常时效内容 30 天、其他文章 90 天进入候选，最近 7 天内修订的稿件暂不自动重写。没有更新且相关的材料则保留原稿，7 天后再看。写作、重写和资料核对通过后才替换原文，文章地址、栏目和首发时间保持不变。
- 编辑页可查看最近三版历史内容，全站最多保留 300 个版本。恢复前重新执行发布检查，保存后还可以恢复到此前版本。浏览数不随正文回退。不同标签页的冲突会阻止覆盖。
- 「用量与成本」按北京日期展示近 30 天数据，最多保留 30,000 组按天、模型、任务和文章归集的统计。在计价设置里按提供商与请求模型填写美元单价。文字用每百万 Token 的输入、缓存输入和输出价格，图片用每张图的价格。实际费用以提供商账单为准。未计价不等于免费，切换价格只对之后的调用生效。无可追溯用量的旧文章不补造历史账单。
- 详细决策、测试口径与长期方向见[运营评估与性能基准](docs/operations-review.md)。

### 搜索发现与收录诊断

后台「搜索与收录」分别显示通过站内检查的文章、推送回执、爬虫自报访问以及 Google 实际检查样本。收录由搜索引擎决定，站点需要能在公开域名正常访问。先确认反向代理和 CDN 对爬虫开放正文、图片、`/robots.txt` 和 `/sitemap.xml`。首页可填写 Google、Bing、百度的所有权验证标签值。

- 首页、栏目、文章、归档、搜索、RSS 和站点地图共用公开文章清单。站点地图每 5,000 条分片，直接提交 `/sitemap.xml`。有效的历史短网址不会被强制改写。
- IndexNow 通过共享入口通知参与的引擎。百度推送需配置站长平台提供的地址。已接收和等待密钥验证分开显示，限流或网络故障会按目的地退避重试，任务随数据库保存。AI 总开关关闭时不发请求，自动循环关闭时暂停后台补偿。
- 可选的 Google 实际收录抽查使用 [Search Console URL Inspection API](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect)。在 Google Cloud 启用 Search Console API，给服务账号授予对应站点的访问权限，将服务账号 JSON 放在项目外并只读挂载至容器。用 `GSC_SERVICE_ACCOUNT_FILE` 指定容器内文件路径，`GSC_PROPERTY` 填资源名，如 `https://example.com/` 或 `sc-domain:example.com`。默认只读。需要主动提交站点地图时才开 `GSC_SUBMIT_SITEMAP=1` 并授予相应权限。
- SEO 任务每轮最多抽查 10 个网址，7 天内不重复检查同一网址。保留最近 300 条结果，比例只代表样本。未授权时其余功能正常，站内不会把推送计入实际收录。
- 配置上述授权后，SEO 任务还会按太平洋日期读取截至 3 天前的 28 天 [Search Analytics](https://developers.google.com/webmaster-tools/v1/searchanalytics/query) 最终数据。网页、网页加查询词分别最多取 5,000 行，仅匹配当前域名可见文章。查询词只保留至少 8 次展现的短语用于选题参考。初始筛选阈值为页面展现至少 20 次、平均排名前 20、点击率低于 5%。超过 7 天的快照只展示，不参与决策。结果为接口返回的样本，不能代表全站流量。

### 🎨 前台模板系统

- **内置模板库**：默认模板、极光刊物、墨韵长卷、星港简报、流光科技媒体 GLM5.2、霓光博客
- **切换前检查**：用选定模板渲染首页、栏目、文章、归档、搜索、介绍和 404 页面，校验标题、正文、规范网址、索引标记、结构化数据和本地 CSS、JS 文件。没有公开文章时使用临时样稿。检查不调用 AI，不写入文章，也不修改模板文件。
- **后台切换**：管理员可在「模板设置」搜索、预览并切换前台模板
- **无损预览**：通过 `?preview_theme=<template-id>` 预览模板，不写入配置
- **失败兜底**：非默认模板渲染失败时，前台自动回退默认模板
- **明暗模式**：非默认模板必须支持亮色/暗色切换
- **模板开发手册**：见 `docs/template-development-manual.md`，新模板无需阅读全量源码即可开发

### 🔐 安全加固

- bcrypt 密码哈希（自动兼容升级旧 SHA-256）
- 随机 Session ID + CSRF token（覆盖后台管理表单）
- 登录限流（5 次失败锁定 15 分钟）
- Helmet 安全头 + API 速率限制
- SSRF 防护（禁止访问内网地址）
- 安全 Cookie（HttpOnly + SameSite + Secure）

### 📊 后台管理

- 暗色主题管理面板
- 文字 AI 提供商（多 provider + 多模型 + 负载均衡 + 故障转移 + 自动重试）
- 生图 AI 提供商（独立配置，多 Key，独立测试和故障统计）
- 文章/栏目 CRUD + 分页
- Agent 状态 + 日志 + 分页，并显示 AI 提供商和模型
- 工作模式切换（智能/狂暴）
- Tavily 搜索引擎多 Key 管理、保存、验证和轮询
- 前台模板设置、模板预览和模板切换
- 文章自动配图开关和图片清理参数
- 备份/还原（AI 提供商、广告、友情链接、Tavily KEY、网站设置）
- 系统更新：检测 GitHub 最新版，Docker 一键安装环境可从后台直接触发热更新
- 定时任务管理

### 💾 备份与还原

后台「备份还原」用于迁移或保存关键运营配置，当前支持：

| 选项 | 文件名 | 内容 |
|---|---|---|
| AI 提供商 | `ai-providers.json` | 文字 AI 提供商 + 生图 AI 提供商 |
| 广告 | `ads.json` | 后台广告配置 |
| 友情链接 | `friend-links.json` | 友情链接配置 |
| Tavily KEY | `tavily-keys.json` | Tavily 多 Key 配置 |
| 网站设置 | `site-settings.json` | 站点标题、描述、主题、模板、开关等设置 |

导出时可勾选需要的选项，系统会生成 ZIP 压缩包，每个选项是独立 JSON 文件。

导入时默认不显示任何还原项。管理员先选择 ZIP 或单个 JSON 文件，系统会自动识别文件中可还原的项目，再显示对应选项供勾选。还原只覆盖勾选项；网站设置备份不会包含后台会话和 Tavily KEY，Tavily KEY 单独备份。

### 数据库自动恢复

控制面板的「内容重置」仅供管理员主动重新规划整个站点。生成期间，原站的文章、栏目和推送队列保持可用。没有可用提供商、生成失败、候选稿件全部未通过发布检查、写入失败或原站内容发生变更时，保留原站。进程中断后未提交的候选内容会被丢弃。

切换前会把原库保存为 `data/db.json.before-reset`，只保留最近一次重置前的完整快照。它包含敏感配置，日常保存不会更新它。重置成功后原文章、栏目、访问记录、模板历史及搜索任务记录整体替换。这个操作与常规的补充选题、冷启动不同。

单个服务进程独占一个本地数据目录。旧 JSON 库首次启动自动建立检查点。文章、访问、日志、提供商运行状态等高频变化每 75 毫秒合并写入同目录的 `db.json.delta.sqlite`。未提交的内存批次可能在突然断电时丢失。配置或结构变化、累计 1,000 批或 4 MiB 增量会触发完整快照，正常退出也会保存。快照先刷盘，再替换 `data/db.json` 和 `data/db.json.recovery`。重启时只重放同一站点检查点之后的批次。增量打不开或批次断裂时停止启动并保留文件。

完整备份应在服务正常停止后复制整个 `data/`，包括数据库、恢复副本、增量库及可能存在的 `-wal`、`-shm` 文件和配图。恢复时在服务停止的情况下成套替换，禁止混用不同时间点的文件。回退到只读 JSON 的旧程序前，应先用新版完成一次正常退出，在独立目录验证快照包含最后的文章和配置。限制目录权限，单独做异地备份，为两份新快照预留磁盘空间。SQLite WAL 需要本地持久卷。Node 22 运行内置 SQLite 时会输出实验性功能提示。

- 启动时优先读取有效主库。主库缺失或内容损坏时，程序校验恢复副本并重建主库，损坏的原文件另存为 `db.json.corrupt-*`。
- 两份文件都不存在时才初始化新库。已有文件均无效或读取发生权限、磁盘错误时，程序保留文件并停止启动。
- 后台保存失败后按 2、4、8 秒递增重试，间隔最长 60 秒。重试期间 `/api/health` 返回 HTTP 503 和 `storage.status = "retrying"`，成功后恢复 HTTP 200。本次启动用过副本时 `storage.recovered` 为 `true`。健康检查只返回计数和状态，已移除 `stats.lastArticle`。

---

## 🚀 一键部署（Docker）

### 前置要求

- 一台 Linux 服务器（已安装 Docker + Docker Compose）
- 域名已解析到服务器 IP
- Caddy 或 Nginx 做反向代理（可选，脚本自动配置 Caddy）

新服务器优先使用本文开头的 `install.sh` 一键安装命令；下面的 `deploy.sh` 更适合已经克隆本仓库、需要从本地推送并发布到指定 SSH 服务器的场景。

### 方式一：从本地仓库发布到服务器（deploy.sh）

```bash
# 1. 克隆仓库
git clone https://github.com/laolaoshiren/ai-website.git
cd ai-website

# 2. 一条命令部署
GITHUB_TOKEN=ghp_你的token ./deploy.sh 服务器SSH别名 你的域名
```

脚本自动完成：推送代码 → GitHub Actions 构建镜像 → 读取本地 AI 配置 → 上传到服务器 → 配置 Caddy 反向代理 → 启动容器 → 健康检查

### 线上更新

当前线上站点使用 `master` 分支构建 Docker 镜像，并通过 GHCR 镜像部署到服务器：

```bash
# 本地合并并推送 master 后，GitHub Actions 会构建 ghcr.io/laolaoshiren/ai-website:latest
git switch master
git pull origin master
git merge <feature-branch>
git push origin master

# 服务器更新
ssh tx "cd /opt/ai-website && docker compose pull && docker compose up -d --force-recreate"
```

生产访问地址：

- 前台：https://aiweb.bt199.com
- 后台：https://aiweb.bt199.com/admin
- 健康检查：https://aiweb.bt199.com/api/health

### 方式二：手动 Docker 部署

```bash
# 1. 创建目录
ssh your-server "mkdir -p /opt/ai-website/data /opt/ai-website/logs"

# 2. 创建 .env 文件
cat > .env << 'EOF'
AI_API_KEY=你的AI密钥
AI_BASE_URL=https://api.deepseek.com/v1
AI_MODEL=deepseek-chat
AI_NAME=DeepSeek
SITE_URL=https://your-domain.com
SITE_TITLE=你的网站名
SITE_DESCRIPTION=你的网站描述
EOF

# 3. 上传并启动
scp .env docker-compose.yml your-server:/opt/ai-website/
ssh your-server "cd /opt/ai-website && docker compose pull && docker compose up -d"
```

### 方式三：本地开发

推荐使用 Node.js 24.15 或更高的 24.x 版本，与 Docker 镜像和 CI 保持一致。也支持 Node.js 22.22.2 及以上的 22.x 版本，或 Node.js 26 及以上版本。

```bash
npm ci
npm start
# 访问 http://localhost:3000
```

### 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `AI_API_KEY` | AI API 密钥（必填） | — |
| `AI_BASE_URL` | AI API 地址 | `https://api.openai.com/v1` |
| `AI_MODEL` | 模型名称 | `gpt-4o` |
| `AI_NAME` | 提供商名称 | `AI Provider` |
| `ADMIN_SETUP_TOKEN` | 后台首次初始化令牌（至少 20 位，可选） | 启动时随机生成 |
| `SITE_URL` | 网站 URL | `http://localhost:3000` |
| `SITE_TITLE` | 网站标题 | `AI 智能网站` |
| `SITE_DESCRIPTION` | 网站描述 | `由 AI 全自动维护的高质量内容网站` |

> 💡 环境变量仅在首次启动时生效，后续通过管理后台修改。

### 首次使用

1. 从启动日志获取 60 分钟有效的一次性后台初始化令牌：`docker compose logs ai-website`；令牌过期后重启服务即可生成新令牌
2. 访问 `https://your-domain.com/admin/setup`，输入令牌并设置至少 12 位的管理员密码
3. 访问 `/admin/providers` 确认 AI 提供商已配置
4. 点击「🚀 冷启动」开始自动生成内容
5. AI 系统将自动运行：采集 → 规划 → 写作 → 发布 → 优化

---

## 📁 项目结构

```
├── server.js              # 服务入口（含优雅关闭、favicon fallback）
├── config.js              # 配置管理（5秒 TTL 缓存）
├── Dockerfile             # 多阶段构建
├── docker-compose.yml     # 生产部署
├── docker-entrypoint.sh   # 准备容器目录并启动服务
├── deploy.sh              # 一键部署脚本（参数化域名）
├── ai/                    # AI Agent 系统
│   ├── client.js          # 多提供商客户端（负载均衡 + 故障自动恢复）
│   ├── moa.js             # MoA 多候选聚合写作模式
│   ├── planner.js         # 规划 Agent
│   ├── writer.js          # 写作 Agent（联网搜索）
│   ├── search.js          # 多引擎搜索（DuckDuckGo + Bing + Tavily + RSS）
│   ├── article-image.js   # 文章配图生成、审核、缩略图和清理
│   ├── style-guardian.js  # 文章质量闸门，降低 AI 味和模板味
│   ├── humanized-writing.js # 文章人味化改写辅助
│   ├── autonomy-director.js # 自治质量闭环和后台简报
│   ├── category-policy.js # 栏目稳定策略，防止 AI 大改栏目
│   ├── favicon.js         # AI 站标生成器
│   ├── seo-expert.js      # SEO 专家 Agent
│   ├── user-tester.js     # 用户体验测评 Agent
│   ├── analyzer.js        # 数据分析 Agent
│   ├── seo-agent.js       # SEO 技术 Agent
│   ├── research.js        # 按站点方向积累、过滤与复用资料
│   ├── article-maintenance.js # 旧文复核与非破坏性更新
│   ├── autonomy-executor.js # 心跳决策、执行与退避
│   ├── usage.js           # 请求级用量和费用归集
│   ├── prompts.js         # 所有 Agent 提示词
│   └── utils.js           # 工具函数（slugify、DOMPurify）
├── scheduler/
│   └── index.js           # 定时任务 + 狂暴模式 + 冷启动
├── db/
│   ├── database.js        # 数据读写、合并保存、失败重试和缓存
│   ├── delta-store.js     # SQLite 增量批次与检查点重放
│   ├── json-store.js      # JSON 快照校验、原子替换和启动恢复
│   └── bootstrap.js       # 初始化数据库、管理员和环境变量配置
├── routes/
│   ├── admin.js           # 后台路由（认证 + CSRF + 限流）
│   ├── public.js          # 前台路由（首页/分类/文章/搜索/归档）
│   ├── admin-articles.js  # 文章读写、润色和恢复
│   ├── admin-editorial.js # 维护记录和用量报告
│   ├── public-cache.js    # 公开 HTML 缓存与压缩
│   ├── frontend-theme.js  # 前台模板注册、预览、渲染和兜底
│   ├── pagination.js      # 前后台分页工具
│   ├── agent-status.js    # Agent 中文状态归一化
│   └── api.js             # API 路由（分析数据 + 健康检查）
├── utils/
│   ├── admin-backup.js    # 后台备份/还原逻辑
│   ├── multipart-form.js  # 后台导入文件解析
│   └── zip-store.js       # ZIP 生成与解析（无额外依赖）
├── views/                 # EJS 模板
│   ├── pages/             # 页面模板（home/article/category/search/archive/404）
│   ├── themes/            # 非默认前台模板
│   ├── partials/          # 组件（header/footer/article-card/seo-head）
│   └── admin/             # 后台模板
└── public/
    ├── favicon.svg        # 站点图标
    ├── css/               # 样式（默认模板、非默认模板、admin.css 暗色后台）
    ├── images/            # 文章配图和缩略图（生产环境持久化）
    └── js/                # JS（theme.js 主题切换 + analytics.js 分析）
```

## 🔧 支持的 AI 提供商

文字 AI 提供商支持所有兼容 OpenAI API 格式的服务，可配置多个 provider、多个模型，并按健康度自动选择：

- **DeepSeek** - https://api.deepseek.com/v1
- **通义千问** - https://dashscope.aliyuncs.com/compatible-mode/v1
- **Moonshot** - https://api.moonshot.cn/v1
- **OpenRouter** - https://openrouter.ai/api/v1
- **OpenAI** - https://api.openai.com/v1
- 任何 OpenAI 兼容的 API

生图 AI 提供商在后台单独配置，不与文字 AI 提供商共用。系统会在文章通过质量审核后判断是否需要配图，并调用可用生图 provider；生成图片还需要经过配图审核员审核，通过后才写入文章。

## ⏰ 默认调度计划（智能模式）

后台「定时任务」按北京时间显示实际注册状态和下次执行时间。新增、编辑、停用和删除即时生效，已开始的任务可以完成，旧定时器不会再启动下一轮。删除内置任务后重启不会自动补回，仍可在表单中重新添加。自动循环暂停时可先保存配置。

文字 AI 提供商变更后会同步运行状态。没有有效配置时暂停生成，恢复配置后按原有开关和模式继续。已排队的搜索推送重试只依赖总开关、自动循环和推送配置。

| 任务 | 频率 | 说明 |
|---|---|---|
| 📡 资讯采集 | 每天 7/12/18 点 | 多引擎搜索最新资讯 |
| 🧠 结构规划 | 每月 1/15 日 | 规划栏目和内容计划 |
| ✍️ 内容生成 | 每天 8/11/14/17/20/23 点 | 基于最新资讯撰写文章 |
| 💓 心跳检查 | 每 30 分钟 | 按优先级执行至多一项到期维护，无到期任务时跳过 |
| 🔍 SEO 更新 | 每天 2:00 | 检查公开文章清单、推送队列与已授权的索引样本 |
| 📊 SEO 审计 | 每周一 3:00 | 深度 SEO 评估 |
| 📈 数据分析 | 每天 22:30 | 分析流量和优化策略 |
| 👤 用户测评 | 每周三 4:00 | 从用户角度审查体验 |
| 🔧 模板审查 | 每周日 4:00 | 本地渲染当前模板并记录逐页检查结果 |
| 👁️ 视觉模型扫描 | 每 6 小时 | 静默检测文字 AI 模型是否具备多模态识图能力 |
| 模型排行更新 | 每周日 5:00 | 更新模型能力排行 |

## 🐳 Docker 镜像

Docker 镜像通过 GitHub Actions 自动构建，推送到 GitHub Container Registry：

```bash
docker pull ghcr.io/laolaoshiren/ai-website:latest
```

构建状态：https://github.com/laolaoshiren/ai-website/actions

## 📄 License

MIT
