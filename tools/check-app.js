import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSafePath } from '../server/utils/fs-safe.js';
import { unpackZip } from '../server/utils/zip.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CATALOG_PATH = path.join(PROJECT_ROOT, 'config', 'permissions.catalog.json');

const MANIFEST_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const VALID_WINDOW_MODES = new Set(['mini', 'large', 'tablet']);
const ALLOWED_EXTERNAL_TOOLS = new Set([
  'media.probe',
  'media.thumbnail',
  'media.extractAudio',
  'media.transcode',
  'media.clip'
]);

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.html', '.htm', '.css']);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);

const OBFUSCATION_SIGNATURES = [
  { name: 'packer-eval', regex: /eval\(\s*function\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/ },
  { name: 'hex-identifiers', regex: /_0x[a-f0-9]{3,}/ },
  { name: 'hex-escape-run', regex: /(?:\\x[0-9a-fA-F]{2}){10,}/ },
  { name: 'control-flow-flatten', regex: /while\s*\(\s*!!\s*\[\s*\]\s*\)/ },
  { name: 'charcode-obfuscation', regex: /String\.fromCharCode\(\s*(?:\d+\s*,\s*){9,}\d+\s*\)/ },
  { name: 'atob-eval', regex: /(?:eval|new\s+Function)\(\s*atob\(/ },
  { name: 'dynamic-eval', regex: /\b(?:eval|new\s+Function)\s*\(/ }
];

const DSH_FORBIDDEN_PATTERNS = [
  {
    name: 'direct-dsh-global',
    regex: /\b(?:window\s*\.\s*parent|parent|window\s*\.\s*top|top|globalThis|self|window)\s*\.\s*DSH\b/,
    message: '禁止直接访问 DSH 全局对象，必须通过 PhoneSDK.dsh 接口调用'
  },
  {
    name: 'dsh-internal-keyword',
    regex: /(?:dsh-host-adapter|__DSH_INTERNAL__|dshInternal)/,
    message: '禁止引用 DSH 宿主内部模块或私有变量'
  }
];

const FRONTEND_BYPASS_PATTERNS = [
  {
    name: 'direct-external-fetch',
    regex: /\bfetch\s*\(\s*['"`]https?:\/\//i,
    message: '前端禁止直接使用 fetch 请求外部网址，请改用 PhoneSDK.net.request'
  },
  {
    name: 'external-script-tag',
    regex: /<script\b[^>]*\bsrc\s*=\s*['"]https?:\/\//i,
    message: '禁止加载外部 CDN 脚本，应用必须离线可读且零第三方依赖'
  },
  {
    name: 'direct-external-ws',
    regex: /\bnew\s+(?:WebSocket|EventSource)\s*\(\s*['"`](?:https?|wss?):\/\//i,
    message: '前端禁止直接连接外部 WebSocket/EventSource 绕过小手机网络代理'
  }
];

function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const permIds = new Set();
  for (const cat of raw.categories || []) {
    for (const perm of cat.permissions || []) {
      permIds.add(perm.id);
    }
  }
  return { raw, permIds };
}

function isWildcardOrBadDomain(domain) {
  const trimmed = domain.trim().toLowerCase();
  return (
    trimmed.length === 0 ||
    trimmed === '*' ||
    trimmed === '*.*' ||
    trimmed.startsWith('*.') ||
    trimmed.includes('*') ||
    trimmed.includes('://') ||
    trimmed.includes('/')
  );
}

function resolvePackageRootDir(extractedDir) {
  if (fs.existsSync(path.join(extractedDir, 'manifest.json'))) {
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

function stripCommentsForSecurityScan(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function checkCodeFile(relPath, content, ext) {
  const errors = [];
  const isJs = JS_EXTS.has(ext);
  const isBackend = relPath.startsWith('backend/');

  const lines = content.split(/\r?\n/);
  if (isJs) {
    if (content.length > 1000 && content.length / Math.max(1, lines.length) > 180) {
      errors.push(`${relPath}: 疑似压缩/丑化代码（平均行长过大，禁止压缩发布）`);
    }
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 400 && !line.trimStart().startsWith('//')) {
        errors.push(`${relPath}:${i + 1}: 单行代码过长 (${line.length} 字符 > 400)，请保持明文换行可读`);
        break;
      }
    }
  } else if (ext === '.html' || ext === '.htm') {
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptRegex.exec(content)) !== null) {
      const body = match[1];
      if (body.trim().length > 0) {
        errors.push(...checkCodeFile(`${relPath} <script>`, body, '.js'));
      }
    }
  }

  for (const sig of OBFUSCATION_SIGNATURES) {
    if (sig.regex.test(content)) {
      errors.push(`${relPath}: 检测到禁止的混淆或动态求值特征 (${sig.name})`);
    }
  }

  const scanTarget = isJs ? stripCommentsForSecurityScan(content) : content;

  for (const rule of DSH_FORBIDDEN_PATTERNS) {
    if (rule.regex.test(scanTarget)) {
      errors.push(`${relPath}: ${rule.message}`);
    }
  }

  if (!isBackend) {
    for (const rule of FRONTEND_BYPASS_PATTERNS) {
      if (rule.regex.test(scanTarget)) {
        errors.push(`${relPath}: ${rule.message}`);
      }
    }
  }

  return errors;
}

/**
 * Validate an app directory or `.dshphone`/`.zip` package against manifest,
 * permission catalog, plaintext readability, and DSH isolation rules.
 */
export function checkApp(targetPath, { catalogPath = DEFAULT_CATALOG_PATH } = {}) {
  const errors = [];
  const warnings = [];
  let manifest = null;
  let checkedFiles = 0;

  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return {
      ok: false,
      targetPath: String(targetPath || ''),
      appId: null,
      version: null,
      manifest: null,
      checkedFiles: 0,
      errors: ['请提供要检查的应用目录或 .dshphone 包路径'],
      warnings
    };
  }

  const resolvedTarget = path.resolve(targetPath);
  if (!fs.existsSync(resolvedTarget)) {
    return {
      ok: false,
      targetPath: resolvedTarget,
      appId: null,
      version: null,
      manifest: null,
      checkedFiles: 0,
      errors: [`目标路径不存在：${resolvedTarget}`],
      warnings
    };
  }

  let tempDir = null;
  let pkgRoot = resolvedTarget;

  try {
    const stat = fs.statSync(resolvedTarget);
    if (stat.isFile()) {
      const lower = resolvedTarget.toLowerCase();
      if (!lower.endsWith('.dshphone') && !lower.endsWith('.zip')) {
        errors.push(`不支持的文件格式（仅支持目录、.dshphone 或 .zip）：${resolvedTarget}`);
        return { ok: false, targetPath: resolvedTarget, appId: null, version: null, manifest: null, checkedFiles: 0, errors, warnings };
      }
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-check-app-'));
      unpackZip(resolvedTarget, tempDir);
      pkgRoot = resolvePackageRootDir(tempDir);
    } else if (!stat.isDirectory()) {
      errors.push(`目标既不是目录也不是包文件：${resolvedTarget}`);
      return { ok: false, targetPath: resolvedTarget, appId: null, version: null, manifest: null, checkedFiles: 0, errors, warnings };
    }

    // 1. Validate manifest.json
    const manifestPath = path.join(pkgRoot, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push('缺少必填文件 manifest.json');
      return { ok: false, targetPath: resolvedTarget, appId: null, version: null, manifest: null, checkedFiles: 0, errors, warnings };
    }

    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`manifest.json JSON 解析失败：${err.message}`);
      return { ok: false, targetPath: resolvedTarget, appId: null, version: null, manifest: null, checkedFiles: 0, errors, warnings };
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      errors.push('manifest.json 顶层必须是 JSON 对象');
      return { ok: false, targetPath: resolvedTarget, appId: null, version: null, manifest: null, checkedFiles: 0, errors, warnings };
    }

    if (typeof manifest.id !== 'string' || !MANIFEST_ID_PATTERN.test(manifest.id)) {
      errors.push(`manifest.id 非法（须小写字母开头，仅含小写字母/数字/中划线，长度 2~40）：${manifest.id}`);
    }
    if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
      errors.push('manifest.name 不能为空');
    }
    if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
      errors.push('manifest.version 不能为空');
    }

    const entryRel = typeof manifest.entry === 'string' && manifest.entry.trim()
      ? manifest.entry.trim()
      : 'index.html';
    try {
      const entryAbs = resolveSafePath(pkgRoot, entryRel);
      if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
        errors.push(`入口页面不存在：${entryRel}`);
      }
    } catch (err) {
      errors.push(`入口路径非法 (${entryRel})：${err.message}`);
    }

    if (manifest.icon !== undefined) {
      if (typeof manifest.icon !== 'string' || manifest.icon.trim().length === 0) {
        errors.push('manifest.icon 若填写则必须是非空路径');
      } else {
        try {
          const iconAbs = resolveSafePath(pkgRoot, manifest.icon);
          if (!fs.existsSync(iconAbs) || !fs.statSync(iconAbs).isFile()) {
            errors.push(`图标文件不存在：${manifest.icon}`);
          }
        } catch (err) {
          errors.push(`图标路径非法 (${manifest.icon})：${err.message}`);
        }
      }
    }

    if (manifest.window !== undefined) {
      if (!manifest.window || typeof manifest.window !== 'object') {
        errors.push('manifest.window 必须是对象');
      } else if (
        manifest.window.defaultMode !== undefined &&
        !VALID_WINDOW_MODES.has(manifest.window.defaultMode)
      ) {
        errors.push(`manifest.window.defaultMode 非法（仅支持 mini / large / tablet）：${manifest.window.defaultMode}`);
      }
    }

    // 2. Validate permissions against catalog
    const { permIds } = loadCatalog(catalogPath);
    const perms = manifest.permissions || {};
    const declaredIds = new Set();

    if (typeof perms !== 'object' || Array.isArray(perms)) {
      errors.push('manifest.permissions 必须是对象');
    } else {
      for (const groupName of ['required', 'optional']) {
        const list = perms[groupName];
        if (list === undefined) continue;
        if (!Array.isArray(list)) {
          errors.push(`manifest.permissions.${groupName} 必须是数组`);
          continue;
        }
        for (const item of list) {
          if (!item || typeof item !== 'object') {
            errors.push(`permissions.${groupName} 中存在非对象项`);
            continue;
          }
          if (typeof item.id !== 'string' || !permIds.has(item.id)) {
            errors.push(`permissions.${groupName} 包含字典中不存在的权限 ID：${item.id}`);
          } else if (declaredIds.has(item.id)) {
            errors.push(`权限 ID 重复声明：${item.id}`);
          } else {
            declaredIds.add(item.id);
          }
          if (typeof item.reason !== 'string' || item.reason.trim().length === 0) {
            errors.push(`权限 ${item.id || '(未知)'} 必须填写非空的大白话申请原因 (reason)`);
          }
        }
      }
    }

    if (declaredIds.has('net.whitelist') || declaredIds.has('net.mediaProxy')) {
      if (!Array.isArray(manifest.whitelistDomains) || manifest.whitelistDomains.length === 0) {
        errors.push('申请 net.whitelist 或 net.mediaProxy 时必须提供非空的 whitelistDomains');
      } else {
        for (const d of manifest.whitelistDomains) {
          if (typeof d !== 'string' || isWildcardOrBadDomain(d)) {
            errors.push(`whitelistDomains 包含非法或通配符域名：${d}`);
          }
        }
      }
    }

    if (declaredIds.has('tools.mediaRun')) {
      if (!Array.isArray(manifest.externalTools) || manifest.externalTools.length === 0) {
        errors.push('申请 tools.mediaRun 时必须提供非空的 externalTools');
      } else {
        for (const toolAction of manifest.externalTools) {
          if (typeof toolAction !== 'string' || !ALLOWED_EXTERNAL_TOOLS.has(toolAction)) {
            errors.push(`externalTools 包含未受控的动作名：${toolAction}`);
          }
        }
      }
    }

    if (manifest.backend?.enabled) {
      const beEntry = typeof manifest.backend.entry === 'string' && manifest.backend.entry.trim()
        ? manifest.backend.entry.trim()
        : 'backend/index.js';
      try {
        const beAbs = resolveSafePath(pkgRoot, beEntry);
        if (!fs.existsSync(beAbs) || !fs.statSync(beAbs).isFile()) {
          errors.push(`启用了本地后台但入口文件不存在：${beEntry}`);
        }
      } catch (err) {
        errors.push(`本地后台入口路径非法 (${beEntry})：${err.message}`);
      }
      if (!declaredIds.has('system.localBackend')) {
        errors.push('启用 backend.enabled 时必须在 permissions 中声明 system.localBackend');
      }
    }

    // 3. Scan source files for plaintext readability and security isolation
    function walk(dir) {
      const dirents = fs.readdirSync(dir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink() || dirent.name === '.git' || dirent.name === 'node_modules') {
          continue;
        }
        const fullPath = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(fullPath);
        } else if (dirent.isFile()) {
          const ext = path.extname(dirent.name).toLowerCase();
          if (!CODE_EXTS.has(ext)) continue;
          checkedFiles += 1;
          const rel = path.relative(pkgRoot, fullPath).split(path.sep).join('/');
          const content = fs.readFileSync(fullPath, 'utf8');
          errors.push(...checkCodeFile(rel, content, ext));
        }
      }
    }

    walk(pkgRoot);

    if (checkedFiles === 0) {
      warnings.push('未发现可检查的前端或脚本源码文件');
    }

    return {
      ok: errors.length === 0,
      targetPath: resolvedTarget,
      appId: manifest.id || null,
      version: manifest.version || null,
      manifest,
      checkedFiles,
      errors,
      warnings
    };
  } catch (err) {
    errors.push(err?.message || '检查过程发生异常');
    return {
      ok: false,
      targetPath: resolvedTarget,
      appId: manifest?.id || null,
      version: manifest?.version || null,
      manifest,
      checkedFiles,
      errors,
      warnings
    };
  } finally {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function runCli() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('-'));
  const target = positional[0];

  if (!target) {
    console.error('用法：node tools/check-app.js <应用目录或 .dshphone 包路径> [--json]');
    process.exit(1);
  }

  const result = checkApp(target);

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`✅ 自检通过：${result.appId || '(未知)'} v${result.version || '?'}（共检查 ${result.checkedFiles} 个源码文件）`);
    for (const w of result.warnings) {
      console.warn(`⚠️ 提示：${w}`);
    }
  } else {
    console.error(`❌ 自检未通过（发现 ${result.errors.length} 个问题）：`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    for (const w of result.warnings) {
      console.warn(`  ⚠️ ${w}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
