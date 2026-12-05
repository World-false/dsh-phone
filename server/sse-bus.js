/**
 * 基于 HTTP SSE 的服务端实时事件总线。
 * 零第三方依赖，支持连接跟踪、事件广播、自动心跳保活与优雅关闭。
 */
export function createSseBus({ heartbeatIntervalMs = 25000 } = {}) {
  const clients = new Set();
  let nextEventId = 1;
  let heartbeatTimer = null;

  function ensureHeartbeat() {
    if (heartbeatTimer || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const client of clients) {
        if (client.res.writableEnded || client.res.destroyed) {
          clients.delete(client);
          continue;
        }
        try {
          client.res.write(': keepalive\n\n');
        } catch {
          clients.delete(client);
        }
      }
      if (clients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  }

  function stopHeartbeatIfEmpty() {
    if (clients.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function attach(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const client = { req, res };
    clients.add(client);
    ensureHeartbeat();

    try {
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
    } catch {
      clients.delete(client);
      stopHeartbeatIfEmpty();
      return;
    }

    const cleanup = () => {
      clients.delete(client);
      stopHeartbeatIfEmpty();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function emit(event, payload = {}) {
    const id = nextEventId++;
    const frame = `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of Array.from(clients)) {
      if (client.res.writableEnded || client.res.destroyed) {
        clients.delete(client);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        clients.delete(client);
      }
    }
    stopHeartbeatIfEmpty();
    return id;
  }

  function closeAll() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const client of Array.from(clients)) {
      try {
        if (!client.res.writableEnded) {
          client.res.end();
        }
        client.res.destroy?.();
      } catch {
        // 忽略关闭过程中的连接错误
      }
    }
    clients.clear();
  }

  function clientCount() {
    return clients.size;
  }

  return {
    attach,
    emit,
    closeAll,
    clientCount,
  };
}
