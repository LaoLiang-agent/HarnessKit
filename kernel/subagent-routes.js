// DSH 0.2.2-rc.3+ 把子智能体模型选择授权从 Session 事件
// `subagent/model-selection-policy` 改成了 Host 设置
// `subagentModelSelection.allowedRoutes()`。旧事件当前只保留用于读历史，
// 再追加它不会授权任何路由。这里把工作区映射出来的路由并入该 Host 设置。

/**
 * 合并两组 {provider, model} 路由；先保留已有项，再去重并丢弃不完整项。
 * @param {unknown} existing
 * @param {unknown} incoming
 * @returns {{provider:string, model:string}[]}
 */
export function mergeSubagentModelRoutes(existing, incoming) {
  const out = new Map();
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.provider !== 'string' || !entry.provider) continue;
      if (typeof entry.model !== 'string' || !entry.model) continue;
      const key = `${entry.provider}\0${entry.model}`;
      if (!out.has(key)) out.set(key, { provider: entry.provider, model: entry.model });
    }
  }
  return [...out.values()];
}

/**
 * 在当前 profile 的设置描述符中找子智能体模型选择设置。
 * 表单 namespace 是 profile 条目 id（内置条目带 `include:` 前缀）。
 * @param {any} settings
 * @returns {any}
 */
export function findSubagentModelSetting(settings) {
  if (!settings || typeof settings.describe !== 'function') return null;
  let rows;
  try { rows = settings.describe(); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  return rows.find((row) => typeof row?.ns === 'string'
    && row.ns.includes('subagent-model-selection-settings')) ?? null;
}

const queues = new WeakMap();

/**
 * 把工作区映射的路由并入 DSH Host 设置（只增不删，尊重用户显式关闭）。
 * @param {any} ctx
 * @param {unknown} routes
 * @returns {Promise<{changed:boolean, reason:string, added?:number, allowedModels?:number}>}
 */
export function ensureSubagentModelRoutes(ctx, routes) {
  const previous = queues.get(ctx) ?? Promise.resolve();
  // 同一个 Host 上的并发 agent/created 和 pre-step 可能同时读到同一 revision；
  // 串起来，否则后一次 update 会因 revision 过期失败。
  const task = previous.catch(() => {}).then(() => ensureNow(ctx, routes));
  queues.set(ctx, task.catch(() => {}));
  return task;
}

async function ensureNow(ctx, routes) {
  const additions = mergeSubagentModelRoutes([], routes);
  if (additions.length === 0) return { changed: false, reason: 'no-routes' };

  const settings = ctx?.get?.('settings');
  if (!settings || typeof settings.update !== 'function') {
    return { changed: false, reason: 'settings-unavailable' };
  }
  const descriptor = findSubagentModelSetting(settings);
  if (!descriptor) return { changed: false, reason: 'setting-unavailable' };

  const value = descriptor.value && typeof descriptor.value === 'object' ? descriptor.value : {};
  const allowed = Array.isArray(value.allowedModels) ? value.allowedModels : [];
  // 用户明确关掉过 Host 设置时不要强行打开；默认值（不是用户覆盖）仍按自动授权处理。
  const user = descriptor.user && typeof descriptor.user === 'object' ? descriptor.user : {};
  if (user.enabled === false) return { changed: false, reason: 'disabled-by-user' };

  const merged = mergeSubagentModelRoutes(allowed, additions);
  if (value.enabled === true && merged.length === allowed.length) {
    return { changed: false, reason: 'already-allowed' };
  }

  await settings.update(descriptor.ns, { enabled: true, allowedModels: merged }, descriptor.revision);
  return {
    changed: true,
    reason: 'updated',
    added: Math.max(0, merged.length - allowed.length),
    allowedModels: merged.length,
  };
}
