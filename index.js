// Harness Kit — Host plugin entry.
// M1: command-driven orchestration (commands steer the Lead with compiled
// flow prompts), role registry with workspace override, and the Bootstrap
// write-zone ToolGuard. No custom tools, no runtime imports from shipped
// dsh packages (bundles cannot resolve @deepseek-ai/* from the profile).
import fs from 'node:fs';
import path from 'node:path';
import { registerCommands } from './kernel/commands.js';
import { installGuards } from './kernel/guards.js';
import { registerPanelApi } from './kernel/panel.js';
import { readKit, wsRoot } from './kernel/paths.js';
import { ensurePackFiles } from './kernel/setup.js';
import { collectModelRoutes } from './kernel/models.js';
import { readLocalModels } from './kernel/local-models.js';
import { ensureSubagentModelRoutes } from './kernel/subagent-routes.js';
import { installImBridge } from './kernel/im-bridge.js';
import { compactAtTurnStart } from './kernel/compact.js';

export const inject = ['commands', 'tools'];

export function apply(ctx) {
  registerCommands(ctx);
  installGuards(ctx, ctx.get('logger'));

  // 子智能体模型路由自动授权：按工作区 kit.json + local/models.json 映射。
  // DSH 0.2.2-rc.3+ 不再读取 subagent/model-selection-policy 事件，改为在派发时
  // 读取 Host 的 subagentModelSelection.allowedRoutes()；因此把映射路由并入 Host
  // 设置。旧版 DSH 没有该服务时仍追加原来的 Session 事件，保持旧版可用。
  const authorizeModelRoutes = async (agent) => {
    try {
      const session = agent?.session;
      const cwd = session?.header?.cwd;
      if (typeof cwd !== 'string' || cwd === '') return null;
      if (!fs.existsSync(path.join(cwd, '.harness', 'kit.json'))) return null;
      const routes = collectModelRoutes(readKit(cwd), readLocalModels(cwd));
      if (routes.length === 0) return null;
      const selection = ctx.get('subagentModelSelection');
      if (typeof selection?.allowedRoutes === 'function') {
        const result = await ensureSubagentModelRoutes(ctx, routes);
        if (result.changed) {
          ctx.get('logger')?.info?.(`harness-kit: 已合并 ${result.added} 条子智能体模型路由到 DSH Host 设置`);
        } else if (result.reason === 'settings-unavailable' || result.reason === 'setting-unavailable') {
          ctx.get('logger')?.warn?.('harness-kit: DSH 子智能体模型路由 Host 设置不可用');
        }
        return result;
      }
      session?.append?.('subagent/model-selection-policy', { allowedModels: routes });
      return { changed: true, reason: 'legacy-event' };
    } catch (cause) {
      ctx.get('logger')?.warn?.(`harness-kit 子智能体模型路由授权失败：${cause?.message ?? cause}`);
      return null;
    }
  };

  try {
    ctx.on('agent/created', async ({ agent }) => {
      await authorizeModelRoutes(agent);
    });
  } catch { /* 事件不可用（非常规宿主）则静默跳过 */ }

  // webServer / workspaceRegistry 是异步启动的 cordis 服务：冷启动时 apply
  // 可能先于它们就绪（ctx.get 返回 undefined，路由静默不挂载——2026-11-12
  // 事故：插件随会话中途启用时服务已就绪所以能用，重启后 404）。用 ctx.inject
  // 依赖注入回调，服务就绪后才注册路由；回调返回值作为该注入作用域的 disposer。
  ctx.inject(['webServer', 'workspaceRegistry', 'connection'], (webCtx) => {
    const disposers = registerPanelApi(webCtx);
    webCtx.get('logger')?.info?.('harness-kit: panel api mounted');
    return () => disposers.forEach((d) => d());
  });

  // IM 审批桥接：监听 user-questions/request，识别 HK 标记，发卡片到 IM
  ctx.inject(['userQuestions'], (uqCtx) => {
    const disposers = installImBridge(uqCtx);
    uqCtx.get('logger')?.info?.('harness-kit: IM bridge installed');
    return () => disposers.forEach((d) => d());
  });

  // 轮首压缩：父会话刚派活、子会话还没跑第一步时补一次压缩。
  // 空闲看门狗覆盖不到「父会话立刻又派活」的场景；这里在 agent/pre-step 的
  // 第一步之前介入（此时 agent 不是空闲态，只能用 compactRegion）。默认关闭，
  // 由工作区设置 .harness/local/context.json 的 turnStartCompact 打开。
  //
  // 两个历史坑（都已修，别再踩回去）：
  // 1) payload.agent 只保证 { id }（契约里 Agent 就是 `{ readonly id }`），必须换成完整
  //    Agent，否则读不到 session——2026-11-30 实测 PM 406K / 预算 209K、0 次压缩。
  // 2) 不要包 ctx.inject(['compaction','tokenMeter'])：compaction 是「按上下文加载一个」，
  //    从插件根上下文取不到时 inject 永不回调 → 钩子根本没注册。2026-11-30 ~ 12-09 整段
  //    链路全静默（心跳一直 services:false、DSH 压缩事件自 11-24 起为 0）就是它。
  // 现在无条件注册，服务在调用时用 resolveServices 从「会话自己的 ctx」取。
  {
    const logger = ctx.get('logger');
    // 会话解析的三级兜底：payload 自带 session → agents 注册表 → sessions 会话库。
    // agent/pre-step 的 payload 只保证 { id }；都取不到时仍把 id 交下去，由被调方留痕。
    const resolve = (payload) => {
      const agent = payload?.agent;
      if (!agent) return null;
      if (agent.session) return agent;
      const id = agent.id;
      if (typeof id !== 'string' || id === '') return null;
      const live = ctx.get('agents')?.get?.(id);
      if (live?.session) return live;
      const session = ctx.get('sessions')?.get?.(id);
      return session ? { id, session } : null;
    };
    try {
      ctx.on('agent/pre-step', async (payload, next) => {
        try {
          if (payload?.step === 1 && payload?.agent) {
            const live = resolve(payload);
            // 已存在的会话不会重发 agent/created；轮首先补一次 Host 路由设置，
            // 这样插件热更新后当前会话也能在下一次派发前拿到授权。
            if (typeof ctx.get('subagentModelSelection')?.allowedRoutes === 'function') {
              await authorizeModelRoutes(live ?? payload.agent);
            }
            await compactAtTurnStart({
              ctx,
              agent: live ?? payload.agent,
              logger,
              ws: live?.session?.header?.cwd ?? payload.agent.session?.header?.cwd,
            });
          }
        } catch (cause) { /* 压缩失败绝不阻塞本轮 */
          logger?.warn?.(`harness-kit 轮首压缩钩子异常：${cause?.message ?? cause}`);
        }
        return next();
      }, { global: true });
    } catch (cause) {
      logger?.warn?.(`harness-kit 轮首压缩钩子注册失败：${cause?.message ?? cause}`);
    }
  }

  // 运行时脚本自愈：任何会话在当前工作区开跑前检查脚本是否与当前插件版本对齐
  // （版本记在 .harness/local/packfiles.json：同版本只补被删的脚本，版本变化/首次才全量对齐，
  // 差异文件先备份、本地改过的保留）。因此这里每进程每工作区跑一次就够，
  // 不再依赖人记得跑 `/hk-doctor --fix`（2026-11-30 事故：脚本停在半月前，看板行被写进遗留 board.md）。
  const healedWorkspaces = new Set();
  const cwdOf = (payload) => {
    const direct = payload?.agent?.session?.header?.cwd;
    if (typeof direct === 'string' && direct !== '') return direct;
    // agent/pre-step 的 payload.agent 只保证 id；兜底从 agents 注册表取完整会话
    const live = ctx.get('agents')?.get?.(payload?.agent?.id);
    const cwd = live?.session?.header?.cwd;
    return typeof cwd === 'string' && cwd !== '' ? cwd : null;
  };
  const healOnPreStep = (payload, next) => {
    try {
      const cwd = cwdOf(payload);
      if (cwd && !healedWorkspaces.has(cwd) && fs.existsSync(path.join(cwd, '.harness', 'kit.json'))) {
        healedWorkspaces.add(cwd);
        const r = ensurePackFiles(cwd);
        if (r.updated.length > 0 || r.added.length > 0 || (r.addedTemplates ?? 0) > 0) {
          ctx.get('logger')?.info?.(`harness-kit: 运行时脚本已对齐插件版本（刷新 ${r.updated.length}、补齐 ${r.added.length + (r.addedTemplates ?? 0)}${r.backupDir ? `，旧文件备份 ${r.backupDir}` : ''}）`);
        }
      }
    } catch { /* 自愈失败不阻断本轮 */ }
    return next();
  };
  try {
    try { ctx.on('agent/pre-step', healOnPreStep, { global: true }); }
    catch { ctx.on('agent/pre-step', healOnPreStep); }
  } catch { /* 事件不可用（非常规宿主）则跳过 */ }

  ctx.get('logger')?.info?.('harness-kit: loaded (commands + guards)');
}
