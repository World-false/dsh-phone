import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createTempEnv, writeTempAppDir } from '../helpers/test-env.js';
import { createRpcHost } from '../../web/js/rpc-host.js';

function createRpcHarness(env, appId, decisionQueue) {
  const responses = [];
  const events = [];
  const fakeWin = {
    postMessage(msg) {
      if (msg?.type === 'response') responses.push(msg);
      if (msg?.type === 'event') events.push(msg);
    },
  };
  const fakeIframe = { contentWindow: fakeWin };
  let appRecord = null;
  let promptCalls = 0;
  let promptOpenedWaiters = [];

  const rpcHost = createRpcHost({
    api: { baseUrl: env.url },
    getAppById: (id) => (id === appId ? appRecord : null),
    async promptRuntimePermission() {
      promptCalls += 1;
      for (const resolve of promptOpenedWaiters.splice(0)) resolve();
      const next = decisionQueue.shift();
      return typeof next === 'function' ? next() : (next || 'deny');
    },
    handlers: {
      setBackgroundKeepAlive(_id, { enabled }) {
        return { enabled: Boolean(enabled) };
      },
      notify() {
        return { notified: true };
      },
    },
  });

  const instanceToken = `tok_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  rpcHost.attachApp(appId, fakeIframe, instanceToken);

  async function refreshApp() {
    const res = await fetch(`${env.url}/api/apps/${encodeURIComponent(appId)}`);
    const json = await res.json();
    appRecord = json.app;
    return appRecord;
  }

  let reqSeq = 0;
  async function invoke(method, params = {}) {
    const id = `req_${++reqSeq}`;
    await rpcHost.handleWindowMessage({
      source: fakeWin,
      data: {
        channel: 'dsh-phone-rpc',
        type: 'request',
        id,
        appId,
        instanceToken,
        method,
        params,
      },
    });
    const resp = responses.find((r) => r.id === id);
    assert.ok(resp, `missing response for ${method}`);
    return resp;
  }

  return {
    rpcHost,
    responses,
    events,
    instanceToken,
    refreshApp,
    invoke,
    getPromptCalls: () => promptCalls,
    waitForPromptOpened() {
      if (promptCalls > 0) return Promise.resolve();
      return new Promise((resolve) => promptOpenedWaiters.push(resolve));
    },
    resetPromptCalls: () => {
      promptCalls = 0;
      promptOpenedWaiters = [];
    },
  };
}

test('rpc-host 并发一次性授权隔离：单次允许只放行一条、永久放行全部、拒绝全拒、撤权取消，且不破坏后台保活', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const appId = 'rpc-conc-demo';
  const appSource = writeTempAppDir(path.join(env.tempDir, appId), {
    'manifest.json': JSON.stringify({
      id: appId,
      name: '并发测试应用',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'ui.window', reason: '展示测试界面' }],
        optional: [
          { id: 'lifecycle.alarm', reason: '测试并发定时授权' },
          { id: 'lifecycle.background', reason: '测试持续保活并发' },
          { id: 'lifecycle.notify', reason: '测试通知一次性授权' },
          { id: 'clipboard.write', reason: '测试剪贴板一次性授权' },
        ],
      },
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>',
  });

  const instRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath: appSource }),
  });
  assert.equal(instRes.status, 200);

  const decisionQueue = [];
  const harness = createRpcHarness(env, appId, decisionQueue);
  await harness.refreshApp();

  // 1. 并发两条不同 ID/延迟的定时提醒 + 选 allow_once：只弹 1 次窗，仅第 1 条成功并触发，第 2 条被拒绝
  let releaseOncePrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseOncePrompt = () => resolve('allow_once');
  }));

  const p1 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_a', delayMs: 80, payload: { seq: 1 } });
  const p2 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_b', delayMs: 120, payload: { seq: 2 } });

  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseOncePrompt();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.error?.code, 'PERMISSION_DENIED');

  await new Promise((r) => setTimeout(r, 220));
  const firedAfterOnce = harness.events.filter((e) => e.event === 'alarmFired');
  assert.equal(firedAfterOnce.length, 1);
  assert.equal(firedAfterOnce[0].payload.id, 'alarm_a');

  // 2. 其他一次性权限（clipboard.writeText 与 lifecycle.notify）并发调用：allow_once 同样只放行 1 次
  harness.events.length = 0;
  harness.resetPromptCalls();
  let releaseClipPrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseClipPrompt = () => resolve('allow_once');
  }));
  const cp1 = harness.invoke('clipboard.writeText', { text: 'first' });
  const cp2 = harness.invoke('clipboard.writeText', { text: 'second' });
  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseClipPrompt();
  const [cr1, cr2] = await Promise.all([cp1, cp2]);
  assert.equal(cr1.ok, true);
  assert.equal(cr2.ok, false);
  assert.equal(cr2.error?.code, 'PERMISSION_DENIED');

  harness.resetPromptCalls();
  let releaseNotifyPrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseNotifyPrompt = () => resolve('allow_once');
  }));
  const np1 = harness.invoke('lifecycle.notify', { title: 'n1', body: 'one' });
  const np2 = harness.invoke('lifecycle.notify', { title: 'n2', body: 'two' });
  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseNotifyPrompt();
  const [nr1, nr2] = await Promise.all([np1, np2]);
  assert.equal(nr1.ok, true);
  assert.equal(nr2.ok, false);
  assert.equal(nr2.error?.code, 'PERMISSION_DENIED');

  // 3. 并发两条定时提醒 + 选 deny：只弹 1 次窗，两条均拒绝
  harness.resetPromptCalls();
  let releaseDenyPrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseDenyPrompt = () => resolve('deny');
  }));
  const dp1 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_d1', delayMs: 60 });
  const dp2 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_d2', delayMs: 60 });
  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseDenyPrompt();
  const [dr1, dr2] = await Promise.all([dp1, dp2]);
  assert.equal(dr1.ok, false);
  assert.equal(dr2.ok, false);

  // 4. allow_once 定时排期后，触发前主动撤权 clearAppAlarms -> 已放行的那一条也被取消
  harness.events.length = 0;
  decisionQueue.push('allow_once');
  const revRes = await harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_revoked', delayMs: 120 });
  assert.equal(revRes.ok, true);
  harness.rpcHost.clearAppAlarms(appId);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(harness.events.filter((e) => e.event === 'alarmFired').length, 0);

  // 5. 并发两条定时提醒 + 选 allow_always：只弹 1 次窗，两条均成功并均触发 alarmFired
  harness.events.length = 0;
  harness.resetPromptCalls();
  let releaseAlwaysPrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseAlwaysPrompt = () => resolve('allow_always');
  }));
  const ap1 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_always_1', delayMs: 60 });
  const ap2 = harness.invoke('lifecycle.scheduleAlarm', { id: 'alarm_always_2', delayMs: 90 });
  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseAlwaysPrompt();
  const [ar1, ar2] = await Promise.all([ap1, ap2]);
  assert.equal(ar1.ok, true);
  assert.equal(ar2.ok, true);
  await harness.refreshApp();
  await new Promise((r) => setTimeout(r, 200));
  const firedAlways = harness.events.filter((e) => e.event === 'alarmFired').map((e) => e.payload.id);
  assert.deepEqual(firedAlways.sort(), ['alarm_always_1', 'alarm_always_2']);

  // 6. 持续授权（lifecycle.background）并发调用 + allow_once：保留“本次运行期间允许”体验，两次均生效
  harness.resetPromptCalls();
  let releaseBgPrompt;
  decisionQueue.push(() => new Promise((resolve) => {
    releaseBgPrompt = () => resolve('allow_once');
  }));
  const bg1 = harness.invoke('lifecycle.setBackgroundKeepAlive', { enabled: true });
  const bg2 = harness.invoke('lifecycle.setBackgroundKeepAlive', { enabled: true });
  await harness.waitForPromptOpened();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.getPromptCalls(), 1);
  releaseBgPrompt();
  const [bgr1, bgr2] = await Promise.all([bg1, bg2]);
  assert.equal(bgr1.ok, true);
  assert.equal(bgr1.result.enabled, true);
  assert.equal(bgr1.result.temporary, true);
  assert.equal(bgr2.ok, true);
  assert.equal(bgr2.result.enabled, true);
  assert.equal(bgr2.result.temporary, true);

  harness.rpcHost.detachApp(appId, harness.instanceToken);
});
