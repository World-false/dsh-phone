/**
 * DSH 宿主桥接抽象契约
 * 真实适配器 (dsh-host-adapter.js) 与模拟适配器 (dsh-mock-adapter.js) 必须共同遵守此契约。
 */

export const DSH_BRIDGE_ACTIONS = Object.freeze({
  GET_APPEARANCE: 'getAppearance',
  READ_STATUS: 'readStatus',
  FILL_INPUT: 'fillInput',
  REGISTER_QUICK_BUTTON: 'registerQuickButton',
  TRIGGER_QUICK_BUTTON: 'triggerQuickButton',
  SEND_MESSAGE: 'sendMessage',
  LLM_SILENT: 'llmSilent',
  REGISTER_TOOL: 'registerTool',
  READ_CHATS: 'readChats',
  MODIFY_CHATS: 'modifyChats',
  READ_MEMORY: 'readMemory',
  GET_GLOBAL_CONFIG: 'getGlobalConfig',
  SET_GLOBAL_CONFIG: 'setGlobalConfig',
  GET_PREVIEW_STATE: 'getPreviewState',
  SET_PREVIEW_STATE: 'setPreviewState',
});

export const DSH_ACTION_PERMISSION_MAP = Object.freeze({
  getAppearance: 'device.appearance',
  readStatus: 'dsh.readStatus',
  fillInput: 'dsh.fillInput',
  registerQuickButton: 'dsh.quickButton',
  sendMessage: 'dsh.sendMessage',
  llmSilent: 'dsh.llmSilent',
  registerTool: 'dsh.registerTool',
  readChats: 'dsh.readChats',
  modifyChats: 'dsh.modifyChats',
  readMemory: 'dsh.readMemory',
  getGlobalConfig: 'dsh.globalConfig',
  setGlobalConfig: 'dsh.globalConfig',
  globalConfig: 'dsh.globalConfig',
});

export function createBridgeError(code = 'DSH_UNAVAILABLE', message = 'DSH 宿主操作失败', details = undefined) {
  const err = new Error(message || 'DSH 宿主操作失败');
  err.name = 'BridgeError';
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}
