import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ensureDir, resolveSafePath } from './utils/fs-safe.js';

const AUDIO_CODEC_MAP = Object.freeze({
  mp3: 'libmp3lame',
  aac: 'aac',
  wav: 'pcm_s16le',
  flac: 'flac',
});

const TRANSCODE_FORMATS = new Set(['mp4', 'webm', 'mp3', 'm4a']);
const TRANSCODE_PRESETS = new Set(['fast', 'balanced']);
const SHELL_META_PATTERN = /[;&|`$<>!\r\n]/;

function createToolError(code, message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function assertCleanString(val, fieldName) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw createToolError('INVALID_PARAMS', `${fieldName} 必须是非空字符串`, 400);
  }
  if (val.includes('\0') || SHELL_META_PATTERN.test(val)) {
    throw createToolError('INVALID_PARAMS', `${fieldName} 包含非法特殊字符`, 400);
  }
  return val.trim();
}

function assertSafeRelativeOutputName(outputName, defaultExt) {
  const cleaned = assertCleanString(outputName || `output.${defaultExt}`, 'outputName').replaceAll('\\', '/');
  if (path.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned) || cleaned.split('/').includes('..')) {
    throw createToolError('INVALID_PARAMS', `非法的输出文件名: ${outputName}`, 400);
  }
  return cleaned.replace(/^\/+/, '');
}

function normalizeToolSpec(spec) {
  if (Array.isArray(spec) && spec.length > 0) {
    const parts = spec.map((item) => String(item));
    return {
      bin: parts[0],
      prefixArgs: parts.slice(1),
      displayPath: parts.join(' '),
    };
  }
  const str = String(spec || '');
  return {
    bin: str,
    prefixArgs: [],
    displayPath: str,
  };
}

function probeBinary(spec) {
  const { bin, prefixArgs, displayPath } = normalizeToolSpec(spec);
  try {
    const res = spawnSync(bin, [...prefixArgs, '-version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (res.error) {
      return { available: false, path: displayPath, version: null, error: res.error.message };
    }
    const firstLine = String(res.stdout || res.stderr || '').split(/\r?\n/)[0] || '';
    return {
      available: res.status === 0,
      path: displayPath,
      version: firstLine.trim() || null,
    };
  } catch (err) {
    return { available: false, path: displayPath, version: null, error: err.message };
  }
}

function execBinary(spec, args, { timeoutMs = 60000 } = {}) {
  const { bin, prefixArgs, displayPath } = normalizeToolSpec(spec);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...prefixArgs, ...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const MAX_LOG_BYTES = 4 * 1024 * 1024;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        try {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          // ignore
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略
      }
    }, timeoutMs);

    child.stdout?.on('data', (c) => {
      if (stdoutLen < MAX_LOG_BYTES) {
        stdoutChunks.push(c);
        stdoutLen += c.length;
      }
    });
    child.stderr?.on('data', (c) => {
      if (stderrLen < MAX_LOG_BYTES) {
        stderrChunks.push(c);
        stderrLen += c.length;
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(createToolError('TOOL_UNAVAILABLE', `未找到可执行工具: ${displayPath}`, 503));
      } else {
        reject(createToolError('TOOL_UNAVAILABLE', `工具执行启动失败: ${err.message}`, 503));
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        reject(createToolError('TIMEOUT', `外部工具执行超时 (${timeoutMs}ms)`, 504));
        return;
      }
      if (code !== 0) {
        reject(
          createToolError(
            'TOOL_UNAVAILABLE',
            `外部工具执行失败 (exit=${code}): ${stderr.slice(-500) || stdout.slice(-500)}`,
            500
          )
        );
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

/**
 * 创建受控外部工具代跑器（如 ffmpeg / ffprobe）：
 * - 严格禁止自由拼接命令字符串，全部动作使用固定白名单参数数组与 `shell: false`
 * - 输入输出路径严格限制在本应用私有文件目录、缓存目录或手选单文件句柄内
 * - 支持传入 `toolPaths` 覆盖可执行路径（方便测试使用替身脚本）
 */
export function createToolRunner({
  dataDir,
  appManager,
  permissionEngine,
  storageManager,
  configStore,
  toolPaths = {},
  timeoutMs = 60000,
} = {}) {
  const resolvedPaths = {
    ffmpeg: toolPaths.ffmpeg || process.env.DSH_FFMPEG_PATH || 'ffmpeg',
    ffprobe: toolPaths.ffprobe || process.env.DSH_FFPROBE_PATH || 'ffprobe',
  };

  function probeTools() {
    return {
      ffmpeg: probeBinary(resolvedPaths.ffmpeg),
      ffprobe: probeBinary(resolvedPaths.ffprobe),
    };
  }

  function resolveInputPath(appId, input, pickedHandles) {
    const cleaned = assertCleanString(input, 'input');

    // 1. 支持手选单文件句柄 (pick_...)
    if (pickedHandles && pickedHandles.has(cleaned)) {
      const record = pickedHandles.get(cleaned);
      if (record.appId !== appId) {
        throw createToolError('PATH_ESCAPE', '无权访问其他应用的手选文件句柄', 403);
      }
      const cacheRoot = path.join(dataDir, 'cache', appId);
      const full = resolveSafePath(cacheRoot, record.relCachePath);
      if (!fs.existsSync(full)) {
        throw createToolError('ENOENT', '手选文件缓存已不存在', 404);
      }
      return full;
    }

    // 2. 支持显式 cache: 前缀或默认私有 files/ 目录
    let baseRoot;
    let relPath;
    if (cleaned.startsWith('cache:')) {
      baseRoot = path.join(dataDir, 'cache', appId);
      relPath = cleaned.slice('cache:'.length);
    } else {
      baseRoot = path.join(dataDir, 'storage', appId, 'files');
      relPath = cleaned.startsWith('files:') ? cleaned.slice('files:'.length) : cleaned;
    }

    if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
      throw createToolError('PATH_ESCAPE', '禁止传入绝对路径，只能操作应用私有或缓存目录文件', 403);
    }

    const fullPath = resolveSafePath(baseRoot, relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw createToolError('ENOENT', `输入文件不存在: ${cleaned}`, 404);
    }
    return fullPath;
  }

  function resolveOutputTarget(appId, outputName, defaultExt, outputScope = 'cache') {
    let scope = outputScope === 'files' ? 'files' : 'cache';
    let rawName = outputName || `output_${Date.now()}.${defaultExt}`;
    if (typeof rawName === 'string' && rawName.startsWith('files:')) {
      scope = 'files';
      rawName = rawName.slice('files:'.length);
    } else if (typeof rawName === 'string' && rawName.startsWith('cache:')) {
      scope = 'cache';
      rawName = rawName.slice('cache:'.length);
    }

    const safeRel = assertSafeRelativeOutputName(rawName, defaultExt);
    const rootDir =
      scope === 'files'
        ? path.join(dataDir, 'storage', appId, 'files')
        : path.join(dataDir, 'cache', appId, 'tools');
    const fullPath = resolveSafePath(rootDir, safeRel);
    ensureDir(path.dirname(fullPath));

    const cacheRoot = path.join(dataDir, 'cache', appId);
    const relFromScope =
      scope === 'files'
        ? path.relative(rootDir, fullPath).split(path.sep).join('/')
        : path.relative(cacheRoot, fullPath).split(path.sep).join('/');

    return {
      scope,
      fullPath,
      relPath: relFromScope,
    };
  }

  function enforceToolCacheQuota(appId, target) {
    if (target.scope !== 'cache' || !storageManager?.enforceCacheQuota) return;
    const limitBytes = storageManager.getCacheLimitBytes
      ? storageManager.getCacheLimitBytes(appId, configStore)
      : null;
    if (typeof limitBytes === 'number' && limitBytes > 0) {
      storageManager.enforceCacheQuota(appId, limitBytes, { keepFilePath: target.fullPath });
    }
  }

  async function run(appId, params = {}, { pickedHandles, grantToken = null } = {}) {
    const app = await appManager.getApp(appId);
    if (!app) {
      throw createToolError('APP_NOT_FOUND', `应用不存在: ${appId}`, 404);
    }

    const perm = await permissionEngine.checkPermission(appId, app.manifest, 'tools.mediaRun', {
      grantToken,
      consumeGrant: true,
    });
    if (!perm?.allowed) {
      throw createToolError(
        perm?.code || 'PERMISSION_DENIED',
        perm?.message || '未授权代跑受控外部工具 (tools.mediaRun)',
        403,
        { permissionId: 'tools.mediaRun', details: perm }
      );
    }

    const action = params?.action;
    if (!action || typeof action !== 'string') {
      throw createToolError('INVALID_PARAMS', '缺少工具动作 action', 400);
    }

    const declaredTools = Array.isArray(app.manifest?.externalTools) ? app.manifest.externalTools : [];
    if (!declaredTools.includes(action)) {
      throw createToolError(
        'NOT_DECLARED',
        `应用清单 externalTools 未声明动作: ${action}`,
        403,
        { action }
      );
    }

    const inputPath = resolveInputPath(appId, params.input, pickedHandles);
    const options = params.options && typeof params.options === 'object' ? params.options : {};
    const outputScope = options.outputScope || params.outputScope || 'cache';

    if (action === 'media.probe') {
      const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputPath];
      const { stdout } = await execBinary(resolvedPaths.ffprobe, args, { timeoutMs });
      let parsed = null;
      try {
        parsed = JSON.parse(stdout || '{}');
      } catch {
        parsed = { raw: stdout };
      }
      return { action, probe: parsed };
    }

    if (action === 'media.thumbnail') {
      const timeSec = options.timeSec !== undefined ? Number(options.timeSec) : 0;
      const width = options.width !== undefined ? Number(options.width) : 320;
      if (!Number.isFinite(timeSec) || timeSec < 0) {
        throw createToolError('INVALID_PARAMS', 'timeSec 必须是 >= 0 的数字', 400);
      }
      if (!Number.isInteger(width) || width < 64 || width > 1920) {
        throw createToolError('INVALID_PARAMS', 'width 必须是 64~1920 的整数', 400);
      }
      const target = resolveOutputTarget(appId, params.outputName, 'jpg', outputScope);
      const args = [
        '-y',
        '-ss',
        String(timeSec),
        '-i',
        inputPath,
        '-frames:v',
        '1',
        '-vf',
        `scale=${width}:-1`,
        target.fullPath,
      ];
      await execBinary(resolvedPaths.ffmpeg, args, { timeoutMs });
      enforceToolCacheQuota(appId, target);
      const bytes = fs.existsSync(target.fullPath) ? fs.statSync(target.fullPath).size : 0;
      return { action, outputScope: target.scope, outputPath: target.relPath, bytes };
    }

    if (action === 'media.extractAudio') {
      const format = String(options.format || 'mp3').toLowerCase();
      const codec = AUDIO_CODEC_MAP[format];
      if (!codec) {
        throw createToolError('INVALID_PARAMS', `不支持的音频提取格式: ${format}`, 400);
      }
      const target = resolveOutputTarget(appId, params.outputName, format, outputScope);
      const args = ['-y', '-i', inputPath, '-vn', '-c:a', codec, target.fullPath];
      await execBinary(resolvedPaths.ffmpeg, args, { timeoutMs });
      enforceToolCacheQuota(appId, target);
      const bytes = fs.existsSync(target.fullPath) ? fs.statSync(target.fullPath).size : 0;
      return { action, format, outputScope: target.scope, outputPath: target.relPath, bytes };
    }

    if (action === 'media.transcode') {
      const format = String(options.format || 'mp4').toLowerCase();
      if (!TRANSCODE_FORMATS.has(format)) {
        throw createToolError('INVALID_PARAMS', `不支持的转码格式: ${format}`, 400);
      }
      const preset = String(options.preset || 'fast').toLowerCase();
      if (!TRANSCODE_PRESETS.has(preset)) {
        throw createToolError('INVALID_PARAMS', `不支持的转码预设: ${preset}`, 400);
      }
      const target = resolveOutputTarget(appId, params.outputName, format, outputScope);
      const args = ['-y', '-i', inputPath];
      if (format === 'mp4') {
        args.push('-c:v', 'libx264', '-preset', preset === 'fast' ? 'ultrafast' : 'medium', '-c:a', 'aac');
      } else if (format === 'webm') {
        args.push('-c:v', 'libvpx-vp9', '-c:a', 'libopus');
      } else if (format === 'mp3') {
        args.push('-vn', '-c:a', 'libmp3lame');
      } else if (format === 'm4a') {
        args.push('-vn', '-c:a', 'aac');
      }
      args.push(target.fullPath);
      await execBinary(resolvedPaths.ffmpeg, args, { timeoutMs });
      enforceToolCacheQuota(appId, target);
      const bytes = fs.existsSync(target.fullPath) ? fs.statSync(target.fullPath).size : 0;
      return { action, format, preset, outputScope: target.scope, outputPath: target.relPath, bytes };
    }

    if (action === 'media.clip') {
      const startSec = options.startSec !== undefined ? Number(options.startSec) : 0;
      const durationSec = Number(options.durationSec);
      if (!Number.isFinite(startSec) || startSec < 0) {
        throw createToolError('INVALID_PARAMS', 'startSec 必须是 >= 0 的数字', 400);
      }
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        throw createToolError('INVALID_PARAMS', 'durationSec 必须是 > 0 的数字', 400);
      }
      const ext = path.extname(inputPath).replace('.', '') || 'mp4';
      const target = resolveOutputTarget(appId, params.outputName, ext, outputScope);
      const args = [
        '-y',
        '-ss',
        String(startSec),
        '-t',
        String(durationSec),
        '-i',
        inputPath,
        '-c',
        'copy',
        target.fullPath,
      ];
      await execBinary(resolvedPaths.ffmpeg, args, { timeoutMs });
      enforceToolCacheQuota(appId, target);
      const bytes = fs.existsSync(target.fullPath) ? fs.statSync(target.fullPath).size : 0;
      return { action, outputScope: target.scope, outputPath: target.relPath, bytes };
    }

    throw createToolError('INVALID_PARAMS', `不支持的受控工具动作: ${action}`, 400);
  }

  return {
    run,
    probeTools,
  };
}
