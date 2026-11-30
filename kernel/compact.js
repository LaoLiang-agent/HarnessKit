// HK 专属上下文压缩：覆盖 PM 会话 + 它派生的所有 Worker 会话。
//
// 为什么不改 DSH 全局配置：compaction-basic 是 host 级单例，thresholdRatio 写在
// profile 的 cordis.patch.yml 里，一改就是本机所有会话（含非 HK 的普通对话），
// 而且必须重启 DSH。这里改用「按会话」的 ctx.compaction.compactNow：
// 只对本插件任务及其子代理的会话、只在会话空闲（轮次间隙）时折叠历史，
// 其他会话完全不受影响，也不需要重启。
//
// 归属判定：PM 会话来自任务绑定；Worker 会话按 session.header.parentSession
// 逐级上溯，能走到某个任务绑定的会话就归该任务。子代理跑完一轮就空闲，
// 所以每个 Worker 在轮次之间都会被检查一次。
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, localStatePath, readKit } from './paths.js';
import { readTaskSessions } from './bindings.js';
import { activeTasks } from './state.js';

/** 默认预算：窗口的 20%（34 个近期任务实测的最优区间：15–25 万 / 1M 窗口）。 */
export const DEFAULT_BUDGET_RATIO = 0.2;
/** 窗口未知时的兜底预算（tokens）。 */
export const DEFAULT_CONTEXT_BUDGET = 200_000;
/** 同一会话两次尝试的最小间隔：压缩要调一次模型，失败也不刷屏。 */
export const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
/** 单轮扫描最多压缩几个会话：避免一个 tick 里同时打出多次摘要请求。 */
export const MAX_PER_TICK = 2;

const RECORD_FILE = 'context-compact.json';
/** 每个任务保留的压缩历史条数（本机文件，用于面板展示压缩次数/累计折叠）。 */
const HISTORY_MAX = 20;
/** 工作区级设置文件：.harness/local/context.json（本机、随工作区、git 忽略）。 */
const SETTINGS_FILE = 'context.json';

/** 读工作区级压缩设置（坏文件按空处理）。 */
export function readContextSettings(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(localStatePath(ws, SETTINGS_FILE), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

/** 合并写入工作区级压缩设置，返回写入后的完整设置。 */
export function writeContextSettings(ws, patch = {}) {
  const next = { ...readContextSettings(ws) };
  if (patch.autoCompact !== undefined) {
    if (typeof patch.autoCompact !== 'boolean') throw new Error('autoCompact 必须是布尔值');
    next.autoCompact = patch.autoCompact;
  }
  if (patch.turnStartCompact !== undefined) {
    if (typeof patch.turnStartCompact !== 'boolean') throw new Error('turnStartCompact 必须是布尔值');
    next.turnStartCompact = patch.turnStartCompact;
  }
  if (patch.budget !== undefined) {
    const raw = patch.budget;
    const ok = raw === 0
      || (typeof raw === 'string' && /^\d+(?:\.\d+)?\s*%$/.test(raw.trim()))
      || (Number.isFinite(Number(raw)) && Number(raw) > 0);
    if (!ok) throw new Error('budget 应为正整数 token 或百分比字符串（如 "20%"），0 表示关闭');
    next.budget = typeof raw === 'string' ? raw.trim() : Number(raw);
  }
  const file = localStatePath(ws, SETTINGS_FILE);
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** 自动压缩是否启用：用户级设置 > kit.json > 缺省开。 */
export function autoCompactEnabled(kit, settings) {
  const local = settings?.autoCompact;
  const team = kit?.autoCompact;
  const enabled = local !== undefined ? local : (team !== undefined ? team : true);
  if (enabled === false) return false;
  return readContextBudget(kit, null, settings) !== 0;
}

/**
 * 解析上下文预算。优先级：工作区设置 budget > kit.contextBudget > 窗口 20% > 20 万。
 * 取值可以是绝对 token（200000）、百分比字符串（"20%"）或 0（关闭）。
 * @param {object|null} kit
 * @param {number|null} contextWindow 该会话的路由窗口（未知传 null）
 * @param {object|null} settings 工作区级设置（.harness/local/context.json）
 */
export function readContextBudget(kit, contextWindow = null, settings = null) {
  const win = Number(contextWindow);
  const raw = settings?.budget !== undefined ? settings.budget : kit?.contextBudget;
  if (raw === 0) return 0;
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*%$/);
    if (m && Number.isFinite(win) && win > 0) return Math.round(win * Number(m[1]) / 100);
  }
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  return Number.isFinite(win) && win > 0 ? Math.round(win * DEFAULT_BUDGET_RATIO) : DEFAULT_CONTEXT_BUDGET;
}

/** 读取某任务最近一次 HK 压缩记录（面板展示用；无记录返回 null）。 */
export function readCompactionRecord(ws, task) {
  try {
    const data = JSON.parse(fs.readFileSync(localStatePath(ws, RECORD_FILE), 'utf8'));
    const entry = data && typeof data === 'object' ? data[task] : null;
    return entry && typeof entry === 'object' ? entry : null;
  } catch { return null; }
}

/**
 * 记下「最近一次压缩检查」的原因与数字（本机、不入库、不含消息正文/会话 id）。
 * 压缩失败此前是静默的（2026-11-30 实测：任务跑完 0 次压缩，没人发现），
 * 这里让「检查过但没压」可观测：/hk-doctor 与面板读取 lastAttempt。
 */
export function recordCompactionAttempt(ws, task, attempt) {
  if (!ws || !task) return;
  try {
    const file = localStatePath(ws, RECORD_FILE);
    let data = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch { /* 坏文件按空处理 */ }
    const prev = data[task] && typeof data[task] === 'object' ? data[task] : {};
    data[task] = {
      ...prev,
      lastAttempt: {
        kind: attempt.kind,
        reason: attempt.reason,
        ...(Number.isFinite(attempt.before) ? { before: attempt.before } : {}),
        ...(Number.isFinite(attempt.budget) ? { budget: attempt.budget } : {}),
        ...(Number.isFinite(attempt.folded) ? { folded: attempt.folded } : {}),
        at: new Date().toISOString(),
      },
    };
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch { /* 记录失败不影响压缩本身 */ }
}

/** 由会话 id 反查任务名（只认本工作区 sessions.json 的绑定；查不到不记）。 */
function taskOfSession(ws, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  try {
    for (const [task, v] of Object.entries(readTaskSessions(ws) ?? {})) {
      if (v?.sessionId === sessionId) return task;
    }
  } catch { /* 读不到绑定就不记 */ }
  return null;
}

/** 看板里仍在跑（PENDING/IN_PROGRESS/AWAITING_ARCHIVE）的任务：legacy + 成员分片。 */
function runningTasks(ws) {
  const out = new Set();
  const dir = path.join(harnessDir(ws), 'tasks');
  const files = [path.join(dir, 'board.md')];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const shard = path.join(dir, e.name, 'board.md');
      if (fs.existsSync(shard)) files.push(shard);
    }
  } catch { /* 无 tasks 目录 */ }
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\|\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s*\|\s*([^|]+?)\s*\|/);
      if (!m) continue;
      const status = m[2].trim().toUpperCase();
      if (status === 'PENDING' || status === 'IN_PROGRESS' || status === 'AWAITING_ARCHIVE') out.add(m[1]);
    }
  }
  return out;
}

/**
 * 解析可用的 Agent：`agent/pre-step` 的契约只保证 `{ id }`（类型声明就是
 * `interface Agent { readonly id: SessionId }`），会话必须从事先注册的 Agent 取。
 * 直接拿 payload.agent 调压缩会读不到 `.session`，整条轮首压缩就是死代码
 * （2026-11-30 实测：PM 上下文 406K / 预算 209K，仍未压缩一次）。
 */
export function resolveLiveAgent(ctx, agent) {
  if (agent?.session) return agent;
  const id = agent?.id;
  if (typeof id !== 'string' || id === '') return null;
  const live = ctx?.get?.('agents')?.get?.(id);
  return live?.session ? live : null;
}

function writeCompactionRecord(ws, task, entry) {
  try {
    const file = localStatePath(ws, RECORD_FILE);
    let data = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch { /* 坏文件按空处理 */ }
    const prev = data[task] && typeof data[task] === 'object' ? data[task] : {};
    const history = Array.isArray(prev.history) ? prev.history.slice(-(HISTORY_MAX - 1)) : [];
    history.push(entry);
    const count = (Number(prev.count) || 0) + 1;
    const totalFolded = (Number(prev.totalFolded) || 0) + (Number(entry.folded) || 0);
    // 顶层字段保持「最近一次」，便于旧版本读取；history/count/totalFolded 是新增口径。
    // lastAttempt 是独立的检查记录（可能晚于最近一次成功压缩），不能被覆盖掉。
    data[task] = {
      ...(prev.lastAttempt === undefined ? {} : { lastAttempt: prev.lastAttempt }),
      ...entry,
      count,
      totalFolded,
      history,
    };
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch { /* 记录失败不影响压缩本身 */ }
}

/**
 * 归集「属于 HK 任务」的在线会话：绑定会话本身，加上 parentSession 能上溯到它的子代理会话。
 * @returns {Map<string, {agent: object, ws: string, task: string, root: boolean}>}
 */
export function collectOwnedAgents(agents, bound) {
  const list = typeof agents?.list === 'function' ? agents.list() : [];
  const owned = new Map();
  for (const a of list) {
    const id = a?.session?.id;
    if (typeof id !== 'string') continue;
    const hit = bound.get(id);
    if (hit) owned.set(id, { agent: a, ws: hit.ws, task: hit.task, root: true });
  }
  // 逐级下传：新加入的会话可能又是别人的父会话（子代理再派生）
  for (let guard = 0; guard < 8; guard += 1) {
    let changed = false;
    for (const a of list) {
      const id = a?.session?.id;
      if (typeof id !== 'string' || owned.has(id)) continue;
      const parent = a?.session?.header?.parentSession;
      const hit = parent ? owned.get(parent) : null;
      if (!hit) continue;
      owned.set(id, { agent: a, ws: hit.ws, task: hit.task, root: false });
      changed = true;
    }
    if (!changed) break;
  }
  return owned;
}

/**
 * 扫一遍所有已初始化工作区，对「属于活动任务 + 空闲 + 超预算」的会话压缩一次。
 * services 全部按可选读取：非 web 组成下静默跳过。
 * @returns {Promise<Array<{ws:string,task:string,at:string,before:number,folded:number,root:boolean}>>}
 */
export async function compactIdleSessions({
  ctx, registry, logger, now = Date.now(), attempts = new Map(), maxPerTick = MAX_PER_TICK,
} = {}) {
  const agents = ctx?.get?.('agents');
  const compaction = ctx?.get?.('compaction');
  const meter = ctx?.get?.('tokenMeter');
  if (!agents || !compaction || !meter || !registry) return [];
  const done = [];
  for (const w of registry.list()) {
    if (done.length >= maxPerTick) break;
    const ws = w?.path;
    if (!ws || !fs.existsSync(path.join(harnessDir(ws), 'kit.json'))) continue;
    let kit = null;
    try { kit = readKit(ws); } catch { continue; }
    const settings = readContextSettings(ws);
    if (!autoCompactEnabled(kit, settings)) continue;
    const bindings = readTaskSessions(ws);
    const bound = new Map();
    for (const task of activeTasks(ws)) {
      const sessionId = bindings?.[task]?.sessionId;
      if (typeof sessionId === 'string' && sessionId) bound.set(sessionId, { ws, task });
    }
    if (bound.size === 0) continue;
    const owned = collectOwnedAgents(agents, bound);
    // 绑定在、会话却不在线（Agent 被回收/GUI 已关闭）：空闲压缩永远轮不到它，
    // 之前是纯静默。只对看板里仍在跑的任务留痕，避免给 DONE 任务刷记录。
    if (typeof agents.get === 'function') {
      const running = runningTasks(ws);
      for (const [sessionId, hit] of bound) {
        if (agents.get(sessionId) || !running.has(hit.task)) continue;
        const key = `${ws}|${hit.task}|agent-offline`;
        if (now - (attempts.get(key) ?? 0) < RETRY_COOLDOWN_MS) continue;
        attempts.set(key, now);
        recordCompactionAttempt(ws, hit.task, { kind: 'idle', reason: 'agent-offline' });
      }
    }
    for (const [sessionId, owner] of owned) {
      if (done.length >= maxPerTick) break;
      const key = `${ws}|${owner.task}|${sessionId}`;
      if (now - (attempts.get(key) ?? 0) < RETRY_COOLDOWN_MS) continue;
      let pressure = null;
      try { pressure = meter.contextPressure(owner.agent.session); } catch { continue; }
      const before = Number(pressure?.pressureTokens);
      if (!Number.isFinite(before)) continue;
      const budget = readContextBudget(kit, Number(pressure?.contextWindow), settings);
      if (!budget || before <= budget) continue;
      attempts.set(key, now);
      let result = null;
      try {
        result = await compaction.compactNow(owner.agent, new AbortController().signal);
        if (result === null) {
          // 没有可安全折叠的区间（历史太短/已压过）：记下来，避免「0 次压缩」无声
          recordCompactionAttempt(ws, owner.task, { kind: 'idle', reason: 'no-range', before, budget });
          continue;
        }
      } catch (cause) {
        const message = String(cause?.message ?? cause);
        // 轮次进行中（agent 非空闲）：compactNow 不允许时，退回「上一轮之前」的区间直接
        // compactRegion——和轮首压缩同一条路径，不要求空闲。否则长时间在轮内的会话
        // 永远等不到窗口（2026-11-30 实测：PM 4 小时 0 次压缩）。
        const busy = /already has active work|busy|idle/i.test(message);
        const range = busy && typeof compaction.compactRegion === 'function'
          ? selectTurnStartRange(owner.agent.session)
          : null;
        if (range === null) {
          recordCompactionAttempt(ws, owner.task, { kind: 'idle', reason: busy ? 'busy' : 'error', before, budget });
          if (!busy) logger?.warn?.(`harness-kit 上下文压缩失败：${owner.task} → ${message}`);
          continue;
        }
        try {
          result = await compaction.compactRegion(range.start, range.end, owner.agent, new AbortController().signal);
        } catch (fallbackCause) {
          recordCompactionAttempt(ws, owner.task, { kind: 'idle', reason: 'busy', before, budget });
          logger?.warn?.(`harness-kit 上下文压缩（忙时区间）失败：${owner.task} → ${fallbackCause?.message ?? fallbackCause}`);
          continue;
        }
        if (result === null) {
          recordCompactionAttempt(ws, owner.task, { kind: 'idle', reason: 'busy', before, budget });
          continue;
        }
      }
      const entry = {
        at: new Date(now).toISOString(),
        before,
        folded: Number(result.shadowedTokenCount) || 0,
        root: owner.root,
      };
      writeCompactionRecord(ws, owner.task, entry);
      recordCompactionAttempt(ws, owner.task, {
        kind: 'idle', reason: 'compacted', before, budget, folded: entry.folded,
      });
      done.push({ ws, task: owner.task, ...entry });
      logger?.info?.(`harness-kit 上下文压缩：${owner.task}${owner.root ? '' : '（Worker 会话）'} 折叠 ${entry.folded} tokens（压缩前 ${before}，预算 ${budget}）`);
    }
  }
  return done;
}

/**
 * 选「当前轮之前」的 surface 区间，用于轮首压缩。
 * 以最后一个 turn/start 的 seq 为界：seq 更小的节点属于已完成的轮。
 * 压缩检查点（summary）的 seq 很新但位置在前，因此会被自然排除在候选之外。
 * @returns {{start:number,end:number}|null}
 */
export function selectTurnStartRange(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length < 4) return null;
  let lastTurnStart = -Infinity;
  const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : [];
  for (const e of events) {
    if (e?.type !== 'turn/start') continue;
    const seq = Number(e.seq);
    if (Number.isFinite(seq) && seq > lastTurnStart) lastTurnStart = seq;
  }
  if (!Number.isFinite(lastTurnStart)) return null;
  const candidates = nodes.filter((seq) => Number(seq) < lastTurnStart);
  if (candidates.length < 4) return null;
  const start = candidates[0];
  const end = candidates[candidates.length - 1];
  return start === end ? null : { start, end };
}

/**
 * 轮首压缩：父会话刚派活、子会话还没跑第一步时，把上一轮之前的历史折叠掉。
 * 这是空闲看门狗的唯一补充——`compactNow` 要求 agent 空闲，这里 agent 正在起轮，
 * 只能用 `compactRegion` 自己选区间。任何失败都吞掉，绝不阻塞本轮。
 * 默认关闭：工作区设置 `{ "turnStartCompact": true }` 才启用。
 * `agent` 允许只带 id（`agent/pre-step` 的契约就是如此），内部会从 agents 注册表解析。
 */
export async function compactAtTurnStart({ ctx, agent, logger, ws } = {}) {
  let dir = typeof ws === 'string' && ws !== '' ? ws : null;
  let task = null;
  const note = (reason, extra = {}) => recordCompactionAttempt(dir, task, { kind: 'turn-start', reason, ...extra });
  try {
    // 关键：payload.agent 的契约只有 { id }，必须换成注册表里的完整 Agent，
    // 否则读不到 session（曾经因此整条路径静默失效）。
    const live = resolveLiveAgent(ctx, agent);
    const session = live?.session;
    if (!session) return null;
    dir = dir ?? (typeof session.header?.cwd === 'string' ? session.header.cwd : null);
    if (!dir || !fs.existsSync(path.join(harnessDir(dir), 'kit.json'))) return null;
    task = taskOfSession(dir, session.id);
    const settings = readContextSettings(dir);
    if (settings.turnStartCompact !== true) return null;
    const kit = readKit(dir);
    if (!autoCompactEnabled(kit, settings)) { note('auto-off'); return null; }
    const compaction = ctx?.get?.('compaction');
    const meter = ctx?.get?.('tokenMeter');
    if (!compaction || !meter) { note('service-missing'); return null; }
    let pressure = null;
    try { pressure = meter.contextPressure(session); } catch { note('pressure-error'); return null; }
    const before = Number(pressure?.pressureTokens);
    if (!Number.isFinite(before)) { note('no-pressure'); return null; }
    const budget = readContextBudget(kit, Number(pressure?.contextWindow), settings);
    if (!budget || before <= budget) { note('below-budget', { before, budget }); return null; }
    const range = selectTurnStartRange(session);
    if (!range) { note('no-range', { before, budget }); return null; }
    const result = await compaction.compactRegion(range.start, range.end, live, new AbortController().signal);
    const folded = Number(result?.shadowedTokenCount) || 0;
    note('compacted', { before, budget, folded });
    logger?.info?.(`harness-kit 轮首压缩：折叠 ${folded} tokens（压缩前 ${before}，预算 ${budget}）`);
    return result ?? null;
  } catch (cause) {
    note('error');
    logger?.warn?.(`harness-kit 轮首压缩跳过：${cause?.message ?? cause}`);
    return null;
  }
}
