import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureDir } from '../server/utils/fs-safe.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_APPS_DIR = path.join(PROJECT_ROOT, 'apps');

const MANIFEST_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const VALID_TEMPLATES = new Set(['web', 'full']);

function createScaffoldError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function buildIconSvg(appName) {
  const initial = String(appName || 'A').trim().slice(0, 1).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3b82f6" />
      <stop offset="100%" stop-color="#1d4ed8" />
    </linearGradient>
  </defs>
  <rect width="96" height="96" rx="22" fill="url(#bg)" />
  <text x="48" y="60" text-anchor="middle" fill="#ffffff" font-size="42" font-family="system-ui, sans-serif" font-weight="700">${initial}</text>
</svg>
`;
}

function buildManifest({ appId, appName, description, template }) {
  const manifest = {
    id: appId,
    name: appName,
    version: '0.1.0',
    description,
    category: 'tools',
    entry: 'index.html',
    icon: 'icon.svg',
    window: {
      defaultMode: 'mini',
      minWidth: 300,
      minHeight: 420
    },
    permissions: {
      required: [
        { id: 'ui.window', reason: '展示应用界面并记住你的常用窗口大小' },
        { id: 'storage.private', reason: '在本应用私有空间保存数据' }
      ],
      optional: [
        { id: 'device.appearance', reason: '跟随小手机深浅色主题与语言' }
      ]
    }
  };

  if (template === 'full') {
    manifest.backend = {
      enabled: true,
      entry: 'backend/index.js',
      healthPath: '/health',
      idleTimeoutMs: 300000
    };
    manifest.permissions.optional.push({
      id: 'system.localBackend',
      reason: '可选启用本地后台服务接口（未授权时基础界面仍可正常使用）'
    });
  }

  return manifest;
}

function buildIndexHtml({ appName, template }) {
  const backendSection = template === 'full'
    ? `    <section class="card">
      <h2>本地后台联调</h2>
      <p class="hint">若尚未开启“运行自带本地后台程序”高风险权限，基础页面仍可正常使用。</p>
      <button id="btn-ping" type="button">请求本地后台 /ping</button>
      <pre id="backend-output">尚未调用</pre>
    </section>\n`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${appName}</title>
  <link rel="stylesheet" href="./style.css" />
</head>
<body>
  <main class="app">
    <header class="header">
      <h1>${appName}</h1>
      <span id="theme-badge" class="badge">主题：加载中</span>
    </header>
    <section class="card">
      <h2>私有存储示例</h2>
      <div class="row">
        <input id="note-input" type="text" placeholder="输入要保存的内容" />
        <button id="btn-save" type="button">保存</button>
      </div>
      <p id="status-text" class="hint">准备就绪</p>
    </section>
${backendSection}  </main>
  <script src="../../sdk/phone-sdk.js"></script>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;
}

function buildStyleCss() {
  return `:root {
  color-scheme: light dark;
  --bg: #f8fafc;
  --card: #ffffff;
  --text: #0f172a;
  --muted: #64748b;
  --border: #e2e8f0;
  --accent: #2563eb;
}

[data-theme="dark"] {
  --bg: #0f172a;
  --card: #1e293b;
  --text: #f1f5f9;
  --muted: #94a3b8;
  --border: #334155;
  --accent: #3b82f6;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--text);
}

.app {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.header h1 {
  margin: 0;
  font-size: 18px;
}

.badge {
  font-size: 12px;
  padding: 4px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--muted);
}

.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
}

.card h2 {
  margin: 0 0 8px;
  font-size: 14px;
}

.row {
  display: flex;
  gap: 8px;
}

input {
  flex: 1;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: transparent;
  color: inherit;
}

button {
  padding: 8px 12px;
  border: none;
  border-radius: 8px;
  background: var(--accent);
  color: #ffffff;
  cursor: pointer;
}

.hint {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--muted);
}

pre {
  margin: 8px 0 0;
  padding: 8px;
  border-radius: 8px;
  background: rgba(100, 116, 139, 0.12);
  font-size: 12px;
  overflow-x: auto;
}
`;
}

function buildFrontendJs({ appName, template }) {
  const backendHandlers = template === 'full'
    ? `
const btnPing = document.getElementById('btn-ping');
const backendOutput = document.getElementById('backend-output');

if (btnPing && backendOutput) {
  btnPing.addEventListener('click', async () => {
    backendOutput.textContent = '请求中...';
    try {
      const data = await PhoneSDK.backend.fetch('/ping');
      backendOutput.textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      backendOutput.textContent = \`未启用或调用失败：\${err?.message || err}\`;
    }
  });
}
`
    : '';

  return `const PhoneSDK = window.PhoneSDK;

const noteInput = document.getElementById('note-input');
const btnSave = document.getElementById('btn-save');
const statusText = document.getElementById('status-text');
const themeBadge = document.getElementById('theme-badge');

function applyTheme(theme) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = mode;
  if (themeBadge) {
    themeBadge.textContent = \`主题：\${mode === 'dark' ? '深色' : '浅色'}\`;
  }
}

async function init() {
  try {
    await PhoneSDK.ui.setTitle('${appName}');
  } catch {
    // 忽略窗口标题权限未开
  }

  try {
    const appearance = await PhoneSDK.device.getAppearance();
    applyTheme(appearance?.theme);
  } catch {
    applyTheme('light');
  }

  PhoneSDK.events.on('themeChanged', (payload) => {
    applyTheme(payload?.theme);
  });

  try {
    const saved = await PhoneSDK.storage.get('sample_note');
    if (saved !== null && saved !== undefined && noteInput) {
      noteInput.value = String(saved);
    }
  } catch (err) {
    if (statusText) {
      statusText.textContent = \`读取存储失败：\${err?.message || err}\`;
    }
  }
}

if (btnSave && noteInput && statusText) {
  btnSave.addEventListener('click', async () => {
    try {
      await PhoneSDK.storage.set('sample_note', noteInput.value);
      statusText.textContent = '已保存到本应用私有存储';
    } catch (err) {
      statusText.textContent = \`保存失败：\${err?.message || err}\`;
    }
  });
}
${backendHandlers}
init();
`;
}

function buildBackendJs() {
  return `import http from 'node:http';
import { pathToFileURL } from 'node:url';

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function main() {
  const sdkPath = process.env.DSH_PHONE_BACKEND_SDK;
  if (sdkPath) {
    const { createBackendApp } = await import(pathToFileURL(sdkPath).href);
    const app = createBackendApp({
      onHealth: () => ({ ok: true, status: 'healthy' }),
      onRequest: async (req, res, { env, url }) => {
        if (req.method === 'GET' && url.pathname === '/ping') {
          sendJson(res, 200, {
            ok: true,
            appId: env.appId,
            message: 'pong from local backend',
            ts: Date.now()
          });
        }
      }
    });
    await app.start();
    return;
  }

  const port = Number(process.env.DSH_PHONE_PORT || 0);
  const ipcToken = process.env.DSH_PHONE_IPC_TOKEN || '';
  const server = http.createServer((req, res) => {
    if (ipcToken && req.headers['x-dsh-ipc-token'] !== ipcToken) {
      sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '无效凭证' } });
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/ping') {
      sendJson(res, 200, { ok: true, message: 'pong' });
      return;
    }
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未找到路由' } });
  });
  server.listen(port, '127.0.0.1');
}

main();
`;
}

/**
 * Create a new DSH Phone app scaffold (`web` or `full` template).
 * Refuses to overwrite an existing target directory.
 */
export function createApp({
  appId,
  template = 'web',
  dir = DEFAULT_APPS_DIR,
  name,
  description = '基于 DSH 小手机官方 SDK 构建的个人应用'
} = {}) {
  if (typeof appId !== 'string' || !MANIFEST_ID_PATTERN.test(appId)) {
    throw createScaffoldError(
      'INVALID_APP_ID',
      `应用 ID 非法（须小写字母开头，仅含小写字母/数字/中划线，长度 2~40）：${appId}`
    );
  }
  if (!VALID_TEMPLATES.has(template)) {
    throw createScaffoldError('INVALID_TEMPLATE', `不支持的模板类型：${template}（仅支持 web 或 full）`);
  }

  const baseDir = path.resolve(dir);
  const appDir = path.join(baseDir, appId);

  if (fs.existsSync(appDir)) {
    throw createScaffoldError('EEXIST', `目标目录已存在，拒绝覆盖：${appDir}`);
  }

  const appName = typeof name === 'string' && name.trim() ? name.trim() : appId;
  const manifest = buildManifest({ appId, appName, description, template });

  ensureDir(appDir);
  fs.writeFileSync(path.join(appDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(appDir, 'icon.svg'), buildIconSvg(appName), 'utf8');
  fs.writeFileSync(path.join(appDir, 'index.html'), buildIndexHtml({ appName, template }), 'utf8');
  fs.writeFileSync(path.join(appDir, 'style.css'), buildStyleCss(), 'utf8');
  fs.writeFileSync(path.join(appDir, 'app.js'), buildFrontendJs({ appName, template }), 'utf8');

  if (template === 'full') {
    const backendDir = path.join(appDir, 'backend');
    ensureDir(backendDir);
    fs.writeFileSync(path.join(backendDir, 'index.js'), buildBackendJs(), 'utf8');
  }

  return {
    appId,
    template,
    appDir,
    manifest
  };
}

function parseCliArgs(argv) {
  let appId = null;
  let template = 'web';
  let dir = DEFAULT_APPS_DIR;
  let name;
  let description;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--template' && argv[i + 1]) {
      template = argv[++i];
    } else if (arg.startsWith('--template=')) {
      template = arg.slice('--template='.length);
    } else if (arg === '--dir' && argv[i + 1]) {
      dir = argv[++i];
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length);
    } else if (arg === '--name' && argv[i + 1]) {
      name = argv[++i];
    } else if (arg.startsWith('--name=')) {
      name = arg.slice('--name='.length);
    } else if ((arg === '--desc' || arg === '--description') && argv[i + 1]) {
      description = argv[++i];
    } else if (!arg.startsWith('-') && !appId) {
      appId = arg;
    }
  }

  return { appId, template, dir, name, description };
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.appId) {
    console.error('用法：node tools/create-app.js <appId> [--template web|full] [--dir <父目录>] [--name <显示名>]');
    process.exit(1);
  }

  try {
    const result = createApp(opts);
    console.log(`✅ 已创建应用骨架 (${result.template})：${result.appDir}`);
    console.log(`下一步可运行：node tools/check-app.js "${result.appDir}"`);
  } catch (err) {
    console.error(`❌ 创建失败：${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
