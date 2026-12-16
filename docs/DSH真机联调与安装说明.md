# DSH 真机联调与安装说明

这份文档说明怎么把 **DSH 小手机（`dsh-phone`）** 作为一个正式的 **DeepSeek Harness Desktop（Cordis）本地插件** 装进真实 DSH 主界面跑起来，以及怎么保证 **DSH 升级、小手机升级、应用覆盖升级** 三种情况下用户数据纹丝不动。

---

## 1. 核心定位与隔离边界

- **永远是 DSH 插件**：小手机不是独立外挂软件，而是作为正式 Cordis 插件挂进 DSH 主进程与主界面的应用容器。
- **全仓库只有 `adapters/` 接触 DSH 宿主**：
  - `adapters/dsh-plugin-entry.js`：DSH 后端 Cordis 插件入口（对接 `ctx.webServer`、`ctx.profileContext`、`ctx.llm`、`ctx.tools`、`ctx.sessionController`、`ctx.settingsController` 等）。
  - `adapters/dsh-client-entry.js`：DSH 前端浏览器插件入口（采用 DSH 要求的 `window.__ModuleLoader__.load({ id: 'dsh-phone', ... })` 懒加载 CJS 格式，挂进 `shell.overlay` 右下角圆按钮与对话快捷按钮插槽）。
  - `adapters/dsh-host-adapter.js`：把真实 DSH 后端服务 + 前端桥接回传能力统一包装成小手机标准宿主契约。
- `server/`、`web/`、`sdk/` 和所有 `apps/*` 绝对不碰 DSH 内部变量；以后 DSH 升级，只改 `adapters/`。

---

## 2. 安装进真实 DSH Desktop（一条命令）

确保已经打开过一次 DeepSeek Harness Desktop（初始化好 `desktop` profile），然后**先完全退出桌面端**，在终端运行：

```bash
dsh plugin --profile desktop add "G:\DSH 插件开发\dsh-phone"
```

> 若想开发期实时热改代码而不每次重新拷贝，可改用软链或更新安装；卸载时执行：
> ```bash
> dsh plugin --profile desktop remove dsh-phone
> ```

安装完成后重新打开 **DeepSeek Harness Desktop**，主界面右下角就会出现小手机圆形悬浮按钮，点开即可使用。

### 插件包内部结构（对应 `package.json`）

- `cordis.patch.yml`：向 DSH profile 插入 `dsh-phone` 插件行（由 `package.json` 的 `dsh.bundle.patch` 声明）。
- `main` / `exports["."]` -> `./adapters/dsh-plugin-entry.js`（ESM Cordis 后端入口，DSH Node 24 原生支持）。
- `exports["./client"]` -> `./adapters/dsh-client-entry.js`（由 `package.json` 的 `dsh.client` 声明 `platform: "web"`，内置 Windows 风格标题栏拖动、八向边缘缩放、双击最大化/还原、防飞出屏幕夹紧与非全屏不遮罩主对话的窗口管理）。
- `ctx.webServer.register({ kind: 'prefix', path: '/dsh-phone', handler })`：小手机所有页面与 `/api/*`、SSE 统一挂载在 `/dsh-phone/*` 前缀下，**直接复用 DSH 主监听端口，无需另开外部监听端口**；前端界面嵌入地址为 `/dsh-phone/index.html?embedded=1`。

---

## 3. 持久化数据目录（升级不丢数据的关键）

在真实 DSH 环境下，插件入口按以下优先级决定数据目录：

1. 环境变量 `DSH_PHONE_DATA_DIR`（若显式设置）；
2. DSH `ctx.profileContext.dir` 下的独立目录：
   ```text
   <DSH_HOME>/plugin-data/dsh-phone
   （Windows 默认：C:\Users\<用户名>\.dsh\plugin-data\dsh-phone）
   ```
3. 仅在本地 `npm run preview` 调试模式下，默认落在仓库内 `dsh-phone/data/`。

缓存目录优先级：`DSH_PHONE_CACHE_DIR` -> `<dataDir>/cache`（并向托管应用后端下发 `DSH_PHONE_CACHE_DIR` 与 `DSH_PHONE_CACHE_LIMIT_BYTES`），由小手机统一统计、按配额清理，并在“不含缓存”的整机搬家导出中排除。

因为用户数据彻底放在 `node_modules/dsh-phone` 外面，里面包含：
- `config.json`（手机设置、默认权限规则、总音量、多任务上限、缓存上限、资源阈值）
- `desktop-layout.json`（桌面顺序、分类、文件夹与最近使用记录）
- `window-state.json`（每应用记住的窗口形态与自定义宽高）
- `permissions/<appId>.json`（各应用热开关与 `promptAfterDeny` 开关）
- `apps-installed/<appId>/`（已装应用副本）
- `storage/<appId>/`（应用私有 KV/文件/本地后台数据）
- `cache/<appId>/`（可随时清理的临时缓存，含红果的封面与片源缓存）
- `backups/`（整机搬家导出暂存）

---

## 4. 真实 DSH 宿主能力对照表（后端 + 前端桥接）

小手机统一宿主层在真实 DSH 环境下按真实开放程度对接，**能接的真接，不支持的不假装成功**：

| 小手机能力 | 真实 DSH 对接方式 | 说明 |
| --- | --- | --- |
| 外观主题与语言 | 前端 `ctx.theme` + `ctx.locale` | 实时同步给小手机 `iframe` 与后端状态 |
| 助手空闲/忙碌 | 后端 `ctx.sessionController.state` / 前端 `ctx.uiSession` | 准确感知当前会话是否在跑轮次 |
| 填入输入框（不自动发） | 前端 `ctx.conversation.input` / 当前会话输入桥接 | DSH 后端无草稿接口，由 `dsh-client-entry.js` 填入草稿，绝不自动提交 |
| 固定位置快捷按钮 | 前端 `ctx.slots.inject`（如 `conversation.input.dock`） | 点击事件通过桥接接口回传给对应应用 |
| 代发消息 | 后端 `ctx.sessionController.prompt` | 高风险，消耗大模型额度并写入会话 |
| 后台静默调大模型 | 后端 `ctx.llm.stream` + `ctx.agentDefaultModel` | 高风险，直接流式聚合结果并消耗额度 |
| 注册工具给助手 | 后端 `ctx.tools.register` | 高风险，返回 disposer 支持权限热关时立刻注销 |
| 读对话 | 后端 `ctx.sessionController.list/page/events/search` | 高风险，只读会话记录 |
| 改对话/切角色 | 后端 `ctx.sessionController`（创建/分叉/重命名/队列/预设） | DSH 会话日志为 append-only，**不支持删改单条历史消息**，遇到此类操作如实返回 `DSH_UNAVAILABLE` |
| 读设定/记忆/知识库 | 后端 `ctx.agentPresets` + 工作区 `AGENTS.md`/`.agents/memory/*` | DSH 无独立“角色记忆单库”，按实际工作区指令与预设如实读取 |
| 读写全局配置 | 后端 `ctx.settingsController` | 高风险，自动尊重 DSH 的密钥脱敏保护 |

---

## 5. 本地预览与独立开发模式（不启动 DSH 也可开发调试）

平时写新应用或改 UI 时，不一定要每次重启桌面端，可直接在仓库里跑本地模拟预览：

```bash
npm run preview
```

访问 `http://127.0.0.1:4170/preview-host.html`，即可使用内置的 `dsh-mock-adapter.js` 模拟宿主台测全套交互。

---

## 6. 三种升级场景保数据验证步骤

### 场景 1：DSH 宿主升级
1. 更新 DeepSeek Harness Desktop 本体后，如宿主内部接口有变更，只检查并调整 `adapters/`。
2. 打开 DSH，点开右下角小手机，打开已安装的 **便签（`note-book`）**、**音乐（`music`）**、**红果（`hongguo`）**。
3. **验证通过标准**：所有应用无需改一行代码，原有便签、收藏、窗口记忆全都在。

### 场景 2：小手机插件自身升级
1. 运行 `dsh plugin --profile desktop add "G:\DSH 插件开发\dsh-phone"`（覆盖新版插件包）。
2. 重启 DSH 并打开小手机与设置页。
3. **验证通过标准**：`<DSH_HOME>/plugin-data/dsh-phone` 里的已装应用、桌面文件夹、权限热开关、窗口记忆完好无损。

### 场景 3：单个应用覆盖升级与内置应用手动升级
1. 第三方或自定义 `.dshphone` 包：在小手机内用同一 `id` 的新版 `.dshphone` 覆盖安装旧版应用（保留旧权限选择与 `promptAfterDeny` 开关，新增权限按默认规则补齐）。
2. 内置应用（便签、音乐、红果）：全新环境首次启动会自动预装；如果已有旧版副本，为避免静默覆盖用户或开发者自己改过的应用源码，启动时**不会**自动覆盖。可在 **设置 -> 应用与系统更新 -> 内置应用保数据更新** 中一键检查并手动升级到仓库内置版本。
3. **验证通过标准**：旧进程平滑重启、代码变为新版，私有存储/已有权限/窗口记忆一条不丢，新增权限按默认规则补齐。

---

## 7. 真机交付前快速冒烟清单

- [ ] 仓库根目录执行 `npm test` 全部通过（0 失败、0 跳过）。
- [ ] `npm pack --dry-run` 确认包含 `cordis.patch.yml`、`icon.svg`、`adapters/`、`apps/`、`config/`、`sdk/`、`server/`、`tools/`、`web/`，且不含 `data/`、`.codegraph/`。
- [ ] `dsh plugin --profile desktop add "G:\DSH 插件开发\dsh-phone"` 安装零报错，重启桌面端后右下角出现圆形入口按钮并可弹出/收起小手机。
- [ ] 三档窗口形态切换、四边四角自由缩放、三层下拉权限与热开关、总音量 × 单应用音量实时控制全部正常。
- [ ] 卸载测试应用后，`apps-installed/<id>`、`storage/<id>`、`cache/<id>`、`permissions/<id>.json`、`window-state.json` 对应项和托管后台进程彻底清零。
