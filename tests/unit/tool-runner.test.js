import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConfigStore } from '../../server/config-store.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createPermissionEngine } from '../../server/permission-engine.js';
import { createAppManager } from '../../server/app-manager.js';
import { createToolRunner } from '../../server/tool-runner.js';
import { createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

function createFakeBinaries(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'invocations.jsonl');
  const scriptFile = path.join(dir, 'fake-tool.mjs');

  fs.writeFileSync(
    scriptFile,
    `import fs from 'node:fs';
import path from 'node:path';
const mode = process.argv[2];
const args = process.argv.slice(3);
const logFile = ${JSON.stringify(logFile)};
fs.appendFileSync(logFile, JSON.stringify({ mode, args }) + '\\n', 'utf8');
if (args[0] === '-version') {
  console.log(mode + ' fake-version 1.0.0');
  process.exit(0);
}
if (mode === 'ffprobe') {
  console.log(JSON.stringify({ format: { duration: '1.25', format_name: 'mp4' }, streams: [{ codec_type: 'video' }] }));
  process.exit(0);
}
const outArg = args[args.length - 1];
if (outArg) {
  fs.mkdirSync(path.dirname(outArg), { recursive: true });
  fs.writeFileSync(outArg, Buffer.from('FAKE_' + path.extname(outArg)));
}
process.exit(0);
`,
    'utf8'
  );

  return {
    ffmpegBin: [process.execPath, scriptFile, 'ffmpeg'],
    ffprobeBin: [process.execPath, scriptFile, 'ffprobe'],
    logFile
  };
}

function setupToolKernel(t, toolPaths = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const configStore = createConfigStore({ dataDir });
  configStore.load();
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore });
  const appManager = createAppManager({ dataDir, permissionEngine, storageManager, configStore });
  const toolRunner = createToolRunner({ dataDir, appManager, permissionEngine, toolPaths });
  return { root, dataDir, storageManager, permissionEngine, appManager, toolRunner };
}

async function installMediaApp(root, appManager, permissionEngine, grantTool = true) {
  const pkgDir = writeTempAppDir(path.join(root, 'media-app-src'), {
    'manifest.json': JSON.stringify({
      id: 'media-app',
      name: '媒体测试应用',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'storage.private', reason: '保存文件' }],
        optional: [{ id: 'tools.mediaRun', reason: '受控音视频处理' }]
      },
      externalTools: ['media.probe', 'media.thumbnail', 'media.extractAudio', 'media.clip']
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>'
  });

  const installed = await appManager.installApp({
    sourcePath: pkgDir,
    decisions: grantTool ? { 'tools.mediaRun': 'allow' } : undefined
  });
  return installed;
}

test('tool-runner 假二进制替身：白名单动作参数组装、手选句柄复用与权限校验', async (t) => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fake-bins-'));
  t.after(() => fs.rmSync(fakeDir, { recursive: true, force: true }));
  const { ffmpegBin, ffprobeBin, logFile } = createFakeBinaries(fakeDir);

  const { root, storageManager, permissionEngine, appManager, toolRunner } = setupToolKernel(t, {
    ffmpeg: ffmpegBin,
    ffprobe: ffprobeBin
  });

  const probed = toolRunner.probeTools();
  assert.equal(probed.ffmpeg.available, true);
  assert.equal(probed.ffprobe.available, true);

  // Install with tools.mediaRun denied/ask first -> blocked
  await installMediaApp(root, appManager, permissionEngine, false);
  storageManager.writeFile('media-app', 'demo.mp4', Buffer.from('video-bytes'));

  await assert.rejects(
    () => toolRunner.run('media-app', { action: 'media.probe', input: 'demo.mp4' }),
    (err) => err && (err.code === 'PERMISSION_REQUIRED' || err.code === 'PERMISSION_DENIED')
  );

  // Grant tools.mediaRun
  const app = appManager.getApp('media-app');
  permissionEngine.updateAppPermissions('media-app', app.manifest, {
    permissions: { 'tools.mediaRun': 'allow' }
  });

  // 1. media.probe via private file
  const probeRes = await toolRunner.run('media-app', {
    action: 'media.probe',
    input: 'demo.mp4'
  });
  assert.equal(probeRes.action, 'media.probe');
  assert.equal(probeRes.probe.format.duration, '1.25');

  // 2. media.thumbnail via pickedHandle
  storageManager.writeCacheFile('media-app', 'picked/pick_1_clip.mp4', Buffer.from('picked-video'));
  const pickedHandles = new Map([
    ['pick_1', { appId: 'media-app', relCachePath: 'picked/pick_1_clip.mp4', name: 'clip.mp4' }]
  ]);
  const thumbRes = await toolRunner.run(
    'media-app',
    {
      action: 'media.thumbnail',
      input: 'pick_1',
      options: { timeSec: 1.5, width: 320 },
      outputName: 'cover.jpg'
    },
    { pickedHandles }
  );
  assert.equal(thumbRes.outputScope, 'cache');
  assert.equal(thumbRes.outputPath, 'tools/cover.jpg');
  assert.ok(thumbRes.bytes > 0);

  // 3. media.extractAudio into private files scope
  const audioRes = await toolRunner.run('media-app', {
    action: 'media.extractAudio',
    input: 'demo.mp4',
    options: { format: 'mp3', outputScope: 'files' },
    outputName: 'track.mp3'
  });
  assert.equal(audioRes.outputScope, 'files');
  assert.equal(audioRes.outputPath, 'track.mp3');

  // 4. media.clip
  const clipRes = await toolRunner.run('media-app', {
    action: 'media.clip',
    input: 'demo.mp4',
    options: { startSec: 0, durationSec: 1 },
    outputName: 'short.mp4'
  });
  assert.equal(clipRes.outputPath, 'tools/short.mp4');

  // Verify exact command args logged without shell interpolation
  const logs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const thumbCall = logs.find((l) => l.mode === 'ffmpeg' && l.args.includes('-frames:v'));
  assert.ok(thumbCall);
  assert.ok(thumbCall.args.includes('scale=320:-1'));
});

test('tool-runner 严格拦截命令注入、未声明动作、越界路径与非法参数', async (t) => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fake-sec-'));
  t.after(() => fs.rmSync(fakeDir, { recursive: true, force: true }));
  const { ffmpegBin, ffprobeBin } = createFakeBinaries(fakeDir);

  const { root, storageManager, permissionEngine, appManager, toolRunner } = setupToolKernel(t, {
    ffmpeg: ffmpegBin,
    ffprobe: ffprobeBin
  });
  await installMediaApp(root, appManager, permissionEngine, true);
  storageManager.writeFile('media-app', 'demo.mp4', Buffer.from('video'));

  // Command injection characters rejected
  for (const maliciousInput of ['demo.mp4; rm -rf /', 'demo.mp4 && calc', 'demo.mp4 | cat', 'demo.mp4`id`']) {
    await assert.rejects(
      () => toolRunner.run('media-app', { action: 'media.probe', input: maliciousInput }),
      (err) => err && err.code === 'INVALID_PARAMS'
    );
  }

  // Path escape & absolute path rejected
  for (const badPath of ['../../etc/passwd', '../other/file.mp4', 'C:\\Windows\\System32\\a.mp4', '/tmp/a.mp4']) {
    await assert.rejects(
      () => toolRunner.run('media-app', { action: 'media.probe', input: badPath }),
      (err) => err && (err.code === 'PATH_TRAVERSAL' || err.code === 'PATH_ESCAPE')
    );
  }

  await assert.rejects(
    () =>
      toolRunner.run('media-app', {
        action: 'media.thumbnail',
        input: 'demo.mp4',
        outputName: '../../evil.jpg'
      }),
    (err) => err && err.code === 'INVALID_PARAMS'
  );

  // Cross-app pickedHandle rejected
  const foreignHandles = new Map([
    ['pick_other', { appId: 'other-app', relCachePath: 'picked/x.mp4' }]
  ]);
  await assert.rejects(
    () =>
      toolRunner.run(
        'media-app',
        { action: 'media.probe', input: 'pick_other' },
        { pickedHandles: foreignHandles }
      ),
    (err) => err && err.code === 'PATH_ESCAPE'
  );

  // Undeclared external tool action rejected
  await assert.rejects(
    () =>
      toolRunner.run('media-app', {
        action: 'media.transcode',
        input: 'demo.mp4',
        options: { format: 'mp4' }
      }),
    (err) => err && err.code === 'NOT_DECLARED'
  );

  // Parameter bounds rejected
  await assert.rejects(
    () =>
      toolRunner.run('media-app', {
        action: 'media.thumbnail',
        input: 'demo.mp4',
        options: { width: 99999 }
      }),
    (err) => err && err.code === 'INVALID_PARAMS'
  );
  await assert.rejects(
    () =>
      toolRunner.run('media-app', {
        action: 'media.extractAudio',
        input: 'demo.mp4',
        options: { format: 'exe' }
      }),
    (err) => err && err.code === 'INVALID_PARAMS'
  );
  await assert.rejects(
    () =>
      toolRunner.run('media-app', {
        action: 'media.clip',
        input: 'demo.mp4',
        options: { startSec: 0, durationSec: -2 }
      }),
    (err) => err && err.code === 'INVALID_PARAMS'
  );
});

test('本机真实 ffmpeg / ffprobe 生成极短音视频并经 HTTP 网关跑通 probe / thumbnail / extractAudio', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const statusRes = await fetch(`${env.url}/api/tools/status`);
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  if (!statusJson.tools?.ffmpeg?.available || !statusJson.tools?.ffprobe?.available) {
    t.skip('当前环境未安装 ffmpeg/ffprobe，跳过真实媒体处理用例');
    return;
  }

  // Generate a tiny 1-second mp4 with video + sine audio into a temp file
  const mediaFile = path.join(env.tempDir, 'sample.mp4');
  const gen = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x120:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      mediaFile
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(gen.status, 0, `生成测试视频失败: ${gen.stderr}`);

  const appSrc = writeTempAppDir(path.join(env.tempDir, 'real-ffmpeg-app'), {
    'manifest.json': JSON.stringify({
      id: 'real-ffmpeg-app',
      name: '真机 FFmpeg 验证',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'storage.private', reason: '读写测试媒体' }],
        optional: [{ id: 'tools.mediaRun', reason: '调用 ffmpeg' }]
      },
      externalTools: ['media.probe', 'media.thumbnail', 'media.extractAudio']
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>'
  });

  const installRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourcePath: appSrc,
      decisions: { 'tools.mediaRun': 'allow' }
    })
  });
  assert.equal(installRes.status, 200);

  // Upload sample.mp4 into app private files
  const mp4Bytes = fs.readFileSync(mediaFile);
  const uploadRes = await fetch(`${env.url}/api/apps/real-ffmpeg-app/files/sample.mp4`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: mp4Bytes
  });
  assert.equal(uploadRes.status, 200);

  // 1. media.probe
  const probeRes = await fetch(`${env.url}/api/apps/real-ffmpeg-app/tools/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'media.probe', input: 'sample.mp4' })
  });
  assert.equal(probeRes.status, 200);
  const probeJson = await probeRes.json();
  assert.ok(Array.isArray(probeJson.probe?.streams));
  assert.ok(probeJson.probe.streams.length >= 2);

  // 2. media.thumbnail -> output to cache
  const thumbRes = await fetch(`${env.url}/api/apps/real-ffmpeg-app/tools/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'media.thumbnail',
      input: 'sample.mp4',
      options: { timeSec: 0, width: 120 },
      outputName: 'thumb.jpg'
    })
  });
  assert.equal(thumbRes.status, 200);
  const thumbJson = await thumbRes.json();
  assert.ok(thumbJson.bytes > 100);
  const cachedThumb = await fetch(`${env.url}/api/apps/real-ffmpeg-app/cache/files/${thumbJson.outputPath}`);
  assert.equal(cachedThumb.status, 200);

  // 3. media.extractAudio -> output to private files
  const audioRes = await fetch(`${env.url}/api/apps/real-ffmpeg-app/tools/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'media.extractAudio',
      input: 'sample.mp4',
      options: { format: 'mp3', outputScope: 'files' },
      outputName: 'audio.mp3'
    })
  });
  assert.equal(audioRes.status, 200);
  const audioJson = await audioRes.json();
  assert.ok(audioJson.bytes > 100);
  const savedAudio = await fetch(`${env.url}/api/apps/real-ffmpeg-app/files/audio.mp3`);
  assert.equal(savedAudio.status, 200);
});
