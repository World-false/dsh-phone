import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshHostAdapter } from './dsh-host-adapter.js';
import { createPhoneRuntime } from '../server/index.js';

export const name = 'dsh-phone';

const BUNDLED_APPS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps');
const BUNDLED_APP_IDS = ['note-book', 'music', 'hongguo'];

async function seedBundledAppsOnce(runtime, dataDir) {
  const markerPath = path.join(dataDir, '.bundled-apps-seeded');
  try {
    await fs.access(markerPath);
    return;
  } catch {
    // 首次启动，继续预装内置样本应用
  }
  const existing = await runtime.appManager.listApps();
  if (existing.length === 0) {
    for (const appId of BUNDLED_APP_IDS) {
      const sourcePath = path.join(BUNDLED_APPS_DIR, appId);
      try {
        await fs.access(path.join(sourcePath, 'manifest.json'));
        await runtime.appManager.installApp({ sourcePath });
      } catch {
        // 单应用异常不阻断插件启动
      }
    }
  }
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(markerPath, new Date().toISOString() + '\n', 'utf8');
}

/**
 * 仅强依赖 webServer 以挂载 `/dsh-phone` 前缀路由；
 * 其余宿主服务（profileContext/sessionController/llm/tools/agentPresets/settingsController 等）
 * 均在运行时通过 `ctx.get(...)` 软获取，避免可选包缺席阻断小手机启动。
 */
export const inject = ['webServer'];

function resolveProfileService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  return typeof ctx.get === 'function' ? ctx.get('profileContext') ?? ctx.profileContext : ctx.profileContext;
}

function resolveDataDir(ctx, config) {
  if (process.env.DSH_PHONE_DATA_DIR) {
    return path.resolve(process.env.DSH_PHONE_DATA_DIR);
  }
  if (typeof config?.dataDir === 'string' && config.dataDir.trim()) {
    return path.resolve(config.dataDir);
  }
  const profile = resolveProfileService(ctx);
  const profileBase = profile?.dir || profile?.home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(profileBase, 'plugin-data', 'dsh-phone');
}

function stripMountPrefix(rawUrl, prefix = '/dsh-phone') {
  const url = String(rawUrl || '/');
  if (url === prefix) return '/';
  if (url.startsWith(`${prefix}/`)) return url.slice(prefix.length);
  if (url.startsWith(`${prefix}?`)) return `/${url.slice(prefix.length)}`;
  return url;
}

/**
 * 供测试或编程式复用挂载 `/dsh-phone` 运行时的辅助函数。
 * 注意：Cordis 插件入口 `apply()` 本身严禁返回普通对象（必须返回 undefined 或清理函数）。
 */
export async function createDshPluginRuntime(ctx, config = {}) {
  const mountPath = '/dsh-phone';
  const dataDir = resolveDataDir(ctx, config);

  let hostBridgeRef = null;
  let hostUrl = '';
  try {
    if (typeof ctx.webServer?.getOrigin === 'function') {
      hostUrl = `${ctx.webServer.getOrigin()}${mountPath}`;
    }
  } catch {
    hostUrl = '';
  }

  const runtime = await createPhoneRuntime({
    dataDir,
    preview: false,
    getHostUrl: () => {
      if (hostUrl) return hostUrl;
      try {
        if (typeof ctx.webServer?.getOrigin === 'function') {
          return `${ctx.webServer.getOrigin()}${mountPath}`;
        }
      } catch {
        // webServer 尚未 bind 端口时暂返回空
      }
      return '';
    },
    bridgeFactory: ({ sseBus }) => {
      hostBridgeRef = createDshHostAdapter({ ctx, sseBus });
      return hostBridgeRef;
    },
  });

  if (config?.seedBundledApps !== false) {
    await seedBundledAppsOnce(runtime, dataDir);
  }

  const unregisterRoute = ctx.webServer.register({
    kind: 'prefix',
    path: mountPath,
    handler(req, res) {
      req.url = stripMountPrefix(req.url, mountPath);
      return runtime.requestHandler(req, res);
    },
  });

  const cleanup = async () => {
    try {
      unregisterRoute?.();
    } catch {
      // 忽略路由卸载异常
    }
    try {
      hostBridgeRef?.dispose?.();
    } catch {
      // 忽略宿主适配器清理异常
    }
    await runtime.dispose();
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      void cleanup();
    });
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => {
      void cleanup();
    });
  }

  return {
    dataDir,
    mountPath,
    dispose: cleanup,
  };
}

/**
 * Cordis 插件标准入口：通过 `ctx.effect` 注册清理并返回 `undefined`
 * （Cordis `safeCollect` 只允许返回 `undefined` 或函数，返回普通对象会触发 `Invalid effect` 并立即卸载）。
 */
export async function apply(ctx, config = {}) {
  await createDshPluginRuntime(ctx, config);
}

export default {
  name,
  inject,
  apply,
};
