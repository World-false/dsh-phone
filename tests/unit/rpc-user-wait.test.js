import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRpcHost } from '../../web/js/rpc-host.js';

const script = fs.readFileSync(new URL('../../sdk/phone-sdk.js', import.meta.url), 'utf8');

test('SDK：授权等待不消耗运行时预算，恢复执行后再计时', async () => {
  let time = 0;
  let nextId = 0;
  const jobs = new Map();
  const outbound = [];
  const parent = { postMessage: (msg) => outbound.push(msg) };
  let onMessage;
  const window = { parent, location: { search: '', pathname: '/' }, addEventListener(type, fn) {
    if (type === 'message') onMessage = fn;
  } };
  const advance = (ms) => {
    time += ms;
    const due = Array.from(jobs.entries()).filter(([, j]) => j.at <= time);
    for (const [id, job] of due) {
      jobs.delete(id);
      job.fn();
    }
  };
  vm.runInNewContext(script, {
    window, URLSearchParams,
    setTimeout: (fn, ms) => { const id = ++nextId; jobs.set(id, { fn, at: time + ms }); return id; },
    clearTimeout: (id) => jobs.delete(id),
  });

  const sdk = window.PhoneSDK;
  sdk._configure({ appId: 'probe', instanceToken: 'instance', timeoutMs: 10 });
  const promise = sdk.dsh.fillInput('只写草稿');
  let completed = false;
  promise.then(() => { completed = true; });
  const input = outbound.at(-1);
  const respond = (type, payload, source = parent) => onMessage({
    source, data: { channel: input.channel, type, id: input.id, ...payload },
  });

  advance(8);
  respond('progress', { phase: 'awaiting_permission' });
  advance(31000);
  assert.equal(completed, false);
  respond('progress', { phase: 'executing' });
  advance(5);
  respond('response', { ok: true, result: { filled: true } });
  assert.equal((await promise).filled, true);

  const normal = sdk.ui.setTitle('运行超时测试');
  const normalId = outbound.at(-1).id;
  const ordinaryTimeout = assert.rejects(normal, { code: 'TIMEOUT' });
  onMessage({
    source: {}, data: { channel: input.channel, type: 'progress', id: normalId, phase: 'awaiting_permission' },
  });
  advance(11);
  await ordinaryTimeout; // 非宿主来源的进度不会改变执行预算
});

test('RPC 授权层只在等待用户时暂停，超时没有执行持久决定或功能', async () => {
  const messages = [];
  let decide;
  const channel = 'dsh-phone-rpc';
  const window = { postMessage: (data) => messages.push(data) };
  let records = 0;
  let actions = 0;
  const host = createRpcHost({
    api: {
      async checkOrPromptPermission(_appId, options) {
        if (options.decision) records += 1;
        return { allowed: false, shouldPrompt: true, permission: { id: 'dsh.fillInput', name: '填入 DSH' } };
      },
      async getPermissionsCatalog() { return { categories: [] }; },
      async callDshAction() { actions += 1; return { result: { filled: true } }; },
    },
    getAppById: () => ({ id: 'probe', manifest: { permissions: { optional: [{ id: 'dsh.fillInput' }] } } }),
    promptRuntimePermission: () => new Promise((resolve) => { decide = resolve; }),
  });
  host.attachApp('probe', { contentWindow: window }, 'instance');
  const request = host.handleWindowMessage({
    source: window,
    data: { channel, appId: 'probe', instanceToken: 'instance', id: 'fill', type: 'request', method: 'dsh.fillInput', params: { text: '示例' } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages[0].phase, 'awaiting_permission');
  decide('prompt_timeout');
  await request;
  assert.equal(messages[1].phase, 'executing');
  assert.equal(messages[2].error.code, 'AUTHORIZATION_TIMEOUT');
  assert.equal(records, 0);
  assert.equal(actions, 0);
});
