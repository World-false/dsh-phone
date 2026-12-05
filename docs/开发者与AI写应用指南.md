# 开发者与 AI 写应用指南

无论你是自己喜欢折腾小工具，还是习惯让 AI 帮你写页面、搬运开源网页项目塞进 DSH 小手机里用，看这一篇就够了。

---

## 1. 五分钟上手：从零建一个新应用

小手机自带脚手架、自检和打包三条命令，**不需要装任何 npm 第三方依赖，也不用配 Vite / Webpack**。

### 第一步：生成骨架

```bash
# 1. 纯网页应用（最轻，适合便签、计算器、番茄钟、本地播放器等）
npm run app:create -- my-tool --name "我的小工具"

# 2. 如果还需要自带电脑本地后台脚本，加上 --template full
npm run app:create -- my-full-tool --template full --name "带后台的工具"
```

命令会在 `apps/<appId>/` 下帮你生成好 `manifest.json`、`icon.svg`、`index.html`、`app.js`、`style.css`（如果是 `full` 还会带一个 `backend/index.js`）。

### 第二步：边改代码边在本地预览台实时调试

```bash
npm run preview
```

浏览器打开控制台打印的地址（默认 `http://127.0.0.1:4170/preview-host.html`），在手机界面里安装你刚建好的 `apps/my-tool` 目录，改完代码刷新应用就能看到效果。右侧“DSH 模拟宿主台”还能模拟助手忙碌/空闲、点快捷按钮、查看填入输入框的内容，**完全不用启动真实 DSH**。

### 第三步：自检 + 打包

```bash
# 跑自检（查清单、查权限、拦混淆代码、拦违规直连）
npm run app:check -- apps/my-tool

# 自检通过后一键打成标准明文可读的 .dshphone 包（输出到 dist/）
npm run app:pack -- apps/my-tool
```

---

## 2. 怎么把现成的网页 / 开源小工具搬进来？

很多人在 GitHub 看到好玩的纯静态工具，或者让 AI 写了个 HTML 单页工具，想搬进小手机里用，只需要改 **4 处地方**：

1. **去掉外部 CDN 脚本**：禁止 `<script src="https://...">` 引外网 JS（断网打不开，自检工具也会直接拦掉）。把逻辑写成原生 JS / ESM 放自己目录里。
2. **数据别直接死赖 `localStorage`**：浏览器 `localStorage` 容易被清掉，卸载时也不好统计清理。请改用：
   - `await PhoneSDK.storage.set('key', value)` / `get('key')`
   - 这样不管小手机升级还是应用覆盖升级，数据都在 `data/storage/<appId>/` 里稳稳保住，卸载时也能一键删干净。
3. **联网别自己在前端直接 `fetch('https://...')`**：浏览器会报跨域（CORS），而且会绕开小手机的域名白名单管束（自检也会拦）。请改用：
   - 普通接口请求：`await PhoneSDK.net.request({ url, method, headers, body })`
   - 音频/视频播放地址：`const proxyUrl = await PhoneSDK.net.getMediaProxyUrl(targetUrl)`
4. **音频/视频元素绑一下 SDK，自动吃满两级音量**：
   - `PhoneSDK.audio.bindMediaElement(audioEl)`
   - 这样用户在小手机顶部拉“总音量”或“单应用音量”时，你的应用声音会实时跟着变，不用自己写代码监听。

---

## 3. `manifest.json` 模板与权限怎么填

```json
{
  "id": "my-tool",
  "name": "我的小工具",
  "version": "1.0.0",
  "description": "一句大白话介绍这应用能干嘛",
  "category": "tools",
  "entry": "index.html",
  "icon": "icon.svg",
  "window": {
    "defaultMode": "mini",
    "minWidth": 300,
    "minHeight": 420
  },
  "permissions": {
    "required": [
      { "id": "ui.window", "reason": "显示应用页面并记住窗口大小" },
      { "id": "storage.private", "reason": "保存你的使用记录和配置" }
    ],
    "optional": [
      { "id": "device.appearance", "reason": "跟随小手机深浅色主题" },
      { "id": "clipboard.write", "reason": "一键复制结果到剪贴板" },
      { "id": "dsh.fillInput", "reason": "把整理好的文字填进 DSH 输入框（不自动发送）" }
    ]
  }
}
```

### 权限申请的 4 个实用技巧（按着写，用户才敢放心开）

1. **`required` 越少越好，中/高风险尽量放 `optional`**：  
   小手机支持“缺非核心权限依然能安装、能打开基础功能”。把锦上添花的能力放 `optional`，就算用户把高风险全关了，应用也能打开，不会一上来就吃闭门羹。
2. **用大白话写 `reason`**：  
   不要写“用于业务逻辑交互”，要写“把选中的便签一键填进 DSH 输入框，方便你检查后再发”。
3. **如果用到特定域名或受控工具，必须写死白名单**：
   - 用了 `net.whitelist` 或 `net.mediaProxy`：清单里必须补 `"whitelistDomains": ["api.example.com"]`（**禁止写 `*` 泛通配**）。
   - 用了 `tools.mediaRun`：清单里必须补 `"externalTools": ["media.probe", "media.thumbnail"]`（可选动作：`media.probe`、`media.thumbnail`、`media.extractAudio`、`media.transcode`、`media.clip`）。
4. **永远写“被拒绝后的降级处理”**：  
   用户随时可能在弹窗里点“拒绝”，或者在设置里把某条权限热开关关掉。调用 `PhoneSDK` 时务必包一层 `try / catch`：

```javascript
try {
  await PhoneSDK.dsh.fillInput(text);
  showToast('已填入 DSH 输入框');
} catch (err) {
  if (err.code === 'PERMISSION_DENIED' || err.code === 'USER_REJECTED_SILENT') {
    showToast('未开启“填入 DSH 输入框”权限，可在设置里打开，或先手动复制内容');
    return;
  }
  showToast(`操作失败：${err.message}`);
}
```

另外建议监听热开关事件 `PhoneSDK.events.on('permissionChanged', ({ permissionId, state }) => { ... })`，用户在设置页刚把权限打开或关掉，你的页面就能立刻把对应功能亮起来或灰掉，体验特别顺。

---

## 4. 四条红线（踩中一条，自检与安装直接拦截）

1. **禁止压缩混淆代码**：不许用 Uglify / Terser / javascript-obfuscator 把代码压成一行或搞 `_0x...`、`eval(atob(...))`。小手机要求所有应用**源码明文可读**，方便用户和 AI 随时审查和二次修改。
2. **禁止直连 DSH 内部**：绝不准写 `window.parent.DSH`、`top.DSH` 或引用 `dsh-host-adapter` 等内部变量。所有和 DSH 互动的能力必须走 `PhoneSDK.dsh.*`。
3. **禁止前端绕路直接连外网或引 CDN**：前端页面不允许直接 `fetch('https://...')`、`new WebSocket('wss://...')` 或引外网 `<script src="https://...">`。
4. **禁止自带后台乱拼命令行或绕过鉴权**：如果带了 `backend/index.js`，必须使用 `sdk/backend-sdk.js` 校验 `x-dsh-ipc-token`、只读 `DSH_PHONE_DATA_DIR`，想处理音视频请调用小手机受控接口 `PhoneSDK.tools.runMedia`，不要在代码里写死系统路径或偷偷起野进程。

---

## 5. 可用的 13 大项权限速查表

> 完整权威定义在 `config/permissions.catalog.json`，下面是写 `manifest.json` 时的速查：

- **🟢 低风险（默认全开）**：
  - 界面与窗口：`ui.window`、`ui.fullscreen`、`ui.pip`
  - 应用私有存储：`storage.private`
  - 外观与基础状态：`device.appearance`、`device.basicState`
- **🟡 中风险（走默认规则，用时可弹窗）**：
  - 后台与提醒：`lifecycle.background`、`lifecycle.autostart`、`lifecycle.alarm`、`lifecycle.sound`、`lifecycle.notify`
  - 指定外部联网：`net.whitelist`、`net.mediaProxy`、`net.openExternal`
  - 剪贴板写入与单文件交互：`clipboard.write`、`files.pickSingle`、`files.saveSingle`、`apps.shareData`
  - DSH 浅层配合与快捷入口：`dsh.readStatus`、`dsh.fillInput`（只填不发）、`dsh.quickButton`、`apps.launchOther`
  - 受控外部工具代跑：`tools.mediaRun`
- **🔴 高风险（默认全关，安装标红，开前弹后果/额度/安全警告）**：
  - 隐私与硬件：`clipboard.read`、`hardware.mic`、`hardware.camera`、`hardware.screenCapture`、`hardware.location`
  - 无限制联网与本地服务：`net.unrestricted`、`net.localLan`、`net.listenPort`
  - DSH 对话触发与大模型：`dsh.sendMessage`（额度警告）、`dsh.llmSilent`（额度警告）、`dsh.registerTool`
  - DSH 隐私与全局控制：`dsh.readChats`、`dsh.modifyChats`、`dsh.readMemory`、`dsh.globalConfig`
  - 电脑本地文件与程序运行：`system.hostFiles`、`system.localBackend`、`system.exec`（最高级电脑安全警告）

---

## 6. 给 AI 写小手机应用的万能提示词（可直接复制）

当你用 AI 帮你写一个新的 DSH 小手机应用时，把下面这段话一起发给它，基本一遍就能过 `app:check`：

> 请帮我开发一个 DSH 小手机应用，先参考仓库里的 `apps/note-book/` 和 `sdk/phone-sdk.js`。要求：
> 1. 零第三方运行依赖，只写原生 HTML / CSS / ES Module，源码保持清晰明文可读，严禁压缩混淆或使用 `eval`。
> 2. 必须包含合法的 `manifest.json`，权限按最小够用原则分到 `required` 和 `optional`（每项写大白话 `reason`），窗口适配 `mini`/`large`/`tablet` 三档与深浅色主题。
> 3. 所有存储走 `PhoneSDK.storage`，联网走 `PhoneSDK.net.request` / `getMediaProxyUrl`，与 DSH 交互走 `PhoneSDK.dsh.*`，音频绑定 `PhoneSDK.audio.bindMediaElement`，禁止直接写 `fetch('https://...')`、外网 CDN `<script>` 或访问 `window.parent.DSH`。
> 4. 对所有中/高风险权限调用做 `try/catch` 降级处理（`PERMISSION_DENIED` / `USER_REJECTED_SILENT` 时友好提示），并监听 `permissionChanged` 热切换。
> 5. 写完后运行 `node tools/check-app.js apps/<你的应用id>` 确保自检零报错。
