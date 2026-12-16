import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, resolveSafePath, writeJsonAtomic } from './utils/fs-safe.js';

const VALID_STATES = new Set(['allow', 'deny', 'ask']);
const APP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const ONE_TIME_GRANT_TTL_MS = 120000;
const SESSION_SCOPED_GRANTS = new Map([
  ['net.mediaProxy', 30],
  ['backend.fetch', 30],
  ['system.localBackend', 30],
  ['files.pickSingle', 3],
  ['storage.private', 4],
]);

function createPermError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function loadDefaultCatalog() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const catalogPath = path.resolve(__dirname, '../config/permissions.catalog.json');
  return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
}

function buildCatalogIndex(catalog) {
  const permMap = new Map();
  const catMap = new Map();
  for (const cat of catalog?.categories || []) {
    catMap.set(cat.id, cat);
    for (const perm of cat.permissions || []) {
      permMap.set(perm.id, {
        ...perm,
        category: perm.category || cat.id,
        categoryName: cat.name,
        risk: perm.risk || cat.risk
      });
    }
  }
  return { permMap, catMap };
}

function isWildcardDomain(domain) {
  const trimmed = domain.trim().toLowerCase();
  return (
    trimmed === '*' ||
    trimmed === '*.*' ||
    trimmed.startsWith('*.') ||
    trimmed.includes('*') ||
    trimmed.includes('://') ||
    trimmed.includes('/')
  );
}

/**
 * Permission evaluation engine enforcing manifest declarations, 3-tier defaults,
 * high-risk default deny, hot switches, and promptAfterDeny anti-nag controls.
 */
export function createPermissionEngine({ dataDir, configStore, catalog } = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw createPermError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const resolvedCatalog = catalog || loadDefaultCatalog();
  const { permMap, catMap } = buildCatalogIndex(resolvedCatalog);
  const permsDir = path.join(dataDir, 'permissions');
  const oneTimeGrants = new Map();

  function pruneExpiredGrants() {
    const now = Date.now();
    for (const [token, grant] of oneTimeGrants.entries()) {
      if (grant.expiresAt <= now || grant.remainingUses <= 0) {
        oneTimeGrants.delete(token);
      }
    }
  }

  function issueOneTimeGrant(appId, permissionId, maxUsesOverride = null) {
    pruneExpiredGrants();
    const token = `grant_${crypto.randomBytes(12).toString('hex')}`;
    const maxUses =
      typeof maxUsesOverride === 'number' && maxUsesOverride > 0
        ? maxUsesOverride
        : SESSION_SCOPED_GRANTS.get(permissionId) || 1;
    oneTimeGrants.set(token, {
      appId,
      permissionId,
      remainingUses: maxUses,
      expiresAt: Date.now() + ONE_TIME_GRANT_TTL_MS,
    });
    return token;
  }

  function clearAppOneTimeGrants(appId, permissionId = null) {
    for (const [token, grant] of oneTimeGrants.entries()) {
      if (grant.appId === appId && (!permissionId || grant.permissionId === permissionId)) {
        oneTimeGrants.delete(token);
      }
    }
  }

  function verifyOneTimeGrant(token, appId, permissionId, { consume = true } = {}) {
    if (!token || typeof token !== 'string') return false;
    pruneExpiredGrants();
    const grant = oneTimeGrants.get(token);
    if (!grant) return false;
    if (grant.appId !== appId || grant.permissionId !== permissionId) return false;
    if (grant.expiresAt <= Date.now() || grant.remainingUses <= 0) {
      oneTimeGrants.delete(token);
      return false;
    }
    if (consume) {
      grant.remainingUses -= 1;
      if (grant.remainingUses <= 0) {
        oneTimeGrants.delete(token);
      }
    }
    return true;
  }

  function getPermFilePath(appId) {
    if (typeof appId !== 'string' || !APP_ID_PATTERN.test(appId)) {
      throw createPermError('INVALID_APP_ID', `非法的应用 ID：${appId}`);
    }
    return resolveSafePath(permsDir, `${appId}.json`);
  }

  function getRules() {
    const cfg = configStore?.get?.() || {};
    return cfg.defaultPermissionRules || {
      low: 'allow',
      medium: 'ask',
      high: 'deny',
      categories: {}
    };
  }

  function getDefaultPromptAfterDeny() {
    const cfg = configStore?.get?.() || {};
    return typeof cfg.promptAfterDenyDefault === 'boolean' ? cfg.promptAfterDenyDefault : true;
  }

  function computeDefaultState(permEntry) {
    if (permEntry.risk === 'low') {
      return 'allow';
    }
    if (permEntry.risk === 'high') {
      // High-risk permissions are always forced to deny on initialization.
      return 'deny';
    }
    const rules = getRules();
    const catPolicy = rules.categories?.[permEntry.category];
    if (VALID_STATES.has(catPolicy)) {
      return catPolicy;
    }
    return VALID_STATES.has(rules.medium) ? rules.medium : 'ask';
  }

  function getCatalog() {
    return resolvedCatalog;
  }

  function validateManifestPermissions(manifest) {
    if (!manifest || typeof manifest !== 'object') {
      throw createPermError('INVALID_MANIFEST', 'manifest 必须是对象');
    }

    const perms = manifest.permissions || {};
    if (typeof perms !== 'object' || Array.isArray(perms)) {
      throw createPermError('INVALID_MANIFEST', 'manifest.permissions 必须是对象');
    }

    const requiredList = perms.required === undefined ? [] : perms.required;
    const optionalList = perms.optional === undefined ? [] : perms.optional;

    if (!Array.isArray(requiredList) || !Array.isArray(optionalList)) {
      throw createPermError('INVALID_MANIFEST', 'permissions.required 和 permissions.optional 必须是数组');
    }

    const declaredIds = new Set();
    const normalizedRequired = [];
    const normalizedOptional = [];

    function processList(list, isRequired, target) {
      for (const item of list) {
        if (!item || typeof item !== 'object') {
          throw createPermError('INVALID_MANIFEST', '权限声明项必须是对象');
        }
        const { id, reason } = item;
        if (typeof id !== 'string' || !permMap.has(id)) {
          throw createPermError('INVALID_MANIFEST', `清单包含未知权限 ID：${id}`);
        }
        if (typeof reason !== 'string' || reason.trim().length === 0) {
          throw createPermError('INVALID_MANIFEST', `权限 ${id} 必须填写非空的大白话申请原因 (reason)`);
        }
        if (declaredIds.has(id)) {
          throw createPermError('INVALID_MANIFEST', `权限 ${id} 在清单中重复声明`);
        }
        declaredIds.add(id);
        target.push({
          id,
          reason: reason.trim(),
          required: isRequired,
          catalog: permMap.get(id)
        });
      }
    }

    processList(requiredList, true, normalizedRequired);
    processList(optionalList, false, normalizedOptional);

    if (declaredIds.has('net.whitelist') || declaredIds.has('net.mediaProxy')) {
      const domains = manifest.whitelistDomains;
      if (!Array.isArray(domains) || domains.length === 0) {
        throw createPermError('INVALID_MANIFEST', '声明 net.whitelist 或 net.mediaProxy 时必须提供非空的 whitelistDomains');
      }
      for (const d of domains) {
        if (typeof d !== 'string' || d.trim().length === 0 || isWildcardDomain(d)) {
          throw createPermError('INVALID_MANIFEST', `whitelistDomains 包含非法或通配符域名：${d}`);
        }
      }
    }

    if (declaredIds.has('tools.mediaRun')) {
      const tools = manifest.externalTools;
      if (!Array.isArray(tools) || tools.length === 0) {
        throw createPermError('INVALID_MANIFEST', '声明 tools.mediaRun 时必须提供非空的 externalTools');
      }
      for (const t of tools) {
        if (typeof t !== 'string' || t.trim().length === 0) {
          throw createPermError('INVALID_MANIFEST', 'externalTools 项必须是非空字符串');
        }
      }
    }

    return {
      valid: true,
      declaredIds,
      required: normalizedRequired,
      optional: normalizedOptional
    };
  }

  function buildInstallPreview(manifest, existingRecord = null) {
    const validated = validateManifestPermissions(manifest);
    const hasExisting = Boolean(existingRecord && typeof existingRecord === 'object');
    const existingPerms = hasExisting && existingRecord.permissions ? existingRecord.permissions : {};
    const allItems = [...validated.required, ...validated.optional].map((item) => {
      const hasPrior = hasExisting && VALID_STATES.has(existingPerms[item.id]);
      const defaultState = hasPrior ? existingPerms[item.id] : computeDefaultState(item.catalog);
      return {
        id: item.id,
        name: item.catalog.name,
        description: item.catalog.description,
        warning: item.catalog.warning || null,
        quotaWarning: Boolean(item.catalog.quotaWarning),
        criticalWarning: Boolean(item.catalog.criticalWarning),
        risk: item.catalog.risk,
        category: item.catalog.category,
        categoryName: item.catalog.categoryName,
        required: item.required,
        reason: item.reason,
        defaultState,
        inherited: hasPrior,
        isNew: hasExisting && !hasPrior,
        highlightRed: item.catalog.risk === 'high'
      };
    });

    const summary = {
      total: allItems.length,
      low: allItems.filter((i) => i.risk === 'low').length,
      medium: allItems.filter((i) => i.risk === 'medium').length,
      high: allItems.filter((i) => i.risk === 'high').length,
      requiredCount: validated.required.length,
      optionalCount: validated.optional.length,
      inheritedCount: allItems.filter((i) => i.inherited).length,
      newCount: allItems.filter((i) => i.isNew).length
    };

    return {
      appId: manifest.id,
      appName: manifest.name,
      isUpgrade: hasExisting,
      promptAfterDeny: hasExisting && typeof existingRecord.promptAfterDeny === 'boolean'
        ? existingRecord.promptAfterDeny
        : getDefaultPromptAfterDeny(),
      permissions: allItems,
      summary
    };
  }

  function buildPermissionResponse(appId, manifest, stored) {
    const permissionsMap = {};
    const items = [];

    if (manifest) {
      const validated = validateManifestPermissions(manifest);
      const declaredItems = [...validated.required, ...validated.optional];
      for (const entry of declaredItems) {
        const state = VALID_STATES.has(stored.permissions?.[entry.id])
          ? stored.permissions[entry.id]
          : computeDefaultState(entry.catalog);
        permissionsMap[entry.id] = state;
        items.push({
          id: entry.id,
          name: entry.catalog.name,
          description: entry.catalog.description,
          warning: entry.catalog.warning || null,
          quotaWarning: Boolean(entry.catalog.quotaWarning),
          criticalWarning: Boolean(entry.catalog.criticalWarning),
          risk: entry.catalog.risk,
          category: entry.catalog.category,
          categoryName: entry.catalog.categoryName,
          required: entry.required,
          reason: entry.reason,
          state
        });
      }
    } else {
      for (const [id, state] of Object.entries(stored.permissions || {})) {
        if (VALID_STATES.has(state)) {
          permissionsMap[id] = state;
          const meta = permMap.get(id);
          if (meta) {
            items.push({
              id,
              name: meta.name,
              description: meta.description,
              warning: meta.warning || null,
              risk: meta.risk,
              category: meta.category,
              categoryName: meta.categoryName,
              required: false,
              reason: '',
              state
            });
          }
        }
      }
    }

    const summary = {
      total: items.length,
      allow: items.filter((i) => i.state === 'allow').length,
      ask: items.filter((i) => i.state === 'ask').length,
      deny: items.filter((i) => i.state === 'deny').length,
      highRiskEnabled: items.filter((i) => i.risk === 'high' && i.state === 'allow').length
    };

    return {
      appId,
      promptAfterDeny: typeof stored.promptAfterDeny === 'boolean'
        ? stored.promptAfterDeny
        : getDefaultPromptAfterDeny(),
      permissions: permissionsMap,
      items,
      summary,
      updatedAt: stored.updatedAt || null
    };
  }

  function initAppPermissions(appId, manifest, decisions, promptAfterDeny) {
    const validated = validateManifestPermissions(manifest);
    const permFile = getPermFilePath(appId);
    const existing = readJsonSafe(permFile, null);

    if (decisions !== undefined && decisions !== null) {
      if (typeof decisions !== 'object' || Array.isArray(decisions)) {
        throw createPermError('INVALID_PARAMS', 'decisions 必须是对象');
      }
      for (const [permId, state] of Object.entries(decisions)) {
        if (!validated.declaredIds.has(permId)) {
          throw createPermError('NOT_DECLARED', `权限 ${permId} 未在应用清单中声明`, { permissionId: permId });
        }
        if (!VALID_STATES.has(state)) {
          throw createPermError('INVALID_PARAMS', `非法的权限状态 (${permId})：${state}`);
        }
      }
    }

    const nextPermissions = {};
    const allDeclared = [...validated.required, ...validated.optional];

    for (const item of allDeclared) {
      if (decisions && Object.hasOwn(decisions, item.id)) {
        nextPermissions[item.id] = decisions[item.id];
      } else if (existing?.permissions && VALID_STATES.has(existing.permissions[item.id])) {
        // Preserve user's prior permission choices across app upgrades.
        nextPermissions[item.id] = existing.permissions[item.id];
      } else {
        nextPermissions[item.id] = computeDefaultState(item.catalog);
      }
    }

    const resolvedPromptAfterDeny = typeof promptAfterDeny === 'boolean'
      ? promptAfterDeny
      : (typeof existing?.promptAfterDeny === 'boolean'
        ? existing.promptAfterDeny
        : getDefaultPromptAfterDeny());

    const record = {
      appId,
      promptAfterDeny: resolvedPromptAfterDeny,
      permissions: nextPermissions,
      updatedAt: new Date().toISOString()
    };

    writeJsonAtomic(permFile, record);
    clearAppOneTimeGrants(appId);
    return buildPermissionResponse(appId, manifest, record);
  }

  function getAppPermissions(appId, manifest) {
    const permFile = getPermFilePath(appId);
    const existing = readJsonSafe(permFile, null);
    const stored = existing || {
      appId,
      promptAfterDeny: getDefaultPromptAfterDeny(),
      permissions: {},
      updatedAt: null
    };
    return buildPermissionResponse(appId, manifest, stored);
  }

  function updateAppPermissions(appId, manifest, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw createPermError('INVALID_PARAMS', '权限更新参数必须是对象');
    }
    const validated = validateManifestPermissions(manifest);
    const permFile = getPermFilePath(appId);
    const existing = readJsonSafe(permFile, {
      appId,
      promptAfterDeny: getDefaultPromptAfterDeny(),
      permissions: {}
    });

    const updates = {};
    if (patch.permissions !== undefined) {
      if (!patch.permissions || typeof patch.permissions !== 'object' || Array.isArray(patch.permissions)) {
        throw createPermError('INVALID_PARAMS', 'patch.permissions 必须是对象');
      }
      Object.assign(updates, patch.permissions);
    } else if (typeof patch.permissionId === 'string') {
      updates[patch.permissionId] = patch.state;
    } else {
      for (const [k, v] of Object.entries(patch)) {
        if (k !== 'promptAfterDeny') {
          updates[k] = v;
        }
      }
    }

    for (const [permId, state] of Object.entries(updates)) {
      if (!validated.declaredIds.has(permId)) {
        throw createPermError('NOT_DECLARED', `禁止开关未在应用清单中声明的权限：${permId}`, {
          permissionId: permId,
          statusCode: 400
        });
      }
      if (!VALID_STATES.has(state)) {
        throw createPermError('INVALID_PARAMS', `非法的权限状态 (${permId})：${state}`, {
          statusCode: 400
        });
      }
    }

    if (patch.promptAfterDeny !== undefined && typeof patch.promptAfterDeny !== 'boolean') {
      throw createPermError('INVALID_PARAMS', 'promptAfterDeny 必须是布尔值', { statusCode: 400 });
    }

    const nextPermissions = {};
    for (const item of [...validated.required, ...validated.optional]) {
      if (Object.hasOwn(updates, item.id)) {
        nextPermissions[item.id] = updates[item.id];
      } else if (VALID_STATES.has(existing.permissions?.[item.id])) {
        nextPermissions[item.id] = existing.permissions[item.id];
      } else {
        nextPermissions[item.id] = computeDefaultState(item.catalog);
      }
    }

    const record = {
      appId,
      promptAfterDeny: patch.promptAfterDeny !== undefined
        ? patch.promptAfterDeny
        : (typeof existing.promptAfterDeny === 'boolean' ? existing.promptAfterDeny : getDefaultPromptAfterDeny()),
      permissions: nextPermissions,
      updatedAt: new Date().toISOString()
    };

    writeJsonAtomic(permFile, record);
    for (const permId of Object.keys(updates)) {
      if (nextPermissions[permId] !== 'allow') {
        clearAppOneTimeGrants(appId, permId);
      }
    }
    return buildPermissionResponse(appId, manifest, record);
  }

  function checkPermission(appId, manifest, permissionId, options = {}) {
    if (typeof permissionId !== 'string' || !permMap.has(permissionId)) {
      return {
        allowed: false,
        state: 'not_declared',
        shouldPrompt: false,
        code: 'NOT_DECLARED',
        permissionId,
        message: `未知或未声明的权限：${permissionId}`
      };
    }

    const validated = validateManifestPermissions(manifest);
    if (!validated.declaredIds.has(permissionId)) {
      return {
        allowed: false,
        state: 'not_declared',
        shouldPrompt: false,
        code: 'NOT_DECLARED',
        permissionId,
        message: `应用清单未声明权限：${permissionId}`
      };
    }

    const current = getAppPermissions(appId, manifest);
    const state = current.permissions[permissionId];
    const meta = permMap.get(permissionId);

    if (state === 'allow') {
      return {
        allowed: true,
        state: 'allow',
        shouldPrompt: false,
        code: null,
        permissionId,
        promptAfterDeny: current.promptAfterDeny
      };
    }

    if (
      options?.grantToken &&
      verifyOneTimeGrant(options.grantToken, appId, permissionId, {
        consume: options.consumeGrant !== false,
      })
    ) {
      return {
        allowed: true,
        state,
        grantUsed: true,
        shouldPrompt: false,
        code: null,
        permissionId,
        promptAfterDeny: current.promptAfterDeny
      };
    }

    if (state === 'ask') {
      return {
        allowed: false,
        state: 'ask',
        shouldPrompt: true,
        code: 'PERMISSION_REQUIRED',
        permissionId,
        promptAfterDeny: current.promptAfterDeny,
        permission: meta,
        message: `需要你确认是否授予“${meta.name}”权限`
      };
    }

    // state === 'deny'
    if (current.promptAfterDeny === false) {
      return {
        allowed: false,
        state: 'deny',
        shouldPrompt: false,
        code: 'USER_REJECTED_SILENT',
        permissionId,
        promptAfterDeny: false,
        message: `用户已拒绝“${meta.name}”且关闭了继续弹窗`
      };
    }

    return {
      allowed: false,
      state: 'deny',
      shouldPrompt: true,
      code: 'PERMISSION_DENIED',
      permissionId,
      promptAfterDeny: true,
      permission: meta,
      message: `“${meta.name}”当前为拒绝状态，可再次弹窗询问`
    };
  }

  function recordPromptDecision(appId, manifest, permissionId, decision) {
    const validated = validateManifestPermissions(manifest);
    if (!validated.declaredIds.has(permissionId)) {
      throw createPermError('NOT_DECLARED', `权限 ${permissionId} 未在应用清单中声明`, {
        permissionId,
        statusCode: 400
      });
    }

    const current = getAppPermissions(appId, manifest);
    const currentState = current.permissions[permissionId];

    if (decision === 'allow_once' || decision === 'once') {
      const grantToken = issueOneTimeGrant(appId, permissionId);
      return {
        allowed: true,
        decision: 'allow_once',
        permissionId,
        state: currentState,
        grantToken,
        promptAfterDeny: current.promptAfterDeny
      };
    }

    if (decision === 'allow_always' || decision === 'allow') {
      const updated = updateAppPermissions(appId, manifest, {
        permissions: { [permissionId]: 'allow' }
      });
      return {
        allowed: true,
        decision: 'allow_always',
        permissionId,
        state: 'allow',
        promptAfterDeny: updated.promptAfterDeny
      };
    }

    if (decision === 'deny' || decision === 'reject') {
      const updated = updateAppPermissions(appId, manifest, {
        permissions: { [permissionId]: 'deny' }
      });
      return {
        allowed: false,
        decision: 'deny',
        permissionId,
        state: 'deny',
        promptAfterDeny: updated.promptAfterDeny
      };
    }

    if (decision === 'deny_silent' || decision === 'deny_no_prompt') {
      const updated = updateAppPermissions(appId, manifest, {
        permissions: { [permissionId]: 'deny' },
        promptAfterDeny: false
      });
      return {
        allowed: false,
        decision: 'deny_silent',
        permissionId,
        state: 'deny',
        promptAfterDeny: updated.promptAfterDeny
      };
    }

    throw createPermError('INVALID_PARAMS', `不支持的授权决定：${decision}`, { statusCode: 400 });
  }

  function deleteAppPermissions(appId) {
    clearAppOneTimeGrants(appId);
    const permFile = getPermFilePath(appId);
    if (fs.existsSync(permFile)) {
      fs.unlinkSync(permFile);
    }
    return { deleted: true, appId };
  }

  return {
    getCatalog,
    validateManifestPermissions,
    buildInstallPreview,
    initAppPermissions,
    getAppPermissions,
    updateAppPermissions,
    checkPermission,
    recordPromptDecision,
    issueOneTimeGrant,
    clearAppOneTimeGrants,
    deleteAppPermissions
  };
}
