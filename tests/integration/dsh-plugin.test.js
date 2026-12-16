import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pluginEntry from '../../adapters/dsh-plugin-entry.js';
import { createApiClient, detectMountPrefix } from '../../web/js/api-client.js';
import { WINDOW_PRESETS } from '../../web/js/window-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function createMockWebServer() {
  const routes = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    for (const route of routes) {
      if (
        pathname === route.path ||
        pathname.startsWith(`${route.path}/`)
      ) {
        route.handler(req, res);
        return;
      }
    }
    res.writeHead(404).end('Not found');
  });

  let origin = '';
  const service = {
    getOrigin: () => origin,
    register(entry) {
      routes.push(entry);
      return () => {
        const idx = routes.indexOf(entry);
        if (idx >= 0) routes.splice(idx, 1);
      };
    }
  };

  return {
    service,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const addr = server.address();
      origin = `http://127.0.0.1:${addr.port}`;
      return origin;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

test('DSH 插件清单契约、cordis.patch.yml、icon.svg 与 npm pack 文件白名单校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-phone');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, './adapters/dsh-plugin-entry.js');
  assert.equal(pkg.exports['.'], './adapters/dsh-plugin-entry.js');
  assert.equal(pkg.exports['./client'], './adapters/dsh-client-entry.js');
  assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml');
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});

  const patchYml = fs.readFileSync(path.join(PROJECT_ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patchYml, /id:\s*dsh-phone/);

  const iconSvg = fs.readFileSync(path.join(PROJECT_ROOT, 'icon.svg'), 'utf8');
  const iconStat = fs.statSync(path.join(PROJECT_ROOT, 'icon.svg'));
  assert.ok(iconStat.size > 0 && iconStat.size <= 256 * 1024);
  assert.match(iconSvg, /viewBox="0 0 64 64"/);
  assert.match(iconSvg, /#0f766e/);
  assert.match(iconSvg, /#2563eb/);
  assert.equal((iconSvg.match(/<rect\b/g) || []).length >= 5, true, 'icon.svg 应包含渐变底、手机框与 4 格应用方块');

  // Verify mini/large/tablet presets match compact 280x420 + centered large/tablet specs
  assert.equal(WINDOW_PRESETS.mini.width, 280);
  assert.equal(WINDOW_PRESETS.mini.height, 420);
  assert.equal(WINDOW_PRESETS.large.width, 430);
  assert.equal(WINDOW_PRESETS.large.height, 780);
  assert.equal(WINDOW_PRESETS.tablet.width, 900);
  assert.equal(WINDOW_PRESETS.tablet.height, 660);

  // Verify npm pack --dry-run includes all runtime/plugin files and excludes tests/data/.codegraph
  const packCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packRes = spawnSync(packCmd, ['pack', '--dry-run', '--json'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true
  });
  assert.equal(packRes.status, 0, packRes.stderr);
  const packInfo = JSON.parse(packRes.stdout);
  const packedPaths = new Set(packInfo[0].files.map((f) => f.path));

  for (const mustHave of [
    'cordis.patch.yml',
    'icon.svg',
    'adapters/dsh-plugin-entry.js',
    'adapters/dsh-client-entry.js',
    'adapters/dsh-host-adapter.js',
    'config/permissions.catalog.json',
    'sdk/phone-sdk.js',
    'sdk/backend-sdk.js',
    'server/index.js',
    'web/index.html',
    'apps/note-book/manifest.json',
    'apps/music/manifest.json',
    'apps/hongguo/manifest.json'
  ]) {
    assert.equal(packedPaths.has(mustHave), true, `npm pack 缺少关键文件: ${mustHave}`);
  }
  for (const filePath of packedPaths) {
    assert.equal(filePath.startsWith('tests/'), false, `npm pack 不应包含测试目录: ${filePath}`);
    assert.equal(filePath.startsWith('data/'), false, `npm pack 不应包含本地数据目录: ${filePath}`);
    assert.equal(filePath.startsWith('.codegraph/'), false, `npm pack 不应包含索引缓存: ${filePath}`);
  }

  // Verify frontend api-client handles both root and /dsh-phone mount prefixes
  assert.equal(detectMountPrefix(), '');
  assert.equal(createApiClient('').baseUrl, '');
  assert.equal(createApiClient('/dsh-phone/').baseUrl, '/dsh-phone');
});

test('Cordis 后端入口 /dsh-phone 前缀挂载、静态与 SSE、双向宿主桥接与 append-only 如实拒删', async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cordis-home-'));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));

  const mockServer = createMockWebServer();
  const origin = await mockServer.start();
  t.after(() => mockServer.close());

  const disposers = [];
  const promptCalls = [];
  const registeredTools = [];

  const services = new Map([
    ['webServer', mockServer.service],
    ['profileContext', { dir: tempHome }],
    [
      'sessionController',
      {
        list: () => [{ id: 'sess_1', title: '默认对话' }],
        state: (id) => ({ id, running: false }),
        prompt: async (opts) => {
          promptCalls.push(opts);
          return { ok: true, sessionId: opts?.sessionId };
        },
        events: async () => [{ role: 'user', content: '你好' }]
      }
    ],
    [
      'agentDefaultModel',
      {
        resolve: () => ({ provider: 'mock', model: 'deepseek-chat' })
      }
    ],
    [
      'llm',
      {
        prepareCall: async (req) => ({ prepared: req }),
        call: {
          stream: async function* () {
            yield { type: 'text', text: '真实宿主流式回复' };
          }
        }
      }
    ],
    [
      'tools',
      {
        register: (toolDef) => {
          registeredTools.push(toolDef);
          return () => {};
        }
      }
    ],
    [
      'settingsController',
      {
        describe: async () => ({ theme: 'dark', model: 'deepseek-chat' })
      }
    ]
  ]);

  const mockCtx = {
    webServer: mockServer.service,
    get: (key) => services.get(key),
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    }
  };

  assert.equal(pluginEntry.name, 'dsh-phone');
  assert.deepEqual(pluginEntry.inject, ['webServer']);

  // Ensure DSH_PHONE_DATA_DIR override does not pollute profileContext path test
  const prevEnvDataDir = process.env.DSH_PHONE_DATA_DIR;
  delete process.env.DSH_PHONE_DATA_DIR;
  t.after(() => {
    if (prevEnvDataDir !== undefined) process.env.DSH_PHONE_DATA_DIR = prevEnvDataDir;
  });

  const applyResult = await pluginEntry.apply(mockCtx, {});
  t.after(async () => {
    for (const d of disposers) await d();
  });

  // 防回归：Cordis safeCollect 只允许返回 undefined/null 或清理函数，绝不能返回普通对象导致 Invalid effect 卸载
  assert.ok(
    applyResult === undefined || applyResult === null || typeof applyResult === 'function',
    `Cordis apply() 不得返回普通对象，实际返回: ${typeof applyResult}`
  );
  assert.equal(
    fs.existsSync(path.join(tempHome, 'plugin-data', 'dsh-phone', 'config.json')),
    true,
    '应在 profileContext.dir/plugin-data/dsh-phone 下初始化持久配置'
  );

  // 1. Static & API routes work under /dsh-phone prefix
  const indexRes = await fetch(`${origin}/dsh-phone/index.html?embedded=1`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /\.\/web\/js\/main\.js/);

  const catalogRes = await fetch(`${origin}/dsh-phone/api/catalog/permissions`);
  assert.equal(catalogRes.status, 200);
  assert.equal((await catalogRes.json()).catalog.categories.length, 13);

  // 2. Host-bridge SSE & state reporting
  const abortCmd = new AbortController();
  t.after(() => abortCmd.abort());
  const cmdSseRes = await fetch(`${origin}/dsh-phone/api/host-bridge/commands`, {
    signal: abortCmd.signal
  });
  assert.equal(cmdSseRes.status, 200);
  assert.match(cmdSseRes.headers.get('cache-control') || '', /no-transform/);

  const stateRes = await fetch(`${origin}/dsh-phone/api/host-bridge/state`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      theme: 'dark',
      locale: 'en-US',
      assistantBusy: true,
      activeSessionId: 'sess_1'
    })
  });
  assert.equal(stateRes.status, 200);

  // 3. Install note-book & inspect relative sample path even when cwd !== PROJECT_ROOT
  const relInspectRes = await fetch(`${origin}/dsh-phone/api/apps/inspect`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: 'apps/music' })
  });
  assert.equal(relInspectRes.status, 200);
  const relInspectData = await relInspectRes.json();
  assert.equal(relInspectData.manifest?.id, 'music');

  const installRes = await fetch(`${origin}/dsh-phone/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      sourcePath: path.join(PROJECT_ROOT, 'apps', 'note-book'),
      decisions: {
        'dsh.fillInput': 'allow',
        'dsh.quickButton': 'allow'
      }
    })
  });
  assert.equal(installRes.status, 200);

  const appHtmlRes = await fetch(`${origin}/dsh-phone/app-runtime/note-book/index.html`);
  assert.equal(appHtmlRes.status, 200);
  assert.match(await appHtmlRes.text(), /\.\.\/\.\.\/sdk\/phone-sdk\.js/);

  // 4. getAppearance & readStatus reflect frontend bridge state
  // Install a tiny app declaring dsh.readStatus / dsh.sendMessage / dsh.modifyChats
  const bridgeTestDir = path.join(tempHome, 'bridge-probe-app');
  fs.mkdirSync(bridgeTestDir, { recursive: true });
  fs.writeFileSync(
    path.join(bridgeTestDir, 'manifest.json'),
    JSON.stringify({
      id: 'bridge-probe',
      name: '桥接探针',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'ui.window', reason: '界面' }],
        optional: [
          { id: 'device.appearance', reason: '主题语言' },
          { id: 'dsh.readStatus', reason: '读忙碌状态' },
          { id: 'dsh.sendMessage', reason: '发消息' },
          { id: 'dsh.modifyChats', reason: '操作会话' },
          { id: 'dsh.globalConfig', reason: '读全局配置' }
        ]
      }
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(bridgeTestDir, 'index.html'), '<h1>ok</h1>', 'utf8');

  await fetch(`${origin}/dsh-phone/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      sourcePath: bridgeTestDir,
      decisions: {
        'dsh.readStatus': 'allow',
        'dsh.sendMessage': 'allow',
        'dsh.modifyChats': 'allow',
        'dsh.globalConfig': 'allow'
      }
    })
  });

  const statusRes = await fetch(`${origin}/dsh-phone/api/apps/bridge-probe/dsh/readStatus`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}'
  });
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json()).result.busy, true);

  const appearanceRes = await fetch(`${origin}/dsh-phone/api/apps/bridge-probe/dsh/getAppearance`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}'
  });
  assert.equal(appearanceRes.status, 200);
  const appJson = await appearanceRes.json();
  assert.equal(appJson.result.theme, 'dark');
  assert.equal(appJson.result.lang, 'en-US');

  // 5. sendMessage calls real ctx.sessionController.prompt
  const sendRes = await fetch(`${origin}/dsh-phone/api/apps/bridge-probe/dsh/sendMessage`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ text: '测试发消息' })
  });
  assert.equal(sendRes.status, 200);
  assert.equal(promptCalls.length, 1);
  assert.equal(promptCalls[0].sessionId, 'sess_1');
  assert.equal(promptCalls[0].content[0].text, '测试发消息');

  // 6. append-only modifyChats delete MUST honestly return 503 DSH_UNAVAILABLE
  const delMsgRes = await fetch(`${origin}/dsh-phone/api/apps/bridge-probe/dsh/modifyChats`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ action: 'delete', id: 'msg_1' })
  });
  assert.equal(delMsgRes.status, 503);
  const delMsgJson = await delMsgRes.json();
  assert.equal(delMsgJson.ok, false);
  assert.equal(delMsgJson.error.code, 'DSH_UNAVAILABLE');

  // 7. Quick button click callback reaches /dsh-phone/api/events SSE
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const eventsRes = await fetch(`${origin}/dsh-phone/api/events`, { signal: sseAbort.signal });
  assert.equal(eventsRes.status, 200);
  const reader = eventsRes.body.getReader();
  const decoder = new TextDecoder();

  await fetch(`${origin}/dsh-phone/api/host-bridge/quick-button`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ appId: 'note-book', actionId: 'quick-note' })
  });

  let collected = '';
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !collected.includes('dsh.quickClick')) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise((r) => setTimeout(() => r({ done: true }), 500))
    ]);
    if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(collected, /dsh\.quickClick/);
  assert.match(collected, /quick-note/);
});

test('DSH 前端 __ModuleLoader__ 入口契约、40×40 圆按钮贴边、280×420/居中大屏联动与收起验证', async () => {
  const clientCode = fs.readFileSync(path.join(PROJECT_ROOT, 'adapters', 'dsh-client-entry.js'), 'utf8');

  let loadedModule = null;
  const injectedSlots = [];
  const messageListeners = [];
  const observedElements = [];
  const noop = () => {};

  class MockEventSource {
    addEventListener() {}
    close() {}
  }

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe(el) {
      observedElements.push(el);
    }
    unobserve() {}
    disconnect() {}
  }

  const contentEl = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 800, height: 600, right: 1200, bottom: 700 })
  };
  const composerEl = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 760, height: 100, right: 1180, bottom: 760 })
  };

  const sandbox = {
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod;
        }
      },
      addEventListener(type, fn) {
        if (type === 'message') messageListeners.push(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'message') {
          const idx = messageListeners.indexOf(fn);
          if (idx >= 0) messageListeners.splice(idx, 1);
        }
      }
    },
    document: {
      body: { hasAttribute: () => false },
      querySelector(sel) {
        if (sel === '[data-conversation-content]') return contentEl;
        if (sel === '[data-conversation-region="composer"]') return composerEl;
        return null;
      },
      querySelectorAll: () => []
    },
    navigator: { language: 'zh-CN' },
    ResizeObserver: MockResizeObserver,
    EventSource: MockEventSource,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    setTimeout,
    clearTimeout,
    console
  };

  vm.runInNewContext(clientCode, sandbox);
  assert.ok(loadedModule, '应通过 window.__ModuleLoader__.load 注册模块');
  assert.equal(loadedModule.id, 'dsh-phone');

  const refList = [];
  let refCursor = 0;
  const queuedEffects = [];
  const effectCleanups = [];
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    useState: (init) => [typeof init === 'function' ? init() : init, noop],
    useRef: (init) => {
      const idx = refCursor++;
      if (!refList[idx]) refList[idx] = { current: init };
      return refList[idx];
    },
    useEffect: (fn) => {
      queuedEffects.push(fn);
    },
    useLayoutEffect: (fn) => {
      queuedEffects.push(fn);
    }
  };
  const renderOverlay = () => {
    refCursor = 0;
    const out = overlaySlot.Component();
    if (refList[0] && !refList[0].current) refList[0].current = fabRootMock;
    if (refList[1] && !refList[1].current) refList[1].current = panelDomMock;
    while (queuedEffects.length > 0) {
      const fn = queuedEffects.shift();
      const c = fn();
      if (typeof c === 'function') effectCleanups.push(c);
    }
    return out;
  };
  const exportsObj = loadedModule.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected require: ${id}`);
  });

  assert.deepEqual(Array.from(exportsObj.inject), ['slots', 'sessions', 'conversation']);
  const disposeList = [];
  const slotsService = {
    register(meta, Component) {
      injectedSlots.push({ slotName: meta.name, spec: meta, Component });
      return () => {};
    },
    inject(slotName, factory) {
      const reg = typeof factory === 'function' ? factory() : factory;
      return typeof reg === 'function' ? reg : () => {};
    }
  };
  const mockClientCtx = {
    slots: slotsService,
    get(svc) {
      if (svc === 'slots') return slotsService;
      return undefined; // 故意缺失可选服务，验证不阻断挂载
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposeList.push(d);
    }
  };

  exportsObj.apply(mockClientCtx);
  const overlaySlot = injectedSlots.find(
    (s) => s.slotName === 'shell.overlay' && s.spec.id === 'dsh-phone.overlay'
  );
  assert.ok(overlaySlot);
  assert.equal(
    injectedSlots.some((s) => s.slotName === 'conversation.input.dock' && s.spec.id === 'dsh-phone.quick-buttons'),
    true
  );

  // Render PhoneOverlay once to bind effects and inspect rendered React tree
  const findEl = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (pred(node)) return node;
    for (const child of node.children || []) {
      const found = findEl(child, pred);
      if (found) return found;
    }
    return null;
  };

  // Bind mock DOM elements for ResizeObserver positioning check
  const fabRootMock = {
    style: {},
    attrs: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
  };
  const panelDomMock = { style: {} };

  let tree = renderOverlay();
  const styleEl = findEl(tree, (n) => n.type === 'style');
  assert.match(styleEl.children[0], /\.dphp-root\{[^}]*width:\s*264px/);
  assert.match(styleEl.children[0], /\.dphp-fab\{[^}]*right:\s*0;\s*bottom:\s*0;\s*width:\s*40px;\s*height:\s*40px;/);
  assert.match(styleEl.children[0], /data-center="true"/);
  assert.ok(observedElements.includes(contentEl), 'ResizeObserver 应监听对话内容区');
  assert.ok(observedElements.includes(composerEl), 'ResizeObserver 应监听输入框区域');
  assert.equal(fabRootMock.attrs['data-hidden'], 'false');

  // Verify 40x40 fab + 18x18 phone SVG + running dot + shell-state transitions
  const dispatchMsg = (data) => {
    for (const fn of messageListeners) fn({ data });
  };

  dispatchMsg({ type: 'dsh-phone:shell-state', mode: 'mini', width: 280, height: 420, runningCount: 2 });
  tree = renderOverlay();
  let fab = findEl(tree, (n) => n.props?.['data-fab'] === 'true');
  let dot = findEl(fab, (n) => n.props?.className === 'dphp-fabdot');
  let svg = findEl(fab, (n) => n.type === 'svg');
  let panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  let backdrop = findEl(tree, (n) => n.props?.className === 'dphp-backdrop');
  let iframe = findEl(panel, (n) => n.type === 'iframe');

  assert.equal(svg.props.width, 18);
  assert.equal(svg.props.height, 18);
  assert.equal(dot.props['data-on'], 'true');
  assert.equal(panel.props['data-center'], 'false');
  assert.equal(panel.props.style.width, '280px');
  assert.equal(panel.props.style.height, '420px');
  assert.equal(backdrop.props['data-show'], 'false');
  const iframeUrl = new URL(iframe.props.src, 'http://localhost');
  assert.equal(iframeUrl.pathname, '/dsh-phone/index.html');
  assert.equal(iframeUrl.searchParams.get('embedded'), '1');
  assert.equal(iframeUrl.searchParams.get('host'), 'dsh');
  assert.ok(iframeUrl.searchParams.get('frontendId'), '专属页面 ID 确保草稿只填入一个标签页');

  // Click fab -> opens panel & hides fab
  fab.props.onClick();
  tree = renderOverlay();
  fab = findEl(tree, (n) => n.props?.['data-fab'] === 'true');
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(fab.props['data-open'], 'true');
  assert.equal(panel.props['data-open'], 'true');

  // Switch to large -> centered without blocking backdrop so DSH chat stays clickable
  dispatchMsg({ type: 'dsh-phone:set-preset', mode: 'large', width: 430, height: 780, runningCount: 1 });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  backdrop = findEl(tree, (n) => n.props?.className === 'dphp-backdrop');
  assert.equal(panel.props['data-center'], 'true');
  assert.equal(panel.props['data-size'], 'large');
  assert.equal(backdrop.props['data-show'], 'false');

  // Verify 8 Windows resize handles exist and drag-start -> drag-move updates position cleanly
  const handles = [];
  const collectHandles = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.props?.className === 'dphp-rh') handles.push(n);
    for (const c of n.children || []) collectHandles(c);
  };
  collectHandles(panel);
  assert.equal(handles.length, 8);
  dispatchMsg({ type: 'dsh-phone:drag-start', screenX: 100, screenY: 100 });
  dispatchMsg({ type: 'dsh-phone:drag-move', dx: -40, dy: -20 });
  dispatchMsg({ type: 'dsh-phone:drag-end' });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props['data-center'], 'false');

  // Fullscreen shows backdrop, exit fullscreen hides it
  dispatchMsg({ type: 'dsh-phone:shell-state', mode: 'large', width: 430, height: 780, fullscreen: true });
  tree = renderOverlay();
  backdrop = findEl(tree, (n) => n.props?.className === 'dphp-backdrop');
  assert.equal(backdrop.props['data-show'], 'true');
  dispatchMsg({ type: 'dsh-phone:set-preset', mode: 'tablet', width: 900, height: 660, fullscreen: false });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props['data-size'], 'tablet');

  // Toggle maximize -> data-maximized="true"
  dispatchMsg({ type: 'dsh-phone:toggle-maximize', maximized: true });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props['data-maximized'], 'true');
  dispatchMsg({ type: 'dsh-phone:toggle-maximize', maximized: false });

  // Verify restore-shell-window & custom per-app set-preset preserve hasUserPosition and exact size
  dispatchMsg({
    type: 'dsh-phone:restore-shell-window',
    mode: 'large',
    width: 372,
    height: 451,
    x: 110,
    y: 75,
    hasUserPosition: true,
    maximized: false,
  });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props.style.width, '372px');
  assert.equal(panel.props.style.height, '451px');
  assert.equal(panel.props.style.left, '110px');
  assert.equal(panel.props.style.top, '75px');
  assert.equal(panel.props['data-center'], 'false');

  // Return to desktop preset keeps custom position (x=110, y=75) while changing size
  dispatchMsg({
    type: 'dsh-phone:set-preset',
    mode: 'mini',
    width: 280,
    height: 420,
    preservePosition: true,
  });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props.style.width, '280px');
  assert.equal(panel.props.style.height, '420px');
  assert.equal(panel.props.style.left, '110px');
  assert.equal(panel.props.style.top, '75px');

  // Drag to top edge from (109, 200) -> maximize -> restore back to pre-drag (109, 200) (#8)
  dispatchMsg({
    type: 'dsh-phone:restore-shell-window',
    mode: 'mini',
    width: 280,
    height: 420,
    x: 109,
    y: 200,
    hasUserPosition: true,
    maximized: false,
  });
  dispatchMsg({ type: 'dsh-phone:drag-start', screenX: 200, screenY: 210 });
  dispatchMsg({ type: 'dsh-phone:drag-move', dx: 20, dy: -198 });
  dispatchMsg({ type: 'dsh-phone:drag-end' });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props['data-maximized'], 'true');
  dispatchMsg({ type: 'dsh-phone:toggle-maximize', maximized: false });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  assert.equal(panel.props['data-maximized'], 'false');
  assert.equal(panel.props.style.left, '109px');
  assert.equal(panel.props.style.top, '200px');
  assert.equal(panel.props.style.width, '280px');
  assert.equal(panel.props.style.height, '420px');

  // Collapse via inner status bar button message
  dispatchMsg({ type: 'dsh-phone:collapse' });
  tree = renderOverlay();
  panel = findEl(tree, (n) => n.props?.className === 'dphp-panel');
  backdrop = findEl(tree, (n) => n.props?.className === 'dphp-backdrop');
  assert.equal(panel.props['data-open'], 'false');
  assert.equal(backdrop.props['data-show'], 'false');

  for (const c of effectCleanups) c();
  for (const d of disposeList) d();
});
