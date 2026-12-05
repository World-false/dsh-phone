import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureDir } from '../server/utils/fs-safe.js';
import { createZipBuffer } from '../server/utils/zip.js';
import { checkApp } from './check-app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIST_DIR = path.join(PROJECT_ROOT, 'dist');

const IGNORED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db', '__MACOSX']);

function createPackError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function collectCleanEntries(sourceDir) {
  const root = path.resolve(sourceDir);
  const entries = [];

  function walk(currentDir) {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink() || IGNORED_NAMES.has(dirent.name) || dirent.name.endsWith('.tmp')) {
        continue;
      }
      const fullPath = path.join(currentDir, dirent.name);
      const relPosix = path.relative(root, fullPath).split(path.sep).join('/');

      if (dirent.isDirectory()) {
        walk(fullPath);
      } else if (dirent.isFile()) {
        entries.push({
          name: relPosix,
          data: fs.readFileSync(fullPath)
        });
      }
    }
  }

  walk(root);
  return entries;
}

/**
 * Run `checkApp` self-check first; if passed, pack the app directory into a `.dshphone` archive.
 */
export function packApp(appDir, { outPath } = {}) {
  if (typeof appDir !== 'string' || appDir.trim().length === 0) {
    throw createPackError('INVALID_PARAMS', '请提供要打包的应用目录路径');
  }

  const resolvedAppDir = path.resolve(appDir);
  const checkResult = checkApp(resolvedAppDir);
  if (!checkResult.ok) {
    throw createPackError(
      'CHECK_FAILED',
      `打包已拒绝：应用自检未通过（${checkResult.errors.join('；')}）`,
      { checkResult }
    );
  }

  const appId = checkResult.appId;
  const version = checkResult.version;
  const resolvedOut = outPath
    ? path.resolve(outPath)
    : path.join(DEFAULT_DIST_DIR, `${appId}.dshphone`);

  const entries = collectCleanEntries(resolvedAppDir);
  const zipBuffer = createZipBuffer(entries);

  ensureDir(path.dirname(resolvedOut));
  fs.writeFileSync(resolvedOut, zipBuffer);

  return {
    ok: true,
    appId,
    version,
    outPath: resolvedOut,
    entryCount: entries.length,
    sizeBytes: zipBuffer.length,
    checkResult
  };
}

function parseCliArgs(argv) {
  let appDir = null;
  let outPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--out' || arg === '-o') && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (!arg.startsWith('-')) {
      if (!appDir) appDir = arg;
      else if (!outPath) outPath = arg;
    }
  }

  return { appDir, outPath };
}

function runCli() {
  const { appDir, outPath } = parseCliArgs(process.argv.slice(2));
  if (!appDir) {
    console.error('用法：node tools/pack-app.js <应用目录> [--out <输出 .dshphone 路径>]');
    process.exit(1);
  }

  try {
    const result = packApp(appDir, { outPath });
    console.log(`✅ 打包成功：${result.appId} v${result.version}`);
    console.log(`   输出文件：${result.outPath} (${result.entryCount} 个文件, ${result.sizeBytes} 字节)`);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
