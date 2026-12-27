// 任务运行统计：从 DSH sessionQuery / sessions 读取会话树，汇总模型、token、耗时与失败。
// 只收元数据，不落 prompt / 消息正文 / 工具参数 / 原始 session id。
// 两个消费面共用同一采集函数：面板实时查看、归档时写 metrics/<R>.json。
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir } from './paths.js';
import { readTaskSessions } from './bindings.js';
import { readCompactionRecord, readContextSettings, readContextBudget, autoCompactEnabled } from './compact.js';
import { readDupStats } from './readwatch.js';
import { readMemoryStats, memoryReadsIn, logMemoryReads, entriesWithSourceTask } from './memory-stats.js';
import { modelDisplayName } from './models.js';

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];


/**
 * DSH 0.4 compaction-basic 的默认触发点：floor(min(W×thresholdRatio, W−headroom))。
 * W=模型上下文窗口，headroom=32K；请求输出上限不再从阈值里扣除。
 * profile 改过配置时以实际为准，本函数只按默认值估算，用于面板诊断展示。
 */
export function effectiveCompactionThreshold({ contextWindow, thresholdRatio = 0.9, headroomTokens = 32768 } = {}) {
  const w = Number(contextWindow);
  if (!Number.isFinite(w) || w <= 0) return null;
  const byRatio = Math.floor(w * thresholdRatio);
  const byReserve = Math.floor(w - headroomTokens);
  const threshold = Math.min(byRatio, byReserve);
  if (!Number.isFinite(threshold) || threshold <= 0) return null;
  return { threshold, byRatio, byReserve, thresholdRatio, headroomTokens };
}

function emptyUsage() {
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, 0]));
}

function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return false;
  let found = false;
  for (const key of USAGE_KEYS) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value >= 0) { target[key] += value; found = true; }
  }
  return found;
}

/** Resolve `provider\\0modelId → display name` from the live LLM catalog; optional on every call. */
async function readModelNames(llm) {
  const names = new Map();
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return names;
  try {
    for (const provider of llm.listProviders() ?? []) {
      if (!provider || typeof provider.id !== 'string' || !provider.id) continue;
      try {
        for (const model of (await llm.listModels(provider.id)) ?? []) {
          if (!model || typeof model.id !== 'string' || !model.id) continue;
          names.set(`${provider.id}\0${model.id}`, modelDisplayName(model) || model.id);
        }
      } catch { /* 单个 provider 不可读不影响统计 */ }
    }
  } catch { /* 名称是展示增强项，目录不可用也不影响运行统计 */ }
  return names;
}

function sessionLabel(id, primaryId, catalog, currentId = null) {
  if (id === primaryId || id === '__current__' || (!primaryId && id === currentId)) return 'PM';
  return catalog.get(id) || '子会话';
}

function flattenTree(nodes, out) {
  for (const node of nodes ?? []) {
    if (node?.session?.header?.id) out.push(node.session.header.id);
    flattenTree(node?.descendants, out);
  }
}

/**
 * 冷会话的 contextPressure。DSH 0.3.x 删除了 sessionQuery.inspectSession，
 * 改从 observeSession 的 wire 投影读（token-meter 注册的 `contextPressure`）；
 * 0.2.x 仍回退 inspectSession。两者都不可用时返回 null（调用方按可选处理）。
 */
async function coldContextPressure(sessionQuery, id, tokenMeter) {
  if (sessionQuery && typeof sessionQuery.observeSession === 'function') {
    let obs;
    try {
      obs = await sessionQuery.observeSession(id);
      const value = obs?.projections?.values?.contextPressure;
      if (value && (value.pressureTokens !== undefined || value.contextWindow !== undefined)) return value;
    } catch { /* 投影不可读 → 尝试旧接口 */ }
    finally {
      try { obs?.[Symbol.dispose]?.(); } catch { /* 租约释放失败不影响统计 */ }
    }
  }
  if (sessionQuery && typeof sessionQuery.inspectSession === 'function' && tokenMeter) {
    return sessionQuery.inspectSession(id, (s) => tokenMeter.contextPressure(s));
  }
  return null;
}

function sessionIdOf(session) {
  if (!session) return null;
  if (typeof session.id === 'string' && session.id) return session.id;
  if (typeof session.header?.id === 'string' && session.header.id) return session.header.id;
  return null;
}

function snapshotFromLive(session) {
  if (!session) return null;
  try {
    // agent.session is not always a live Session instance: command handlers may
    // receive a lightweight snapshot with `events` / `snapshot.events`. Accept
    // all shapes so an archive is not recorded as a zero-usage stub.
    const events = typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : typeof session.ownEvents === 'function'
        ? session.ownEvents()
        : Array.isArray(session.events)
          ? session.events
          : Array.isArray(session.snapshot?.events)
            ? session.snapshot.events
            : [];
    return {
      header: session.header ?? session.snapshot?.session ?? session.snapshot?.header ?? {},
      events,
      inherited: Number(session.inheritedEventCount ?? session.snapshot?.inheritedEventCount ?? 0),
    };
  } catch { return null; }
}

/** 任务创建时间（ms）：优先任务目录创建时间（重建任务会得到新目录），退回首次认领时间。 */
export function taskWindowStart(ws, task) {
  try {
    const st = fs.statSync(path.join(harnessDir(ws), 'deliverables', task));
    if (Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0) return st.birthtimeMs;
  } catch { /* 已归档 / 尚未创建 */ }
  return readTaskClaimMs(ws, task);
}

/** 读 claims.json（追加式 JSONL）里某任务最早一次认领的毫秒时间戳；读不到返回 null。 */
export function readTaskClaimMs(ws, task) {
  try {
    const file = path.join(harnessDir(ws), 'tasks', 'claims.json');
    const text = fs.readFileSync(file, 'utf8');
    let ms = null;
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let j = null;
      try { j = JSON.parse(t); } catch { continue; /* 合并冲突标记等坏行 */ }
      if (!j || j.task !== task || typeof j.ts !== 'string') continue;
      const value = Date.parse(j.ts);
      if (!Number.isFinite(value)) continue;
      ms = ms == null ? value : Math.min(ms, value);
    }
    return ms;
  } catch { return null; }
}

/** 任务时间窗裁剪：丢弃创建前的事件；没有 time 的事件无法判断，保留。 */
export function eventsInTaskWindow(events, windowStart) {
  const list = Array.isArray(events) ? events : [];
  if (!Number.isFinite(windowStart)) return list;
  return list.filter((e) => {
    const time = Number(e?.time);
    return !Number.isFinite(time) || time >= windowStart;
  });
}

/**
 * 指标里的「PM」：主绑定在窗口内有活动就是它；否则取窗口内最早开始、且不是子代理的会话。
 * （2026-12-09：归档命令误落在老会话 → 主绑定指向 11-18 的老 PM，真正的任务会话沦为「子会话」。）
 */
export function pickPmSessionId({ primaryId, rows, catalogIds }) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.some((r) => r.id === primaryId)) return primaryId;
  const userRows = list.filter((r) => !catalogIds?.has?.(r.id));
  if (userRows.length === 0) return primaryId;
  return [...userRows].sort((a, b) => (a.firstTime ?? Number.POSITIVE_INFINITY) - (b.firstTime ?? Number.POSITIVE_INFINITY))[0].id;
}

/**
 * 采集一个任务的运行统计。
 * services: { sessionQuery?, tokenMeter?, sessions?, currentSession?, llm? }
 * 返回 { schemaVersion, generatedAt, coverage, agents, totals, notes }。
 */
export async function collectTaskMetrics(ws, kit, task, services = {}) {
  const generatedAt = new Date().toISOString();
  const notes = [];
  const binding = readTaskSessions(ws)[task] ?? {};
  const primaryId = typeof binding.sessionId === 'string' ? binding.sessionId : null;
  const boundIds = [...new Set([
    primaryId,
    ...(Array.isArray(binding.sessions) ? binding.sessions.map((x) => x?.id) : []),
  ].filter((x) => typeof x === 'string' && x))];

  const ids = new Set(boundIds);
  // 任务时间窗：任务创建前的历史属于别的任务/上一轮（老 PM 会话连续做多个任务、
  // 或归档命令误落在旧会话时，绑定表会把整段历史带进来）。
  const windowStart = taskWindowStart(ws, task);
  const taskWindow = { start: windowStart == null ? null : new Date(windowStart).toISOString(), clippedSessions: 0 };
  const { sessionQuery, tokenMeter, sessions, currentSession } = services;
  const currentId = sessionIdOf(currentSession);
  const canTrace = !!sessionQuery && typeof sessionQuery.traceSession === 'function';
  const canRead = !!sessionQuery && typeof sessionQuery.readSession === 'function';

  if (canTrace) {
    for (const id of boundIds) {
      try {
        const trace = await sessionQuery.traceSession(id);
        const found = [];
        if (trace?.target?.header?.id) found.push(trace.target.header.id);
        flattenTree(trace?.descendants, found);
        for (const x of found) ids.add(x);
      } catch {
        notes.push(`会话 ${id.slice(0, 8)} 的会话树不可读`);
      }
    }
  }
  let currentSnapshot = null;
  if (ids.size === 0 && currentSession) {
    currentSnapshot = snapshotFromLive(currentSession);
    if (currentSnapshot) ids.add(currentId ?? '__current__');
    notes.push('任务没有会话绑定，仅采集当前会话');
  }

  // currentSession 不在绑定表时的兜底：只统计当前会话，标记 partial。
  const idList = [...ids];
  if (idList.length === 0) {
    return {
      schemaVersion: 2, generatedAt, coverage: 'unavailable', window: taskWindow,
      agents: [], totals: totalOf([]), memory: { entriesReferenced: 0, entriesAdded: 0, reads: 0 },
      notes: ['任务没有可读的会话绑定'],
    };
  }

  const modelNames = await readModelNames(services.llm);
  const snapshots = new Map();
  const liveSessions = new Map();
  for (const id of idList) {
    if (id === '__current__') { snapshots.set(id, currentSnapshot); continue; }
    let snap = null;
    if (canRead) {
      try {
        const s = await sessionQuery.readSession(id);
        if (s?.events) snap = { header: s.session ?? s.header ?? {}, events: s.events, inherited: Number(s.inheritedEventCount ?? 0) };
      } catch { notes.push(`会话 ${String(id).slice(0, 8)} 读取失败`); }
    }
    if (!snap && sessions && typeof sessions.get === 'function') {
      const live = sessions.get(id);
      if (live) { liveSessions.set(id, live); snap = snapshotFromLive(live); }
    }
    if (!snap && currentSession && id === currentId) snap = currentSnapshot ?? snapshotFromLive(currentSession);
    if (snap) snapshots.set(id, snap);
  }
  // A binding may point at a session that has been pruned or that lives on
  // another machine. If nothing was readable, the current session is still a
  // valid capture point (this is exactly what an archive command has).
  if (snapshots.size === 0 && currentSession) {
    const id = currentId ?? '__current__';
    const snap = currentSnapshot ?? snapshotFromLive(currentSession);
    if (snap) {
      snapshots.set(id, snap);
      if (!ids.has(id)) { ids.add(id); idList.push(id); }
      notes.push('绑定会话不可读，已回退当前会话');
    }
  }

  // 子代理标签：subagent/catalog 事件（data.childId + label/name，兼容 children 数组）
  const catalog = new Map();
  for (const snap of snapshots.values()) {
    for (const e of snap.events ?? []) {
      if (e?.type !== 'subagent/catalog') continue;
      const d = e.data ?? {};
      const entries = Array.isArray(d.children) ? d.children : [d];
      for (const c of entries) {
        if (typeof c?.childId === 'string' && c.childId) {
          const label = c.label || c.name || c.role;
          if (typeof label === 'string' && label) catalog.set(c.childId, label);
        }
      }
    }
  }

  // 工作区级压缩设置只读一次：预算/开关同时用于「超预算步数」与面板展示
  const ctxSettings = readContextSettings(ws);
  const agents = [];
  // 跨会话墙钟跨度（最早事件→最晚事件）：多 Agent 并行时对各自 wallClockMs 求和会重复计。
  let spanStart = null;
  let spanEnd = null;
  const rows = [];
  for (const [id, snap] of snapshots.entries()) {
    // 子会话可能继承父会话事件；只统计自身的 seq，避免 token 重复计算。
    const inherited = Number.isFinite(snap.inherited) ? snap.inherited : 0;
    const own = (snap.events ?? []).filter((e) => !Number.isFinite(Number(e?.seq)) || Number(e.seq) >= inherited);
    const events = eventsInTaskWindow(own, windowStart);
    if (events.length < own.length) taskWindow.clippedSessions += 1;
    const usage = emptyUsage();
    let hasUsage = false;
    // 供应商是否上报过缓存字段：区分「命中率 0%」与「根本不上报缓存」。
    let cacheReported = false;
    let provider = null;
    let model = null;
    let effort = null;
    let turns = 0;
    let steps = 0;
    let toolCalls = 0;
    let toolFailures = 0;
    const turnStart = new Map();
    let activeDurationMs = 0;
    // ask_user_question 在 turn 内阻塞等用户回答；这段时间不能算“活跃”工时。
    let userWaitMs = 0;
    const askStarts = new Map();
    const askWaits = [];
    let firstTime = null;
    let lastTime = null;
    let contextPressure = null;
    // 上下文成本：每步重发全历史，成本 = Σ 每步上下文。峰值贴近压缩阈值即为成本失控信号。
    let contextWindow = null;
    let maxOutputTokens = null;
    let peakContextTokens = null;
    let contextSteps = 0;
    const stepContextTokens = [];

    for (const e of events) {
      const type = e?.type;
      const time = Number(e?.time);
      if (Number.isFinite(time)) {
        if (firstTime == null || time < firstTime) firstTime = time;
        if (lastTime == null || time > lastTime) lastTime = time;
      }
      if (type === 'request/header') {
        const cfg = e?.data?.header?.config;
        if (cfg?.provider) provider = cfg.provider;
        if (cfg?.model) model = cfg.model;
        if (cfg?.reasoningEffort) effort = cfg.reasoningEffort;
        const cap = Number(cfg?.maxTokens);
        if (Number.isFinite(cap) && cap > 0) maxOutputTokens = cap;
      } else if (type === 'request/context') {
        const win = Number(e?.data?.contextWindow);
        if (Number.isFinite(win) && win > 0) contextWindow = win;
      } else if (type === 'assistant/message') {
        steps += 1;
        const src = e?.data?.message?.source;
        if (!provider && src?.provider) provider = src.provider;
        if (!model && src?.model) model = src.model;
        if (addUsage(usage, e?.data?.usage)) hasUsage = true;
        const u = e?.data?.usage;
        if (u && (Number.isFinite(Number(u.cacheReadTokens)) || Number.isFinite(Number(u.cacheWriteTokens)))) cacheReported = true;
        // 单步上下文 = 未缓存输入 + 缓存读取（DSH 口径）
        const stepIn = Number(u?.inputTokens);
        const stepCache = Number(u?.cacheReadTokens);
        if (Number.isFinite(stepIn) || Number.isFinite(stepCache)) {
          const ctx = (Number.isFinite(stepIn) ? stepIn : 0) + (Number.isFinite(stepCache) ? stepCache : 0);
          contextSteps += 1;
          if (peakContextTokens == null || ctx > peakContextTokens) peakContextTokens = ctx;
          stepContextTokens.push(ctx);
        }
      } else if (type === 'turn/start') {
        const turn = e?.data?.turn;
        if (Number.isFinite(Number(turn)) && Number.isFinite(time)) turnStart.set(Number(turn), time);
      } else if (type === 'turn/end') {
        turns += 1;
        const turn = Number(e?.data?.turn);
        const start = turnStart.get(turn);
        if (Number.isFinite(start) && Number.isFinite(time) && time >= start) activeDurationMs += time - start;
      } else if (type === 'tool/call') {
        toolCalls += 1;
        const callId = e?.data?.callId;
        if (e?.data?.name === 'ask_user_question' && typeof callId === 'string' && callId) {
          askStarts.set(callId, time);
        }
      } else if (type === 'tool/result') {
        if (e?.data?.error || e?.data?.message?.isError) toolFailures += 1;
        const callId = e?.data?.message?.toolCallId ?? e?.data?.callId;
        if (typeof callId === 'string' && askStarts.has(callId)) {
          const started = askStarts.get(callId);
          askStarts.delete(callId);
          if (Number.isFinite(time) && time >= started) askWaits.push([started, time]);
        }
      }
    }
    if (askWaits.length > 0) {
      askWaits.sort((a, b) => a[0] - b[0]);
      let covered = 0;
      let from = askWaits[0][0];
      let to = askWaits[0][1];
      for (let i = 1; i < askWaits.length; i += 1) {
        const [nextFrom, nextTo] = askWaits[i];
        if (nextFrom <= to) to = Math.max(to, nextTo);
        else {
          covered += to - from;
          from = nextFrom;
          to = nextTo;
        }
      }
      covered += to - from;
      userWaitMs = Math.min(activeDurationMs, Math.max(0, covered));
      activeDurationMs -= userWaitMs;
    }
    if (turns === 0 && steps > 0) turns = steps;
    // 窗口内没有任何活动：这条会话不属于本任务（历史子代理、误绑的旧会话），整行丢弃。
    if (steps === 0 && !hasUsage && turns === 0 && toolCalls === 0) continue;

    const live = liveSessions.get(id);
    if (tokenMeter && typeof tokenMeter.contextPressure === 'function') {
      try {
        const cp = live
          ? tokenMeter.contextPressure(live)
          : await coldContextPressure(sessionQuery, id, tokenMeter);
        const pressure = Number(cp?.pressureTokens);
        const window = Number(cp?.contextWindow);
        contextPressure = Number.isFinite(pressure) && Number.isFinite(window) && window > 0 ? pressure / window : null;
      } catch { /* 上下文压力是可选项 */ }
    }

    const budgetTokens = readContextBudget(kit, contextWindow, ctxSettings);
    const overBudgetSteps = budgetTokens > 0
      ? stepContextTokens.reduce((n2, c) => (c > budgetTokens ? n2 + 1 : n2), 0)
      : 0;
    if (firstTime != null && (spanStart == null || firstTime < spanStart)) spanStart = firstTime;
    if (lastTime != null && (spanEnd == null || lastTime > spanEnd)) spanEnd = lastTime;
    const agent = {
      label: null,
      provider: provider || null,
      model: model || null,
      modelName: model ? (modelNames.get(`${provider || ''}\0${model}`) || model) : null,
      reasoningEffort: effort || null,
      turns,
      steps,
      inputTokens: hasUsage ? usage.inputTokens : null,
      outputTokens: hasUsage ? usage.outputTokens : null,
      cacheReadTokens: hasUsage ? usage.cacheReadTokens : null,
      cacheWriteTokens: hasUsage ? usage.cacheWriteTokens : null,
      reasoningTokens: hasUsage ? usage.reasoningTokens : null,
      totalTokens: hasUsage ? usage.inputTokens + usage.outputTokens : null,
      // 输入按缓存拆分（DSH 口径，真实归档数据验证）：inputTokens 本身就是未缓存输入
      // （cache miss），cacheReadTokens 是另计的缓存命中，两者相加才是总输入。
      // 命中率 = 缓存读取 ÷（未缓存输入 + 缓存读取）。
      uncachedInputTokens: hasUsage ? usage.inputTokens : null,
      cacheReported: hasUsage ? cacheReported : null,
      cacheHitRate: hasUsage && cacheReported && (usage.inputTokens + usage.cacheReadTokens) > 0
        ? usage.cacheReadTokens / (usage.inputTokens + usage.cacheReadTokens)
        : null,
      toolCalls,
      toolFailures,
      activeDurationMs,
      userWaitMs,
      wallClockMs: firstTime != null && lastTime != null ? Math.max(0, lastTime - firstTime) : null,
      contextPressure: typeof contextPressure === 'number' ? contextPressure : null,
      // 上下文成本：峰值贴近 compaction 阈值说明上下文一直顶在上限跑
      contextWindow: contextWindow ?? null,
      maxOutputTokens: maxOutputTokens ?? null,
      contextSteps: contextSteps > 0 ? contextSteps : null,
      peakContextTokens: contextSteps > 0 ? peakContextTokens : null,
      avgContextTokens: contextSteps > 0 ? Math.round((usage.inputTokens + usage.cacheReadTokens) / contextSteps) : null,
      // 超过本工作区预算（窗口 20% / kit / 本机设置）的步数：与设置联动，口径随预算变
      contextBudgetTokens: budgetTokens > 0 ? budgetTokens : null,
      contextOverBudgetSteps: budgetTokens > 0 ? overBudgetSteps : null,
      // 读重复（只收数字，不落路径/内容）：判断「同一段反复读」是否稳定复现
      readDup: (() => {
        try {
          const r = readDupStats(events);
          if (!r.calls) return null;
          return {
            calls: r.calls,
            chars: r.chars,
            dupCalls: r.dupCalls,
            dupChars: r.dupChars,
            rate: Number(r.dupRate.toFixed(3)),
            byKind: Object.fromEntries(Object.entries(r.byKind).map(([k, v]) => [k, {
              calls: v.calls, chars: v.chars, dupCalls: v.dupCalls, dupChars: v.dupChars,
            }])),
          };
        } catch { return null; }
      })(),
    };
    rows.push({ id, firstTime, hasUsage, agent });
  }

  // 标签在全部会话跑完后确定：主绑定窗口内无活动（旧会话/被裁掉）时，把窗口内最早
  // 开始的非子代理会话认作 PM，否则真正的任务会话会一直显示成「子会话」。
  const pmId = pickPmSessionId({ primaryId, rows, catalogIds: new Set(catalog.keys()) });
  for (const row of rows) {
    row.agent.label = sessionLabel(row.id, pmId, catalog, currentId);
    if (!row.hasUsage) notes.push(`${row.agent.label} 未返回 usage`);
    agents.push(row.agent);
  }

  // 面板按实际启动顺序展示：会话在任务窗口内的首个事件时间；PM 固定最前。
  // 原先按 label 字母序会把 SA 影响面、BA、SA 方案设计等阶段打乱。
  const firstAt = new Map(rows.map((row) => [row.agent, row.firstTime]));
  agents.sort((a, b) => {
    if (a.label === 'PM' || b.label === 'PM') {
      if (a.label === b.label) return 0;
      return a.label === 'PM' ? -1 : 1;
    }
    const at = Number.isFinite(firstAt.get(a)) ? firstAt.get(a) : Number.POSITIVE_INFINITY;
    const bt = Number.isFinite(firstAt.get(b)) ? firstAt.get(b) : Number.POSITIVE_INFINITY;
    if (at !== bt) return at - bt;
    return a.label.localeCompare(b.label);
  });
  const anyUsage = agents.some((a) => a.inputTokens != null);
  const missing = idList.length - snapshots.size;
  // 零 usage = 空壳：快照不携带任何运行信息，此前仍写 'partial' + 一列 null，看起来像
  // 「任务没干活」。实测（2026-12-01 Windows 归档）采集时取不到 sessionQuery，只能退回
  // 当前会话：两条 notes + token 全 0，却没人能直接看出是采集失败。改为 unavailable 并
  // 给出可执行说明，面板据此显示「未采集」而不是假的运行数据。
  if (!anyUsage) {
    const fellBack = notes.some((n) => n.includes('回退当前会话'));
    notes.push(fellBack
      ? '本机读不到绑定的会话（可能在其他机器或已被清理）：请到 PM 会话所在机器重跑 `/hk-archive` 生成指标'
      : '会话没有返回 usage（可能极短或统计未上报）：该快照不含运行数据');
  }
  const coverage = snapshots.size === 0 || !anyUsage ? 'unavailable' : (missing > 0 || notes.length > 0 ? 'partial' : 'complete');
  const totals = totalOf(agents);
  totals.wallClockSpanMs = spanStart != null && spanEnd != null ? Math.max(0, spanEnd - spanStart) : null;
  // 压缩阈值按「主会话（PM）」的路由估算：子代理可能跑在别的模型上，不能混算。
  const routeAgent = agents.find((a) => a.label === 'PM' && a.contextWindow) ?? agents.find((a) => a.contextWindow) ?? null;
  const compaction = routeAgent ? effectiveCompactionThreshold({
    contextWindow: routeAgent.contextWindow,
    maxOutputTokens: routeAgent.maxOutputTokens,
  }) : null;
  if (compaction) {
    totals.route = {
      provider: routeAgent.provider,
      model: routeAgent.model,
      modelName: routeAgent.modelName ?? routeAgent.model ?? null,
      contextWindow: routeAgent.contextWindow,
      maxOutputTokens: routeAgent.maxOutputTokens,
      compactionThreshold: compaction.threshold,
      compactionByRatio: compaction.byRatio,
      compactionByReserve: compaction.byReserve,
      thresholdRatio: compaction.thresholdRatio,
      headroomTokens: compaction.headroomTokens,
    };
  }
  // 记忆指标（资产态）：成本 = 通用法则 + 路由表注入的字符；产出 = 被引用/新增的条目。
  // 读过哪些条目从会话事件里认（路径必须落在 .harness/memory/entries/），只记文件名，不记内容。
  const windowEvents = eventsInTaskWindow([...snapshots.values()].flatMap((snap) => snap.events ?? []), windowStart);
  const reads = memoryReadsIn(windowEvents, ws);
  const loggedReads = logMemoryReads(ws, reads);
  const asset = readMemoryStats(ws);
  const added = entriesWithSourceTask(ws, task);
  const handoffRefs = new Set();
  for (const rel of [`deliverables/${task}/handoff.md`, `deliverables/_archive/${task}/handoff.md`]) {
    try {
      const text = fs.readFileSync(path.join(harnessDir(ws), rel), 'utf8');
      for (const m of text.matchAll(/entries\/([^)\s]+\.md)/g)) handoffRefs.add(m[1]);
    } catch { /* 没有 handoff 就跳过 */ }
  }
  const memory = {
    entriesReferenced: new Set([...reads.map((r) => r.file), ...handoffRefs]).size,
    entriesAdded: added.length,
    reads: reads.length,
    readsRecorded: loggedReads,
    // 「注入成本」= 每次任务必读的 通用法则 + 路由表；分域视图按需读，不计入基线。
    injectedChars: (asset.rules?.chars ?? 0) + (asset.index?.chars ?? 0),
    hot: asset.entries.hot,
    cold: asset.entries.cold,
    pinned: asset.entries.pinned,
    zeroUse30d: asset.use.zeroUse30d,
    quotaOver: Object.entries(asset.quotaUsage ?? {}).filter(([, v]) => v.hot > v.quota).map(([scope]) => scope),
  };
  return {
    schemaVersion: 2,
    generatedAt,
    coverage,
    window: taskWindow,
    agents,
    totals,
    memory,
    // 面板诊断用：阈值改在哪个文件、本任务最近一次 HK 压缩的结果
    compaction: readCompactionRecord(ws, task),
    // 本工作区的压缩预算（与 DSH 全局阈值对比用）
    context: contextOf(kit, totals.route ?? null, ctxSettings),
    notes: [...new Set(notes)].slice(0, 12),
  };
}

function totalOf(agents) {
  const sum = (key) => agents.reduce((n, a) => n + (typeof a[key] === 'number' ? a[key] : 0), 0);
  const inputTokens = sum('inputTokens');
  const cacheReadTokens = sum('cacheReadTokens');
  const cacheReported = agents.some((a) => a.cacheReported === true);
  const contextSteps = sum('contextSteps');
  const peaks = agents.map((a) => a.peakContextTokens).filter((x) => typeof x === 'number');
  return {
    agents: agents.length,
    turns: sum('turns'),
    steps: sum('steps'),
    inputTokens,
    outputTokens: sum('outputTokens'),
    cacheReadTokens,
    cacheWriteTokens: sum('cacheWriteTokens'),
    reasoningTokens: sum('reasoningTokens'),
    totalTokens: sum('totalTokens'),
    uncachedInputTokens: sum('uncachedInputTokens'),
    cacheReported,
    cacheHitRate: cacheReported && (inputTokens + cacheReadTokens) > 0
      ? cacheReadTokens / (inputTokens + cacheReadTokens)
      : null,
    toolCalls: sum('toolCalls'),
    toolFailures: sum('toolFailures'),
    activeDurationMs: sum('activeDurationMs'),
    userWaitMs: sum('userWaitMs'),
    wallClockMs: sum('wallClockMs'),
    // 上下文成本合计：平均按步加权（不能对平均值再平均），峰值取最大。
    contextSteps,
    peakContextTokens: peaks.length > 0 ? Math.max(...peaks) : null,
    avgContextTokens: contextSteps > 0 ? Math.round((inputTokens + cacheReadTokens) / contextSteps) : null,
    contextOverBudgetSteps: sum('contextOverBudgetSteps'),
    // 面板参照系：取 PM 会话的预算（多模型时各 agent 预算可能不同），没有则取最大值
    contextBudgetTokens: (agents.find((a) => a.label === 'PM' && typeof a.contextBudgetTokens === 'number')?.contextBudgetTokens)
      ?? (agents.map((a) => a.contextBudgetTokens).filter((x) => typeof x === 'number').sort((a, b) => b - a)[0] ?? null),
  };
}

function contextOf(kit, route, settings) {
  return {
    autoCompact: autoCompactEnabled(kit, settings),
    turnStartCompact: settings?.turnStartCompact === true,
    budget: readContextBudget(kit, route?.contextWindow ?? null, settings),
  };
}

/** 读取任务最新一轮归档统计（历史任务在会话不可读时的兜底）。 */
export function readLatestTaskMetrics(ws, task) {
  const dir = path.join(harnessDir(ws), 'deliverables', '_archive', task, 'metrics');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => /^R\d+\.json$/.test(f))
    .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  for (const name of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch { /* 跳过坏快照 */ }
  }
  return null;
}

/** 归档时写 metrics/<R>.json；已存在则保留（同一轮只写一次）。 */
export function writeTaskMetrics(ws, task, tag, metrics) {
  const dir = path.join(harnessDir(ws), 'deliverables', '_archive', task, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${tag}.json`);
  if (fs.existsSync(file)) return { file, skipped: true };
  // 归档快照会随资产仓库跨机共享：剥掉本机 profile 绝对路径。
  const { profile, ...portable } = metrics ?? {};
  void profile;
  const payload = { ...portable, task, round: tag };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return { file, skipped: false };
}
