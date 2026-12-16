import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic } from './utils/fs-safe.js';

const VALID_POLICIES = new Set(['allow', 'ask', 'deny']);
const VALID_THEMES = new Set(['light', 'dark']);
const VALID_WINDOW_MODES = new Set(['mini', 'large', 'tablet']);

function createConfigError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadDefaultCatalog() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const catalogPath = path.resolve(__dirname, '../config/permissions.catalog.json');
  return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
}

function buildCategoryRiskMap(catalog) {
  const map = new Map();
  for (const cat of catalog?.categories || []) {
    map.set(cat.id, cat.risk);
  }
  return map;
}

function createDefaultConfig() {
  return {
    schemaVersion: 1,
    theme: 'light',
    lang: 'zh-CN',
    defaultWindowMode: 'mini',
    maxBackgroundApps: 3,
    masterVolume: 0.8,
    masterMuted: false,
    promptAfterDenyDefault: true,
    cacheLimitMbPerApp: 512,
    perAppCacheLimitsMb: {},
    resourceLimits: {
      maxRssMb: 512,
      maxCpuPercent: 90,
      heartbeatTimeoutMs: 15000,
      sampleIntervalMs: 5000
    },
    defaultPermissionRules: {
      low: 'allow',
      medium: 'ask',
      high: 'deny',
      categories: {}
    }
  };
}

function createDefaultDesktopLayout() {
  return {
    schemaVersion: 1,
    order: [],
    folders: [],
    categories: {},
    recentApps: []
  };
}

function sanitizeShellWindow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const num = (v, min, max) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : null;
  const x = num(raw.x, -4000, 8000);
  const y = num(raw.y, -4000, 8000);
  const width = num(raw.width, 240, 4000);
  const height = num(raw.height, 320, 4000);
  const mode = VALID_WINDOW_MODES.has(raw.mode) ? raw.mode : 'mini';
  const maximized = Boolean(raw.maximized);
  const hasUserPosition = Boolean(raw.hasUserPosition ?? raw.customMoved);
  let restoreRect = null;
  if (raw.restoreRect && typeof raw.restoreRect === 'object') {
    const rx = num(raw.restoreRect.x, -4000, 8000);
    const ry = num(raw.restoreRect.y, -4000, 8000);
    const rw = num(raw.restoreRect.width, 240, 4000);
    const rh = num(raw.restoreRect.height, 320, 4000);
    if (rw && rh) {
      restoreRect = {
        x: rx,
        y: ry,
        width: rw,
        height: rh,
        mode: VALID_WINDOW_MODES.has(raw.restoreRect.mode) ? raw.restoreRect.mode : mode,
        hasUserPosition: Boolean(raw.restoreRect.hasUserPosition ?? raw.restoreRect.customMoved),
      };
    }
  }
  return {
    mode,
    x,
    y,
    width,
    height,
    maximized,
    hasUserPosition,
    restoreRect,
  };
}

function sanitizeConfig(raw, categoryRiskMap) {
  const defaults = createDefaultConfig();
  const input = raw && typeof raw === 'object' ? raw : {};
  const rawRules = input.defaultPermissionRules && typeof input.defaultPermissionRules === 'object'
    ? input.defaultPermissionRules
    : {};

  const mediumPolicy = VALID_POLICIES.has(rawRules.medium) ? rawRules.medium : defaults.defaultPermissionRules.medium;
  const sanitizedCategories = {};
  if (rawRules.categories && typeof rawRules.categories === 'object') {
    for (const [catId, policy] of Object.entries(rawRules.categories)) {
      const risk = categoryRiskMap.get(catId);
      if (risk === 'low') {
        sanitizedCategories[catId] = 'allow';
      } else if (risk === 'high') {
        // High-risk permissions must always default to deny regardless of config overrides.
        sanitizedCategories[catId] = 'deny';
      } else if (VALID_POLICIES.has(policy)) {
        sanitizedCategories[catId] = policy;
      }
    }
  }

  const volume = typeof input.masterVolume === 'number' && Number.isFinite(input.masterVolume)
    ? Math.min(1, Math.max(0, input.masterVolume))
    : defaults.masterVolume;

  const maxBg = Number.isInteger(input.maxBackgroundApps) && input.maxBackgroundApps >= 1
    ? input.maxBackgroundApps
    : defaults.maxBackgroundApps;

  const cacheLimit = typeof input.cacheLimitMbPerApp === 'number' && Number.isFinite(input.cacheLimitMbPerApp) && input.cacheLimitMbPerApp >= 1
    ? input.cacheLimitMbPerApp
    : defaults.cacheLimitMbPerApp;

  const perAppCacheLimitsMb = {};
  if (input.perAppCacheLimitsMb && typeof input.perAppCacheLimitsMb === 'object' && !Array.isArray(input.perAppCacheLimitsMb)) {
    for (const [appId, mb] of Object.entries(input.perAppCacheLimitsMb)) {
      if (typeof appId === 'string' && appId.length > 0 && typeof mb === 'number' && Number.isFinite(mb) && mb >= 1) {
        perAppCacheLimitsMb[appId] = mb;
      }
    }
  }

  const rawRes = input.resourceLimits && typeof input.resourceLimits === 'object' && !Array.isArray(input.resourceLimits)
    ? input.resourceLimits
    : {};
  const resourceLimits = {
    maxRssMb: typeof rawRes.maxRssMb === 'number' && Number.isFinite(rawRes.maxRssMb) && rawRes.maxRssMb >= 16
      ? rawRes.maxRssMb
      : defaults.resourceLimits.maxRssMb,
    maxCpuPercent: typeof rawRes.maxCpuPercent === 'number' && Number.isFinite(rawRes.maxCpuPercent) && rawRes.maxCpuPercent >= 1
      ? rawRes.maxCpuPercent
      : defaults.resourceLimits.maxCpuPercent,
    heartbeatTimeoutMs: typeof rawRes.heartbeatTimeoutMs === 'number' && Number.isFinite(rawRes.heartbeatTimeoutMs) && rawRes.heartbeatTimeoutMs >= 1000
      ? rawRes.heartbeatTimeoutMs
      : defaults.resourceLimits.heartbeatTimeoutMs,
    sampleIntervalMs: typeof rawRes.sampleIntervalMs === 'number' && Number.isFinite(rawRes.sampleIntervalMs) && rawRes.sampleIntervalMs >= 500
      ? rawRes.sampleIntervalMs
      : defaults.resourceLimits.sampleIntervalMs
  };

  return {
    schemaVersion: 1,
    theme: VALID_THEMES.has(input.theme) ? input.theme : defaults.theme,
    lang: typeof input.lang === 'string' && input.lang.trim() ? input.lang.trim() : defaults.lang,
    defaultWindowMode: VALID_WINDOW_MODES.has(input.defaultWindowMode) ? input.defaultWindowMode : defaults.defaultWindowMode,
    shellWindow: sanitizeShellWindow(input.shellWindow),
    maxBackgroundApps: maxBg,
    masterVolume: volume,
    masterMuted: typeof input.masterMuted === 'boolean' ? input.masterMuted : defaults.masterMuted,
    promptAfterDenyDefault: typeof input.promptAfterDenyDefault === 'boolean'
      ? input.promptAfterDenyDefault
      : defaults.promptAfterDenyDefault,
    cacheLimitMbPerApp: cacheLimit,
    perAppCacheLimitsMb,
    resourceLimits,
    defaultPermissionRules: {
      low: 'allow',
      medium: mediumPolicy,
      high: 'deny',
      categories: sanitizedCategories
    }
  };
}

function sanitizeDesktopLayout(raw) {
  const defaults = createDefaultDesktopLayout();
  const input = raw && typeof raw === 'object' ? raw : {};

  const order = Array.isArray(input.order)
    ? [...new Set(input.order.filter((id) => typeof id === 'string' && id.length > 0))]
    : [];

  const folders = Array.isArray(input.folders)
    ? input.folders
        .filter((f) => f && typeof f === 'object' && typeof f.id === 'string' && f.id.length > 0)
        .map((f) => ({
          id: f.id,
          name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : '未命名文件夹',
          appIds: Array.isArray(f.appIds)
            ? [...new Set(f.appIds.filter((id) => typeof id === 'string' && id.length > 0))]
            : []
        }))
    : [];

  const categories = {};
  if (input.categories && typeof input.categories === 'object' && !Array.isArray(input.categories)) {
    for (const [appId, cat] of Object.entries(input.categories)) {
      if (typeof appId === 'string' && typeof cat === 'string' && cat.length > 0) {
        categories[appId] = cat;
      }
    }
  }

  const recentApps = Array.isArray(input.recentApps)
    ? [...new Set(input.recentApps.filter((id) => typeof id === 'string' && id.length > 0))]
    : [];

  return {
    schemaVersion: defaults.schemaVersion,
    order,
    folders,
    categories,
    recentApps
  };
}

/**
 * Manage global phone configuration (`config.json`) and desktop layout (`desktop-layout.json`).
 */
export function createConfigStore({ dataDir, catalog } = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw createConfigError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const resolvedCatalog = catalog || loadDefaultCatalog();
  const categoryRiskMap = buildCategoryRiskMap(resolvedCatalog);
  const configPath = path.join(dataDir, 'config.json');
  const desktopLayoutPath = path.join(dataDir, 'desktop-layout.json');

  let cachedConfig = null;

  function load() {
    const raw = readJsonSafe(configPath, null);
    cachedConfig = sanitizeConfig(raw, categoryRiskMap);
    if (!fs.existsSync(configPath)) {
      writeJsonAtomic(configPath, cachedConfig);
    }
    return structuredClone(cachedConfig);
  }

  function get() {
    if (!cachedConfig) {
      return load();
    }
    return structuredClone(cachedConfig);
  }

  function update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw createConfigError('INVALID_PARAMS', '配置更新参数必须是对象');
    }

    const current = get();

    if (patch.theme !== undefined && !VALID_THEMES.has(patch.theme)) {
      throw createConfigError('INVALID_PARAMS', `不支持的主题：${patch.theme}`);
    }
    if (patch.defaultWindowMode !== undefined && !VALID_WINDOW_MODES.has(patch.defaultWindowMode)) {
      throw createConfigError('INVALID_PARAMS', `不支持的窗口形态：${patch.defaultWindowMode}`);
    }
    if (patch.defaultPermissionRules !== undefined) {
      const rulesPatch = patch.defaultPermissionRules;
      if (!rulesPatch || typeof rulesPatch !== 'object' || Array.isArray(rulesPatch)) {
        throw createConfigError('INVALID_PARAMS', 'defaultPermissionRules 必须是对象');
      }
      if (rulesPatch.medium !== undefined && !VALID_POLICIES.has(rulesPatch.medium)) {
        throw createConfigError('INVALID_PARAMS', `非法的默认权限策略：${rulesPatch.medium}`);
      }
      if (rulesPatch.categories !== undefined) {
        if (!rulesPatch.categories || typeof rulesPatch.categories !== 'object' || Array.isArray(rulesPatch.categories)) {
          throw createConfigError('INVALID_PARAMS', 'defaultPermissionRules.categories 必须是对象');
        }
        for (const [catId, policy] of Object.entries(rulesPatch.categories)) {
          if (!VALID_POLICIES.has(policy)) {
            throw createConfigError('INVALID_PARAMS', `非法的分类默认策略 (${catId})：${policy}`);
          }
        }
      }
    }

    const merged = {
      ...current,
      ...patch,
      perAppCacheLimitsMb: {
        ...current.perAppCacheLimitsMb,
        ...(patch.perAppCacheLimitsMb && typeof patch.perAppCacheLimitsMb === 'object' ? patch.perAppCacheLimitsMb : {})
      },
      resourceLimits: {
        ...current.resourceLimits,
        ...(patch.resourceLimits && typeof patch.resourceLimits === 'object' ? patch.resourceLimits : {})
      },
      defaultPermissionRules: {
        ...current.defaultPermissionRules,
        ...(patch.defaultPermissionRules || {}),
        categories: {
          ...current.defaultPermissionRules.categories,
          ...(patch.defaultPermissionRules?.categories || {})
        }
      }
    };

    cachedConfig = sanitizeConfig(merged, categoryRiskMap);
    writeJsonAtomic(configPath, cachedConfig);
    return structuredClone(cachedConfig);
  }

  function getDesktopLayout() {
    const raw = readJsonSafe(desktopLayoutPath, null);
    return sanitizeDesktopLayout(raw);
  }

  function saveDesktopLayout(layout) {
    if (!layout || typeof layout !== 'object' || Array.isArray(layout)) {
      throw createConfigError('INVALID_PARAMS', 'desktop layout 必须是对象');
    }
    const sanitized = sanitizeDesktopLayout(layout);
    writeJsonAtomic(desktopLayoutPath, sanitized);
    return sanitized;
  }

  function removeAppFromDesktopLayout(appId) {
    if (typeof appId !== 'string' || appId.length === 0) {
      return getDesktopLayout();
    }
    const layout = getDesktopLayout();
    const next = {
      ...layout,
      order: layout.order.filter((id) => id !== appId),
      recentApps: layout.recentApps.filter((id) => id !== appId),
      folders: layout.folders.map((folder) => ({
        ...folder,
        appIds: folder.appIds.filter((id) => id !== appId)
      }))
    };
    delete next.categories[appId];
    return saveDesktopLayout(next);
  }

  return {
    load,
    get,
    update,
    getDesktopLayout,
    saveDesktopLayout,
    removeAppFromDesktopLayout
  };
}
