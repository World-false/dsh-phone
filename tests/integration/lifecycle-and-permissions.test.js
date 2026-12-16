import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

  // 7. allow_once 通过 check-or-prompt 下发 grantToken，携带请求头仅首次成功
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.fillInput': 'ask' } })
  });
  const promptOnceRes = await fetch(`${env.url}/api/apps/lifecycle-demo/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.fillInput', decision: 'allow_once' })
  });
  const promptOnceJson = await promptOnceRes.json();
  assert.ok(promptOnceJson.grantToken);

  const fillOnceOk = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/fillInput`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-dsh-perm-grant': promptOnceJson.grantToken,
    },
    body: JSON.stringify({ text: '本次允许草稿' })
  });
  assert.equal(fillOnceOk.status, 200);
  assert.equal((await fillOnceOk.json()).result.cancelled, true, '默认取消不能覆盖已有草稿');
  const protectedDraft = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(protectedDraft.state.inputDraft, '热开关生效后的草稿');

  const fillOnceAgain = await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/fillInput`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-dsh-perm-grant': promptOnceJson.grantToken,
    },
    body: JSON.stringify({ text: '复用应被拒绝' })
  });
  assert.equal(fillOnceAgain.status, 403);

  // 8. 撤回 dsh.quickButton 后副作用清理：模拟宿主快捷按钮被自动注销
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.quickButton': 'deny' } })
  });
  const afterRevokeState = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(
    (afterRevokeState.state.quickButtons || []).some((b) => b.appId === 'lifecycle-demo'),
    false
  );

  // 9. 关闭 storage.private 权限后，HTTP /storage 与 /files 返回 403
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'storage.private': 'deny' } })
  });
  const deniedStorageRes = await fetch(`${env.url}/api/apps/lifecycle-demo/storage/notes_v1`);
  assert.equal(deniedStorageRes.status, 403);

  // 10. 内置应用从 1.2.1 手动保数据升级到 1.2.2 且保留用户私有数据，未安装应用不提示更新 (#9)
  const nbPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/note-book');
  const oldNbDir = path.join(env.tempDir, 'note-book-1.2.1');
  fs.cpSync(nbPath, oldNbDir, { recursive: true });
  const oldManifestPath = path.join(oldNbDir, 'manifest.json');
  const oldManifest = JSON.parse(fs.readFileSync(oldManifestPath, 'utf8'));
  oldManifest.version = '1.2.1';
  fs.writeFileSync(oldManifestPath, JSON.stringify(oldManifest, null, 2));

  const instNb = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath: oldNbDir })
  });
  assert.equal(instNb.status, 200);
  await fetch(`${env.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { initialized: true, notes: [{ id: 'keep-1', title: '保留便签', content: '不应丢失' }] } })
  });
  const bundledBefore = await (await fetch(`${env.url}/api/apps/bundled`)).json();
  const nbBundledBefore = bundledBefore.apps.find((b) => b.id === 'note-book');
  const musicBundled = bundledBefore.apps.find((b) => b.id === 'music');
  assert.ok(nbBundledBefore);
  assert.equal(nbBundledBefore.installed, true);
  assert.equal(nbBundledBefore.installedVersion, '1.2.1');
  assert.ok(nbBundledBefore.bundledVersion, '应报告当前包内自带的应用版本');
  assert.equal(nbBundledBefore.hasUpdate, true);
  assert.equal(musicBundled.installed, false);
  assert.equal(musicBundled.hasUpdate, false);

  const upgRes = await fetch(`${env.url}/api/apps/bundled/note-book/upgrade`, { method: 'POST' });
  assert.equal(upgRes.status, 200);
  const bundledAfter = await (await fetch(`${env.url}/api/apps/bundled`)).json();
  const nbBundledAfter = bundledAfter.apps.find((b) => b.id === 'note-book');
  assert.equal(nbBundledAfter.installedVersion, nbBundledBefore.bundledVersion);
  assert.equal(nbBundledAfter.hasUpdate, false);
  const keptNotes = await (await fetch(`${env.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(keptNotes.value.notes[0].id, 'keep-1');

  // 11. PATCH /api/apps/:id/permissions 必须发出规范化扁平 changedPermissions，不得出现 permissions 对象作为 permissionId
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'storage.private': 'allow' } }),
  });
  const permEvt = await sse.waitForEvent(
    'permission.changed',
    (e) => e.data?.appId === 'lifecycle-demo' && e.data?.changedPermissions?.['storage.private'] === 'allow'
  );
  assert.equal(permEvt.data.changedPermissions['storage.private'], 'allow');
  assert.equal(permEvt.data.permissions.permissions['storage.private'], 'allow');

  // 12. 临时快捷按钮生命周期：精准按 instanceToken 清理、全局清扫临时按钮不误删永久按钮、修改无关权限不误删、明确撤权全删
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.quickButton': 'ask' } }),
  });
  const qbOnce = await (await fetch(`${env.url}/api/apps/lifecycle-demo/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.quickButton', decision: 'allow_once' }),
  })).json();
  assert.ok(qbOnce.grantToken);
  const regTempRes = await (await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/registerQuickButton`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-dsh-perm-grant': qbOnce.grantToken,
    },
    body: JSON.stringify({ id: 'temp-btn', label: '临时速记', instanceToken: 'tok_inst_new' }),
  })).json();
  assert.equal(regTempRes.result.temporary, true);
  assert.equal(regTempRes.result.button.instanceToken, 'tok_inst_new');

  // 永久注册 note-book 快捷按钮
  await fetch(`${env.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.quickButton': 'allow' } }),
  });
  await fetch(`${env.url}/api/apps/note-book/dsh/registerQuickButton`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'perm-btn', label: '永久速记' }),
  });

  // 修改 lifecycle-demo 无关权限，临时快捷按钮不得被误删
  await fetch(`${env.url}/api/apps/lifecycle-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.fillInput': 'deny' } }),
  });
  const afterUnrelatedPatch = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.ok(afterUnrelatedPatch.state.quickButtons.some((b) => b.appId === 'lifecycle-demo' && b.id === 'temp-btn'));

  // 旧实例 instanceToken 延迟清理不能误删新实例按钮
  await fetch(`${env.url}/api/apps/lifecycle-demo/dsh/quick-buttons?instanceToken=tok_inst_old`, {
    method: 'DELETE',
  });
  const afterOldTokenCleanup = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.ok(afterOldTokenCleanup.state.quickButtons.some((b) => b.appId === 'lifecycle-demo' && b.id === 'temp-btn'));

  // 匹配新实例 instanceToken 或全局清扫临时按钮只删临时按钮、保留永久按钮
  await fetch(`${env.url}/api/dsh/quick-buttons/temporary`, { method: 'DELETE' });
  const afterTempSweep = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(afterTempSweep.state.quickButtons.some((b) => b.appId === 'lifecycle-demo'), false);
  assert.equal(afterTempSweep.state.quickButtons.some((b) => b.appId === 'note-book' && b.id === 'perm-btn'), true);

  // 明确撤回 note-book 的 dsh.quickButton 时连永久按钮也立刻清理
  await fetch(`${env.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.quickButton': 'deny' } }),
  });
  const afterExplicitRevoke = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(afterExplicitRevoke.state.quickButtons.some((b) => b.appId === 'note-book'), false);

  // 13. PATCH { permissionId, state } 格式同样必须触发撤权副作用与正确 changedPermissions
  await fetch(`${env.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.quickButton', state: 'allow' }),
  });
  await fetch(`${env.url}/api/apps/note-book/dsh/registerQuickButton`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'perm-btn-2', label: '永久速记2' }),
  });
  await fetch(`${env.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'dsh.quickButton', state: 'deny' }),
  });
  const singleShapeEvt = await sse.waitForEvent(
    'permission.changed',
    (e) => e.data?.appId === 'note-book' && e.data?.changedPermissions?.['dsh.quickButton'] === 'deny'
  );
  assert.equal(singleShapeEvt.data.changedPermissions['dsh.quickButton'], 'deny');
  const afterSingleRevoke = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(afterSingleRevoke.state.quickButtons.some((b) => b.appId === 'note-book'), false);

  // 14. DELETE /api/apps/:id/permissions/grants 清理会话多用途凭证，升级安装也会清旧一次性凭证
  await fetch(`${env.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'storage.private': 'ask' } }),
  });
  const storageOnce = await (await fetch(`${env.url}/api/apps/note-book/permissions/check-or-prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissionId: 'storage.private', decision: 'allow_once' }),
  })).json();
  assert.ok(storageOnce.grantToken);
  const clearGrantRes = await fetch(`${env.url}/api/apps/note-book/permissions/grants`, { method: 'DELETE' });
  assert.equal(clearGrantRes.status, 200);
  const blockedAfterClose = await fetch(`${env.url}/api/apps/note-book/storage/notes_v1`, {
    headers: { 'x-dsh-perm-grant': storageOnce.grantToken },
  });
  assert.equal(blockedAfterClose.status, 403);

  sse.close();
});
