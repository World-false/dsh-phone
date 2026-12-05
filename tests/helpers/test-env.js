import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhoneServer } from '../../server/index.js';

/**
 * Create an isolated temporary test environment with a real local PhoneServer
 * running on `127.0.0.1:0` in preview mode and a fresh `os.tmpdir()` data directory.
 */
export async function createTempEnv(options = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phone-test-'));
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const cleanables = new Set();
  const phoneServer = createPhoneServer({
    port: 0,
    host: '127.0.0.1',
    preview: true,
    dataDir,
    ...options
  });

  const started = await phoneServer.start();
  let cleaned = false;

  function trackCleanup(fn) {
    if (typeof fn === 'function') {
      cleanables.add(fn);
    }
    return fn;
  }

  async function cleanup() {
    if (cleaned) return;
    cleaned = true;

    for (const fn of Array.from(cleanables)) {
      try {
        await fn();
      } catch {
        // Best-effort teardown for test resources such as SSE streams.
      }
    }
    cleanables.clear();

    try {
      await started.close();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return {
    tempDir: tempRoot,
    dataDir: started.dataDir,
    url: started.url,
    port: started.port,
    server: started.server,
    trackCleanup,
    cleanup
  };
}

/**
 * Write a map of relative file paths into a temporary app directory under `baseDir`.
 */
export function writeTempAppDir(baseDir, files) {
  fs.mkdirSync(baseDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(baseDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, typeof content === 'string' ? 'utf8' : undefined);
  }
  return baseDir;
}

/**
 * Connect to `/api/events` SSE stream and collect parsed frames with helper `waitForEvent`.
 */
export async function connectSse(url, trackCleanup) {
  const abortController = new AbortController();
  trackCleanup?.(() => abortController.abort());

  const res = await fetch(`${url}/api/events`, {
    signal: abortController.signal,
    headers: { Accept: 'text/event-stream' }
  });
  if (res.status !== 200) {
    throw new Error(`SSE 连接失败，状态码: ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const waiters = [];

  function dispatchEvent(rawBlock) {
    if (!rawBlock.trim()) return;
    let eventName = 'message';
    let id = null;
    const dataLines = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let parsed = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    const evt = { id, event: eventName, data: parsed };
    events.push(evt);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(evt)) {
        const waiter = waiters.splice(i, 1)[0];
        waiter.resolve(evt);
      }
    }
  }

  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          dispatchEvent(block);
        }
      }
    } catch {
      // Expected on abort/close
    }
  })();

  function waitForEvent(eventName, predicate = () => true, timeoutMs = 3000) {
    const existing = events.find((e) => e.event === eventName && predicate(e));
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`等待 SSE 事件超时: ${eventName}`));
      }, timeoutMs);

      const wrappedResolve = (evt) => {
        clearTimeout(timer);
        resolve(evt);
      };

      waiters.push({
        predicate: (evt) => evt.event === eventName && predicate(evt),
        resolve: wrappedResolve
      });
    });
  }

  function close() {
    abortController.abort();
  }

  return { events, waitForEvent, close };
}

