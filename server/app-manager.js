import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureDir,
  readJsonSafe,
  removeDirSafe,
  resolveSafePath,
  writeJsonAtomic
} from './utils/fs-safe.js';
import { unpackZip } from './utils/zip.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function resolveInputPackagePath(rawPath) {
  if (fs.existsSync(rawPath)) return path.resolve(rawPath);
  if (!path.isAbsolute(rawPath)) {
    try {
      const pluginCandidate = resolveSafePath(PROJECT_ROOT, rawPath);
      if (fs.existsSync(pluginCandidate)) return pluginCandidate;
    } catch {
      // 忽略越界相对路径，按原路径报错
    }
  }
  return rawPath;
}

const MANIFEST_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.html', '.htm', '.css']);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);

const OBFUSCATION_SIGNATURES = [
  { name: 'packer-eval', regex: /eval\(\s*function\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/ },
  { name: 'hex-identifiers', regex: /_0x[a-f0-9]{3,}/ },
  { name: 'hex-escape-run', regex: /(?:\\x[0-9a-fA-F]{2}){10,}/ },
  { name: 'control-flow-flatten', regex: /while\s*\(\s*!!\s*\[\s*\]\s*\)/ },
  { name: 'charcode-obfuscation', regex: /String\.fromCharCode\(\s*(?:\d+\s*,\s*){9,}\d+\s*\)/ },
  { name: 'atob-eval', regex: /(?:eval|new\s+Function)\(\s*atob\(/ }
];

function createAppError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function compareVersions(a, b) {
  const pa = String(a || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function renameWithRetrySync(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') {
        throw err;
      }
      const until = Date.now() + 25 * (attempt + 1);
      while (Date.now() < until) {
        // brief retry wait for Windows handle release
      }
    }
  }
  throw lastErr;
}

function copyDirRecursive(srcDir, destDir) {
  ensureDir(destDir);
  const dirents = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink() || dirent.name === '.git' || dirent.name === 'node_modules') {
      continue;
    }
    const srcPath = path.join(srcDir, dirent.name);
    const destPath = path.join(destDir, dirent.name);
    if (dirent.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (dirent.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function resolvePackageRootDir(extractedDir) {
  const directManifest = path.join(extractedDir, 'manifest.json');
  if (fs.existsSync(directManifest)) {
    return extractedDir;
  }
  const entries = fs.readdirSync(extractedDir, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.') && d.name !== '__MACOSX');
  if (entries.length === 1 && entries[0].isDirectory()) {
    const nested = path.join(extractedDir, entries[0].name);
    if (fs.existsSync(path.join(nested, 'manifest.json'))) {
      return nested;
    }
  }
  return extractedDir;
}

function scanScriptContent(relPath, content, isJsFile) {
  const issues = [];
  const lines = content.split(/\r?\n/);

  if (isJsFile) {
    if (content.length > 1000 && content.length / Math.max(1, lines.length) > 180) {
      issues.push({
        file: relPath,
        reason: '疑似压缩/丑化代码（平均行长度过大）'
      });
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 400 && !line.trimStart().startsWith('//')) {
        issues.push({
          file: relPath,
          line: i + 1,
          reason: `单行代码过长 (${line.length} 字符 > 400)，禁止压缩丑化`
        });
        break;
      }
    }
  } else {
    // Check inline <script> blocks in HTML and excessively long non-SVG lines.
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptRegex.exec(content)) !== null) {
      const scriptBody = match[1];
      if (scriptBody.trim().length > 0) {
        issues.push(...scanScriptContent(`${relPath} <script>`, scriptBody, true));
      }
    }
  }

  for (const sig of OBFUSCATION_SIGNATURES) {
    if (sig.regex.test(content)) {
      issues.push({
        file: relPath,
        reason: `检测到常见代码混淆特征 (${sig.name})`
      });
    }
  }

  return issues;
}

/**
 * Manage app inspection, anti-obfuscation checks, install/upgrade (preserving user data),
 * and thorough uninstall.
 */
export function createAppManager({
  dataDir,
  permissionEngine,
  storageManager,
  configStore,
  hooks
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw createAppError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const appsInstalledRoot = path.join(dataDir, 'apps-installed');
  const appsMetaPath = path.join(dataDir, 'apps-meta.json');

  function assertValidManifest(pkgRoot) {
    const manifestPath = path.join(pkgRoot, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw createAppError('INVALID_MANIFEST', '应用包缺少 manifest.json', { statusCode: 400 });
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      throw createAppError('INVALID_MANIFEST', 'manifest.json 不是合法的 JSON', { statusCode: 400 });
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw createAppError('INVALID_MANIFEST', 'manifest.json 顶层必须是对象', { statusCode: 400 });
    }

    if (typeof manifest.id !== 'string' || !MANIFEST_ID_PATTERN.test(manifest.id)) {
      throw createAppError(
        'INVALID_MANIFEST',
        `应用 id 非法（仅允许小写字母开头、小写字母/数字/中划线，长度 2-40）：${manifest.id}`,
        { statusCode: 400 }
      );
    }

    if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
      throw createAppError('INVALID_MANIFEST', 'manifest.name 不能为空', { statusCode: 400 });
    }
    if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
      throw createAppError('INVALID_MANIFEST', 'manifest.version 不能为空', { statusCode: 400 });
    }

    const entryRel = typeof manifest.entry === 'string' && manifest.entry.trim()
      ? manifest.entry.trim()
      : 'index.html';
    const entryAbs = resolveSafePath(pkgRoot, entryRel);
    if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
      throw createAppError('INVALID_MANIFEST', `应用入口文件不存在：${entryRel}`, { statusCode: 400 });
    }

    if (manifest.backend?.enabled) {
      const beEntryRel = typeof manifest.backend.entry === 'string' && manifest.backend.entry.trim()
        ? manifest.backend.entry.trim()
        : 'backend/index.js';
      const beEntryAbs = resolveSafePath(pkgRoot, beEntryRel);
      if (!fs.existsSync(beEntryAbs) || !fs.statSync(beEntryAbs).isFile()) {
        throw createAppError('INVALID_MANIFEST', `声明了本地后台但入口不存在：${beEntryRel}`, { statusCode: 400 });
      }
    }

    permissionEngine.validateManifestPermissions(manifest);
    return {
      ...manifest,
      entry: entryRel
    };
  }

  /**
   * Check all source files in `dirPath` for minification or obfuscation.
   */
  function checkSourceReadability(dirPath) {
    if (typeof dirPath !== 'string' || !fs.existsSync(dirPath)) {
      throw createAppError('ENOENT', `待检查源码目录不存在：${dirPath}`);
    }

    const root = path.resolve(dirPath);
    const issues = [];
    let checkedFiles = 0;

    function walk(currentDir) {
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink() || dirent.name === '.git' || dirent.name === 'node_modules') {
          continue;
        }
        const fullPath = path.join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          walk(fullPath);
        } else if (dirent.isFile()) {
          const ext = path.extname(dirent.name).toLowerCase();
          if (!CODE_EXTS.has(ext)) {
            continue;
          }
          checkedFiles += 1;
          const relPath = path.relative(root, fullPath).split(path.sep).join('/');
          const content = fs.readFileSync(fullPath, 'utf8');
          const fileIssues = scanScriptContent(relPath, content, JS_EXTS.has(ext));
          issues.push(...fileIssues);
        }
      }
    }

    walk(root);

    return {
      ok: issues.length === 0,
      readable: issues.length === 0,
      checkedFiles,
      issues
    };
  }

  /**
   * Resolve a source input (directory path, zip path, zipBuffer, or zipBase64)
   * into an inspectable directory, executing `fn(pkgRoot)` and cleaning up temp dirs.
   */
  function withResolvedPackage(sourceInput, fn) {
    let inputObj;
    if (typeof sourceInput === 'string') {
      if (sourceInput.toLowerCase().endsWith('.zip') || sourceInput.toLowerCase().endsWith('.dshphone')) {
        inputObj = { zipPath: sourceInput };
      } else {
        inputObj = { sourcePath: sourceInput };
      }
    } else if (Buffer.isBuffer(sourceInput) || sourceInput instanceof Uint8Array) {
      inputObj = { zipBuffer: sourceInput };
    } else if (sourceInput && typeof sourceInput === 'object') {
      inputObj = sourceInput;
    } else {
      throw createAppError('INVALID_PARAMS', '必须提供有效的应用包路径或 ZIP 数据', { statusCode: 400 });
    }

    let tempDir = null;
    try {
      let pkgRoot;
      if (inputObj.zipBuffer || inputObj.zipBase64 || inputObj.zipPath || (
        typeof inputObj.sourcePath === 'string' &&
        (inputObj.sourcePath.toLowerCase().endsWith('.zip') || inputObj.sourcePath.toLowerCase().endsWith('.dshphone'))
      )) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phone-pkg-'));
        let zipBuf;
        if (inputObj.zipBuffer) {
          zipBuf = Buffer.isBuffer(inputObj.zipBuffer)
            ? inputObj.zipBuffer
            : Buffer.from(inputObj.zipBuffer);
        } else if (inputObj.zipBase64) {
          zipBuf = Buffer.from(inputObj.zipBase64, 'base64');
        } else {
          const rawZipFile = inputObj.zipPath || inputObj.sourcePath;
          const zipFile = resolveInputPackagePath(rawZipFile);
          if (!fs.existsSync(zipFile)) {
            throw createAppError('ENOENT', `应用包文件不存在：${rawZipFile}`, { statusCode: 404 });
          }
          zipBuf = fs.readFileSync(zipFile);
        }
        unpackZip(zipBuf, tempDir);
        pkgRoot = resolvePackageRootDir(tempDir);
      } else if (typeof inputObj.sourcePath === 'string' && inputObj.sourcePath.length > 0) {
        const resolvedSourceDir = resolveInputPackagePath(inputObj.sourcePath);
        if (!fs.existsSync(resolvedSourceDir) || !fs.statSync(resolvedSourceDir).isDirectory()) {
          throw createAppError('ENOENT', `应用目录不存在：${inputObj.sourcePath}`, { statusCode: 404 });
        }
        pkgRoot = path.resolve(resolvedSourceDir);
      } else {
        throw createAppError('INVALID_PARAMS', '请提供 sourcePath、zipBuffer 或 zipBase64', { statusCode: 400 });
      }

      return fn(pkgRoot);
    } finally {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }

  function inspectPackage(sourceInput) {
    return withResolvedPackage(sourceInput, (pkgRoot) => {
      const manifest = assertValidManifest(pkgRoot);
      const readability = checkSourceReadability(pkgRoot);
      const targetAppDir = resolveSafePath(appsInstalledRoot, manifest.id);
      const isUpgrade = fs.existsSync(targetAppDir);
      let existingVersion = null;
      let existingPermissions = null;
      if (isUpgrade) {
        const oldManifest = readJsonSafe(path.join(targetAppDir, 'manifest.json'), null);
        existingVersion = oldManifest?.version || null;
        existingPermissions = permissionEngine.getAppPermissions(manifest.id, null);
      }
      const preview = permissionEngine.buildInstallPreview(manifest, existingPermissions);

      return {
        manifest,
        preview,
        readability,
        isUpgrade,
        existingVersion,
        existingPermissions: existingPermissions?.permissions || null,
        existingPromptAfterDeny:
          typeof existingPermissions?.promptAfterDeny === 'boolean'
            ? existingPermissions.promptAfterDeny
            : null
      };
    });
  }

  async function installApp({ sourcePath, zipBuffer, zipBase64, decisions, promptAfterDeny } = {}) {
    const resolvedInput = { sourcePath, zipBuffer, zipBase64 };
    ensureDir(appsInstalledRoot);
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    let stagingDir = null;
    let inspected = null;

    try {
      inspected = withResolvedPackage(resolvedInput, (pkgRoot) => {
        const manifest = assertValidManifest(pkgRoot);
        const readability = checkSourceReadability(pkgRoot);
        if (!readability.ok) {
          throw createAppError(
            'OBFUSCATED_CODE',
            `源码明文可读检查未通过：${readability.issues.map((i) => `${i.file}: ${i.reason}`).join('; ')}`,
            { issues: readability.issues, statusCode: 400 }
          );
        }

        const appId = manifest.id;
        const targetAppDir = resolveSafePath(appsInstalledRoot, appId);
        const isUpgrade = fs.existsSync(targetAppDir);

        // Validate decisions upfront before touching installed code.
        if (decisions !== undefined && decisions !== null) {
          const validated = permissionEngine.validateManifestPermissions(manifest);
          if (typeof decisions !== 'object' || Array.isArray(decisions)) {
            throw createAppError('INVALID_PARAMS', 'decisions 必须是对象', { statusCode: 400 });
          }
          for (const [permId, st] of Object.entries(decisions)) {
            if (!validated.declaredIds.has(permId)) {
              throw createAppError('NOT_DECLARED', `权限 ${permId} 未在应用清单中声明`, {
                permissionId: permId,
                statusCode: 400
              });
            }
            if (st !== 'allow' && st !== 'deny' && st !== 'ask') {
              throw createAppError('INVALID_PARAMS', `非法的权限状态 (${permId})：${st}`, {
                statusCode: 400
              });
            }
          }
        }

        stagingDir = path.join(appsInstalledRoot, `.staging-${appId}-${stamp}`);
        copyDirRecursive(pkgRoot, stagingDir);

        return { manifest, appId, targetAppDir, isUpgrade };
      });

      const { manifest, appId, targetAppDir, isUpgrade } = inspected;

      if (isUpgrade) {
        await hooks?.onBeforeUpgrade?.(appId);
      }

      const backupDir = path.join(appsInstalledRoot, `.backup-${appId}-${stamp}`);
      let movedOldToBackup = false;

      try {
        if (fs.existsSync(targetAppDir)) {
          renameWithRetrySync(targetAppDir, backupDir);
          movedOldToBackup = true;
        }
        renameWithRetrySync(stagingDir, targetAppDir);
        stagingDir = null;
        if (movedOldToBackup && fs.existsSync(backupDir)) {
          removeDirSafe(backupDir, appsInstalledRoot);
        }
      } catch (swapErr) {
        if (movedOldToBackup && fs.existsSync(backupDir) && !fs.existsSync(targetAppDir)) {
          try {
            renameWithRetrySync(backupDir, targetAppDir);
          } catch {
            // Preserve backupDir on disk if automatic rollback also hits OS lock.
          }
        }
        throw swapErr;
      }

      // Initialize or upgrade permissions (preserving existing grants/denials on upgrade).
      permissionEngine.initAppPermissions(appId, manifest, decisions, promptAfterDeny);

      // Update install metadata without touching storage/cache/windowState.
      const metaMap = readJsonSafe(appsMetaPath, {});
      const now = new Date().toISOString();
      metaMap[appId] = {
        installedAt: metaMap[appId]?.installedAt || now,
        updatedAt: now
      };
      writeJsonAtomic(appsMetaPath, metaMap);

      // Ensure desktop layout registers the app while preserving existing order on upgrade.
      if (configStore) {
        const layout = configStore.getDesktopLayout();
        let changed = false;
        if (!layout.order.includes(appId)) {
          layout.order.push(appId);
          changed = true;
        }
        if (manifest.category && layout.categories[appId] !== manifest.category) {
          layout.categories[appId] = manifest.category;
          changed = true;
        }
        if (changed) {
          configStore.saveDesktopLayout(layout);
        }
      }

      const appRecord = getApp(appId, { includeCache: true });
      await hooks?.onAfterInstall?.(appRecord, { isUpgrade });

      return {
        ...appRecord,
        isUpgrade
      };
    } finally {
      if (stagingDir && fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  }

  function getAppDir(appId) {
    if (typeof appId !== 'string' || !MANIFEST_ID_PATTERN.test(appId)) {
      throw createAppError('INVALID_APP_ID', `非法的应用 ID：${appId}`, { statusCode: 400 });
    }
    return resolveSafePath(appsInstalledRoot, appId);
  }

  function getApp(appId, { includeCache = false } = {}) {
    const appDir = getAppDir(appId);
    const manifestPath = path.join(appDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return null;
    }

    const manifest = readJsonSafe(manifestPath, null);
    if (!manifest) {
      return null;
    }

    const metaMap = readJsonSafe(appsMetaPath, {});
    const meta = metaMap[appId] || {};
    const permissions = permissionEngine.getAppPermissions(appId, manifest);
    const windowState = storageManager ? storageManager.getWindowState(appId) : null;
    const cache =
      includeCache && storageManager
        ? storageManager.getCacheStats(appId)
        : { appId, bytes: 0, fileCount: 0 };

    return {
      id: appId,
      manifest,
      installedAt: meta.installedAt || null,
      updatedAt: meta.updatedAt || null,
      permissions,
      windowState,
      cache
    };
  }

  function listApps({ includeCache = true } = {}) {
    if (!fs.existsSync(appsInstalledRoot)) {
      return [];
    }

    const dirents = fs.readdirSync(appsInstalledRoot, { withFileTypes: true });
    const apps = [];

    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) {
        continue;
      }
      if (!MANIFEST_ID_PATTERN.test(dirent.name)) {
        continue;
      }
      const app = getApp(dirent.name, { includeCache });
      if (app) {
        apps.push(app);
      }
    }

    if (configStore) {
      const order = configStore.getDesktopLayout().order || [];
      const orderIndex = new Map(order.map((id, idx) => [id, idx]));
      apps.sort((a, b) => {
        const ia = orderIndex.has(a.id) ? orderIndex.get(a.id) : Number.MAX_SAFE_INTEGER;
        const ib = orderIndex.has(b.id) ? orderIndex.get(b.id) : Number.MAX_SAFE_INTEGER;
        if (ia !== ib) {
          return ia - ib;
        }
        return a.id.localeCompare(b.id);
      });
    }

    return apps;
  }

  function listBundledUpdates(bundledAppsDir = path.join(PROJECT_ROOT, 'apps'), appIds = ['note-book', 'music', 'hongguo']) {
    const items = [];
    for (const appId of appIds) {
      const sourcePath = path.join(bundledAppsDir, appId);
      const manifestPath = path.join(sourcePath, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      const bundledManifest = readJsonSafe(manifestPath, null);
      if (!bundledManifest) continue;
      const installedApp = getApp(appId, { includeCache: false });
      const installedVersion = installedApp?.manifest?.version || null;
      const bundledVersion = bundledManifest.version || '1.0.0';
      const hasUpdate = Boolean(installedApp) && compareVersions(bundledVersion, installedVersion) > 0;
      items.push({
        id: appId,
        name: bundledManifest.name || appId,
        description: bundledManifest.description || '',
        installed: Boolean(installedApp),
        installedVersion,
        bundledVersion,
        hasUpdate,
        sourcePath
      });
    }
    return items;
  }

  async function uninstallApp(appId) {
    const appDir = getAppDir(appId);
    if (!fs.existsSync(appDir)) {
      throw createAppError('APP_NOT_FOUND', `应用未安装：${appId}`, { statusCode: 404 });
    }

    // Decoupled lifecycle hook so backendHost/quickbar/tasks can stop before deletion.
    await hooks?.onBeforeUninstall?.(appId);

    // 1. Remove installed app code
    removeDirSafe(appDir, appsInstalledRoot);

    // 2. Remove private storage, cache, and window-state entry
    if (storageManager) {
      storageManager.deleteAllAppData(appId);
    }

    // 3. Remove permission records
    if (permissionEngine) {
      permissionEngine.deleteAppPermissions(appId);
    }

    // 4. Remove desktop layout references
    if (configStore) {
      const layout = configStore.getDesktopLayout();
      layout.order = layout.order.filter((id) => id !== appId);
      layout.recentApps = layout.recentApps.filter((id) => id !== appId);
      delete layout.categories[appId];
      layout.folders = layout.folders.map((folder) => ({
        ...folder,
        appIds: folder.appIds.filter((id) => id !== appId)
      }));
      configStore.saveDesktopLayout(layout);
    }

    // 5. Remove install metadata
    const metaMap = readJsonSafe(appsMetaPath, {});
    if (Object.hasOwn(metaMap, appId)) {
      delete metaMap[appId];
      writeJsonAtomic(appsMetaPath, metaMap);
    }

    await hooks?.onAfterUninstall?.(appId);

    return {
      uninstalled: true,
      appId
    };
  }

  return {
    checkSourceReadability,
    inspectPackage,
    installApp,
    listApps,
    listBundledUpdates,
    getApp,
    getAppDir,
    uninstallApp
  };
}
