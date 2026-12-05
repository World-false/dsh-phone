import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { connectSse, createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

test('集成：安装 -> 缺权限打开 -> 运行时弹窗/拒绝 -> 设置热开关 -> SSE 变更 -> DSH 模拟中转与额度计数', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  const appSource = writeTempAppDir(path.join(env.tempDir, 'lifecycle-sample'), {
    'manifest.json': JSON.stringify({
      id: 'lifecycle-demo',
      name: '生命周期演示',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [
          { id: 'ui.window', reason: '展示应用基础界面' },
          { id: 'storage.private', reason: '保存应用数据' }
        ],
        optional: [
          { id: 'dsh.fillInput', reason: '将草稿填入 DSH 输入框' },
          { id: 'dsh.quickButton', reason: '在 DSH 快捷栏挂按钮' },
          { id: 'dsh.sendMessage', reason: '直接代发消息给 DSH 助手' },
          { id: 'dsh.llmSilent', reason: '后台静默调用 DSH 大模型' }
        ]
      }
    }),
    'index.html': '<!doctype html><html><body><h1>基础功能正常打开</h1></body></html>',
    'app.js': 'console.log("ready");\n'
  });

  // 1. Install app with defaults (medium=ask, high=deny)
  const installRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath: appSource })
  });
  assert.equal(installRes.status, 200);
  const installJson = await installRes.json();
  assert.equal(installJson.permissions.permissions['ui.window'], 'allow');
  assert.equal(installJson.permissions.permissions['dsh.fillInput'], 'ask');
  assert.equal(installJson.permissions.permissions['dsh.sendMessage'], 'deny');
  assert.equal(installJson.permissions.permissions['dsh.llmSilent'], 'deny');

  // 2. Even when medium/high permissions are not granted, base app page opens normally
  const runtimePageRes = await fetch(`${env.url}/app-runtime/lifecycle-demo/index.html`);
  assert.equal(runtimePageRes.status, 200);
  assert.match(await runtimePageRes.text(), /基础功能正常打开/);

  // 3. Calling unapproved capabilities fails with 403
  const blockedFillRes = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/fillInput`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '未授权草稿' })
  });
  assert.equal(blockedFillRes.status, 403);
  const blockedFillJson = await blockedFillRes.json();
  assert.equal(blockedFillJson.ok, false);

  // 4. Runtime check-or-prompt: 'ask' prompts -> user denies -> promptAfterDeny=false suppresses further prompts
  const checkAskRes = await fetch(`${env.url}/api/apps/lifecycle-demo/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.fillInput' })
  });
  assert.equal(checkAskRes.status, 200);
  const checkAskJson = await checkAskRes.json();
  assert.equal(checkAskJson.allowed, false);
  assert.equal(checkAskJson.shouldPrompt, true);

  const denySilentRes = await fetch(`${env.url}/api/apps/lifecycle-demo/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.fillInput', decision: 'deny_silent' })
  });
  assert.equal(denySilentRes.status, 200);
  const denySilentJson = await denySilentRes.json();
  assert.equal(denySilentJson.allowed, false);
  assert.equal(denySilentJson.promptAfterDeny, false);

  const checkAfterSilentRes = await fetch(`${env.url}/api/apps/lifecycle-demo/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.fillInput' })
  });
  const checkAfterSilentJson = await checkAfterSilentRes.json();
  assert.equal(checkAfterSilentJson.allowed, false);
  assert.equal(checkAfterSilentJson.shouldPrompt, false);
  assert.equal(checkAfterSilentJson.code, 'USER_REJECTED_SILENT');

  // 5. Settings hot-switch enables permissions -> SSE pushes permission.changed immediately
  const hotPatchRes = await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      permissions: {
        'dsh.fillInput': 'allow',
        'dsh.quickButton': 'allow',
        'dsh.sendMessage': 'allow',
        'dsh.llmSilent': 'allow'
      }
    })
  });
  assert.equal(hotPatchRes.status, 200);

  const permChangedEvt = await sse.waitForEvent(
    'permission.changed',
    (e) =>
      e.data?.appId === 'lifecycle-demo' &&
      e.data?.permissions?.permissions?.['dsh.fillInput'] === 'allow'
  );
  assert.equal(permChangedEvt.data.permissions.permissions['dsh.sendMessage'], 'allow');

  // 6. Now DSH shallow bridge + high-risk LLM calls succeed and increment quotaUsed
  const fillRes = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/fillInput`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '热开关生效后的草稿' })
  });
  assert.equal(fillRes.status, 200);

  const btnRes = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/registerQuickButton`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'quick-note', label: '记一条' })
  });
  assert.equal(btnRes.status, 200);

  const triggerRes = await fetch(`${env.url}/api/preview/dsh-state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'triggerQuickButton',
      appId: 'lifecycle-demo',
      actionId: 'quick-note',
      payload: { source: 'preview-bar' }
    })
  });
  assert.equal(triggerRes.status, 200);
  const quickClickEvt = await sse.waitForEvent(
    'dsh.quickClick',
    (e) => e.data?.appId === 'lifecycle-demo' && e.data?.actionId === 'quick-note'
  );
  assert.equal(quickClickEvt.data.payload.source, 'preview-bar');

  const sendMsgRes = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '帮我总结今天安排' })
  });
  assert.equal(sendMsgRes.status, 200);
  const sendMsgJson = await sendMsgRes.json();
  assert.equal(sendMsgJson.result.quotaUsed.calls, 1);
  assert.ok(sendMsgJson.result.quotaUsed.estimatedTokens > 0);

  const silentLlmRes = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/llmSilent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '提取关键词', system: '简洁输出' })
  });
  assert.equal(silentLlmRes.status, 200);
  const silentLlmJson = await silentLlmRes.json();
  assert.equal(silentLlmJson.result.quotaUsed.calls, 2);

  const finalStateRes = await fetch(`${env.url}/api/preview/dsh-state`);
  const finalStateJson = await finalStateRes.json();
  assert.equal(finalStateJson.state.inputDraft, '热开关生效后的草稿');
  assert.equal(finalStateJson.state.quotaUsed.calls, 2);
  assert.equal(finalStateJson.state.llmLogs.length, 2);

  sse.close();
});
