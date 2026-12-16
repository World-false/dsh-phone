import fs from 'node:fs';
import { execFile } from 'node:child_process';

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 4000, ...options }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function defaultSampleProcess(pid, prevCpuSample) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }

  if (process.platform === 'linux') {
    try {
      const statm = await fs.promises.readFile(`/proc/${pid}/statm`, 'utf8');
      const pages = Number(statm.trim().split(/\s+/)[1] || 0);
      const rssBytes = pages * 4096;
      const statRaw = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
      const rparen = statRaw.lastIndexOf(')');
      const fields = statRaw.slice(rparen + 2).trim().split(/\s+/);
      const utime = Number(fields[11] || 0);
      const stime = Number(fields[12] || 0);
      const totalTicks = utime + stime;
      const now = Date.now();
      let cpuPercent = 0;
      if (prevCpuSample && now > prevCpuSample.ts) {
        const dtSec = (now - prevCpuSample.ts) / 1000;
        const dTicks = Math.max(0, totalTicks - prevCpuSample.rawCpu);
        cpuPercent = Number((((dTicks / 100) / dtSec) * 100).toFixed(2));
      }
      return {
        pid,
        rssBytes,
        rssMb: Number((rssBytes / (1024 * 1024)).toFixed(2)),
        cpuPercent,
        rawCpu: totalTicks,
        ts: now,
      };
    } catch {
      return null;
    }
  }

  if (process.platform === 'win32') {
    try {
      const cmd = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.WorkingSet64)|$($p.CPU)" }`;
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', cmd]);
      const line = stdout.trim();
      if (!line) return null;
      const [rssStr, cpuStr] = line.split('|');
      const rssBytes = Number(rssStr || 0);
      const cpuSec = Number(cpuStr || 0);
      const now = Date.now();
      let cpuPercent = 0;
      if (prevCpuSample && Number.isFinite(cpuSec) && now > prevCpuSample.ts) {
        const dtSec = (now - prevCpuSample.ts) / 1000;
        const dCpu = Math.max(0, cpuSec - prevCpuSample.rawCpu);
        cpuPercent = Number(((dCpu / dtSec) * 100).toFixed(2));
      }
      return {
        pid,
        rssBytes,
        rssMb: Number((rssBytes / (1024 * 1024)).toFixed(2)),
        cpuPercent,
        rawCpu: Number.isFinite(cpuSec) ? cpuSec : 0,
        ts: now,
      };
    } catch {
      return null;
    }
  }

  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'rss=,%cpu=']);
    const parts = stdout.trim().split(/\s+/);
    if (!parts[0]) return null;
    const rssBytes = Number(parts[0]) * 1024;
    const cpuPercent = Number(parts[1] || 0);
    return {
      pid,
      rssBytes,
      rssMb: Number((rssBytes / (1024 * 1024)).toFixed(2)),
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
      rawCpu: 0,
      ts: Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * 资源监控与卡死强杀模块：
 * - 跟踪应用前端心跳（超过阈值标记无响应并告警）
 * - 定时采样托管本地后端进程 RSS 内存与 CPU 占用
 * - 超阈值通过 SSE 推送 `resource.alert` 并提供强杀接口
 */
export function createResourceMonitor({
  backendHost,
  sseBus,
  configStore,
  limits = {},
  sampleProcess = defaultSampleProcess,
} = {}) {
  const heartbeatTimeoutMs =
    typeof limits.heartbeatTimeoutMs === 'number' && limits.heartbeatTimeoutMs > 0
      ? limits.heartbeatTimeoutMs
      : 15000;
  const maxRssMb =
    typeof limits.maxRssMb === 'number' && limits.maxRssMb > 0 ? limits.maxRssMb : 512;
  const maxCpuPercent =
    typeof limits.maxCpuPercent === 'number' && limits.maxCpuPercent > 0
      ? limits.maxCpuPercent
      : 90;
  const sampleIntervalMs =
    typeof limits.sampleIntervalMs === 'number' && limits.sampleIntervalMs > 0
      ? limits.sampleIntervalMs
      : 5000;

  const heartbeats = new Map();
  const backendMetrics = new Map();
  let timer = null;
  let sampling = false;
  let currentIntervalMs = sampleIntervalMs;

  function resolveCurrentLimits(cfg = null) {
    const cfgLimits = cfg?.resourceLimits && typeof cfg.resourceLimits === 'object' ? cfg.resourceLimits : {};
    return {
      heartbeatTimeoutMs:
        typeof cfgLimits.heartbeatTimeoutMs === 'number' && cfgLimits.heartbeatTimeoutMs > 0
          ? cfgLimits.heartbeatTimeoutMs
          : heartbeatTimeoutMs,
      maxRssMb:
        typeof cfgLimits.maxRssMb === 'number' && cfgLimits.maxRssMb > 0
          ? cfgLimits.maxRssMb
          : (typeof cfg?.maxBackendRssMb === 'number' && cfg.maxBackendRssMb > 0 ? cfg.maxBackendRssMb : maxRssMb),
      maxCpuPercent:
        typeof cfgLimits.maxCpuPercent === 'number' && cfgLimits.maxCpuPercent > 0
          ? cfgLimits.maxCpuPercent
          : (typeof cfg?.maxBackendCpuPercent === 'number' && cfg.maxBackendCpuPercent > 0 ? cfg.maxBackendCpuPercent : maxCpuPercent),
      sampleIntervalMs:
        typeof cfgLimits.sampleIntervalMs === 'number' && cfgLimits.sampleIntervalMs >= 500
          ? cfgLimits.sampleIntervalMs
          : sampleIntervalMs,
    };
  }

  async function sampleWinBatch(runningBackends, prevMap) {
    const pids = runningBackends.map((b) => b.pid).filter((pid) => Number.isInteger(pid) && pid > 0);
    if (pids.length === 0) return new Map();
    const out = new Map();
    try {
      const cmd = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)|$($_.WorkingSet64)|$($_.CPU)" }`;
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', cmd]);
      const now = Date.now();
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const [pidStr, rssStr, cpuStr] = line.split('|');
        const pid = Number(pidStr);
        if (!Number.isInteger(pid)) continue;
        const rssBytes = Number(rssStr || 0);
        const cpuSec = Number(cpuStr || 0);
        const item = runningBackends.find((b) => b.pid === pid);
        const prev = item ? prevMap.get(item.appId) : null;
        let cpuPercent = 0;
        if (prev && Number.isFinite(cpuSec) && now > prev.ts) {
          const dtSec = (now - prev.ts) / 1000;
          const dCpu = Math.max(0, cpuSec - prev.rawCpu);
          cpuPercent = Number(((dCpu / dtSec) * 100).toFixed(2));
        }
        out.set(pid, {
          pid,
          rssBytes,
          rssMb: Number((rssBytes / (1024 * 1024)).toFixed(2)),
          cpuPercent,
          rawCpu: Number.isFinite(cpuSec) ? cpuSec : 0,
          ts: now,
        });
      }
    } catch {
      // ignore batch error
    }
    return out;
  }

  function recordHeartbeat(appId, ts = Date.now()) {
    if (!appId || typeof appId !== 'string') {
      const err = new Error('缺少有效的 appId');
      err.code = 'INVALID_PARAMS';
      err.statusCode = 400;
      throw err;
    }
    const stamp = Number.isFinite(Number(ts)) ? Number(ts) : Date.now();
    const record = {
      appId,
      lastHeartbeatAt: stamp,
      unresponsive: false,
      notifiedUnresponsive: false,
    };
    heartbeats.set(appId, record);
    return {
      appId,
      lastHeartbeatAt: record.lastHeartbeatAt,
      unresponsive: false,
    };
  }

  function untrack(appId) {
    heartbeats.delete(appId);
    backendMetrics.delete(appId);
  }

  async function sampleOnce() {
    if (sampling) return getStatuses();
    sampling = true;
    try {
      const now = Date.now();
      const cfg = typeof configStore?.get === 'function' ? await configStore.get() : {};
      const resolved = resolveCurrentLimits(cfg);
      const effectiveHeartbeatTimeoutMs = resolved.heartbeatTimeoutMs;
      const effectiveRssLimitMb = resolved.maxRssMb;
      const effectiveCpuLimit = resolved.maxCpuPercent;
      if (timer && resolved.sampleIntervalMs !== currentIntervalMs) {
        currentIntervalMs = resolved.sampleIntervalMs;
        clearInterval(timer);
        timer = setInterval(() => {
          sampleOnce().catch(() => {});
        }, currentIntervalMs);
        if (typeof timer.unref === 'function') timer.unref();
      }

      // 1. 检查前端心跳超时
      for (const [appId, hb] of heartbeats.entries()) {
        if (now - hb.lastHeartbeatAt > effectiveHeartbeatTimeoutMs) {
          hb.unresponsive = true;
          if (!hb.notifiedUnresponsive) {
            hb.notifiedUnresponsive = true;
            sseBus?.emit('resource.alert', {
              type: 'heartbeat_timeout',
              appId,
              message: `应用 ${appId} 页面长时间无响应`,
              lastHeartbeatAt: hb.lastHeartbeatAt,
              timeoutMs: effectiveHeartbeatTimeoutMs,
              ts: now,
            });
          }
        }
      }

      // 2. 采样托管本地后端进程资源占用
      const runningBackends = backendHost?.listStatuses ? backendHost.listStatuses() : [];
      const activeIds = new Set(runningBackends.map((b) => b.appId));
      for (const trackedId of Array.from(backendMetrics.keys())) {
        if (!activeIds.has(trackedId)) {
          backendMetrics.delete(trackedId);
        }
      }

      let winBatchMap = null;
      if (process.platform === 'win32' && sampleProcess === defaultSampleProcess && runningBackends.length > 0) {
        winBatchMap = await sampleWinBatch(runningBackends, backendMetrics);
      }

      for (const item of runningBackends) {
        const prev = backendMetrics.get(item.appId);
        const stats = winBatchMap ? winBatchMap.get(item.pid) || null : await sampleProcess(item.pid, prev);
        if (!stats) continue;

        const overRss = stats.rssMb > effectiveRssLimitMb;
        const overCpu = stats.cpuPercent > effectiveCpuLimit;
        const metric = {
          appId: item.appId,
          pid: item.pid,
          port: item.port,
          rssBytes: stats.rssBytes,
          rssMb: stats.rssMb,
          cpuPercent: stats.cpuPercent,
          rawCpu: stats.rawCpu,
          ts: stats.ts || now,
          overLimit: overRss || overCpu,
          alertSent: Boolean(prev?.alertSent),
        };

        if (metric.overLimit && !metric.alertSent) {
          metric.alertSent = true;
          sseBus?.emit('resource.alert', {
            type: 'resource_limit',
            appId: item.appId,
            pid: item.pid,
            rssMb: metric.rssMb,
            cpuPercent: metric.cpuPercent,
            limits: { maxRssMb: effectiveRssLimitMb, maxCpuPercent: effectiveCpuLimit },
            message: `应用 ${item.appId} 本地后台资源占用过高 (内存 ${metric.rssMb}MB, CPU ${metric.cpuPercent}%)`,
            ts: now,
          });
        } else if (!metric.overLimit) {
          metric.alertSent = false;
        }

        backendMetrics.set(item.appId, metric);
      }

      return getStatuses();
    } finally {
      sampling = false;
    }
  }

  function getStatuses() {
    const appIds = new Set([...heartbeats.keys(), ...backendMetrics.keys()]);
    const apps = [];
    for (const appId of appIds) {
      const hb = heartbeats.get(appId) || null;
      const bm = backendMetrics.get(appId) || null;
      apps.push({
        appId,
        heartbeat: hb
          ? {
              lastHeartbeatAt: hb.lastHeartbeatAt,
              unresponsive: hb.unresponsive,
            }
          : null,
        backend: bm
          ? {
              pid: bm.pid,
              port: bm.port,
              rssBytes: bm.rssBytes,
              rssMb: bm.rssMb,
              cpuPercent: bm.cpuPercent,
              overLimit: bm.overLimit,
              sampledAt: bm.ts,
            }
          : null,
      });
    }

    const cfg = typeof configStore?.get === 'function' ? configStore.get() : null;
    const resolved = resolveCurrentLimits(cfg && typeof cfg.then !== 'function' ? cfg : null);
    return {
      apps,
      heartbeats: Array.from(heartbeats.values()).map((h) => ({
        appId: h.appId,
        lastHeartbeatAt: h.lastHeartbeatAt,
        unresponsive: h.unresponsive,
      })),
      backends: Array.from(backendMetrics.values()).map((m) => ({
        appId: m.appId,
        pid: m.pid,
        port: m.port,
        rssBytes: m.rssBytes,
        rssMb: m.rssMb,
        cpuPercent: m.cpuPercent,
        overLimit: m.overLimit,
        sampledAt: m.ts,
      })),
      limits: {
        heartbeatTimeoutMs: resolved.heartbeatTimeoutMs,
        maxRssMb: resolved.maxRssMb,
        maxCpuPercent: resolved.maxCpuPercent,
      },
    };
  }

  async function forceKillApp(appId) {
    if (!appId || typeof appId !== 'string') {
      const err = new Error('缺少有效的 appId');
      err.code = 'INVALID_PARAMS';
      err.statusCode = 400;
      throw err;
    }
    let backendResult = { stopped: true, wasRunning: false };
    if (backendHost?.kill) {
      backendResult = await backendHost.kill(appId);
    }
    untrack(appId);
    sseBus?.emit('app.killed', {
      appId,
      pid: backendResult?.pid ?? null,
      ts: Date.now(),
    });
    return {
      killed: true,
      appId,
      backend: backendResult,
    };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      sampleOnce().catch(() => {});
    }, sampleIntervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    recordHeartbeat,
    untrack,
    getStatuses,
    getSnapshot: getStatuses,
    sampleOnce,
    forceKillApp,
    start,
    stop,
  };
}
