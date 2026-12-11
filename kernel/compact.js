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
import { createHash } from 'node:crypto';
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
/** 30s 巡检心跳：证明空闲压缩的定时器在跑、它看到了几个绑定/在线/超预算会话。 */
const TICK_FILE = 'compact-tick.json';
/** 记录文件里最多保留多少条（每个 Worker 会话都会留一条 session:<指纹> 检查记录）。 */
const ATTEMPT_MAX = 300;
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
 *
 * 关键：**不要求任务绑定**。sessions.json 的任务↔会话绑定不一定早于第一次检查
 * （Worker 会话从来不绑定），旧版在这里 `if (!task) return` 直接丢弃记录——
 * 于是「检查过」和「钩子没跑」在文件里长得一模一样（2026-12-03 事故）。
 * 没有任务名时用会话指纹做键（`session:<6 位 sha256>`），不落原始会话 id。
 */
export function recordCompactionAttempt(ws, task, attempt) {
  if (!ws) return;
  const key = attemptKey(task, attempt?.sessionId);
  if (!key) return;
  try {
    const file = localStatePath(ws, RECORD_FILE);
    let data = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch { /* 坏文件按空处理 */ }
    const prev = data[key] && typeof data[key] === 'object' ? data[key] : {};
    data[key] = {
      ...prev,
      lastAttempt: {
        kind: attempt.kind,
        reason: attempt.reason,
        ...(typeof attempt.task === 'string' && attempt.task !== '' ? { task: attempt.task } : {}),
        ...(Number.isFinite(attempt.before) ? { before: attempt.before } : {}),
        ...(Number.isFinite(attempt.budget) ? { budget: attempt.budget } : {}),
        ...(Number.isFinite(attempt.folded) ? { folded: attempt.folded } : {}),
        ...(typeof attempt.error === 'string' && attempt.error !== '' ? { error: attempt.error } : {}),
        ...(attempt.services && typeof attempt.services === 'object'
          ? { services: Object.fromEntries(Object.entries(attempt.services).map(([k, v]) => [k, Boolean(v)])) }
          : {}),
        ...(attempt.serviceSource && typeof attempt.serviceSource === 'object'
          ? { serviceSource: Object.fromEntries(Object.entries(attempt.serviceSource).filter(([, v]) => typeof v === 'string')) }
          : {}),
        at: new Date().toISOString(),
      },
    };
    pruneAttempts(data, key);
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch { /* 记录失败不影响压缩本身 */ }
}

/** 记录键：优先任务名；没有任务绑定时退回会话指纹。 */
export function attemptKey(task, sessionId) {
  if (typeof task === 'string' && task !== '') return task;
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (id === '') return null;
  try {
    return `session:${createHash('sha256').update(id).digest('hex').slice(0, 6)}`;
  } catch { return null; }
}

/** 只保留最近 ATTEMPT_MAX 条，防止长期运行把本机记录文件堆成几 MB。 */
function pruneAttempts(data, keep) {
  const keys = Object.keys(data);
  if (keys.length <= ATTEMPT_MAX) return;
  const stamp = (k) => String(data[k]?.lastAttempt?.at ?? data[k]?.at ?? '');
  keys.sort((a, b) => stamp(a).localeCompare(stamp(b)));
  for (const k of keys.slice(0, keys.length - ATTEMPT_MAX)) {
    if (k !== keep) delete data[k];
  }
}

/**
 * 全工作区「最近一次压缩检查」——不认任务绑定，取 lastAttempt.at 最新的一条。
 * /hk-doctor 用它兜底：没有任务名的记录（session:<指纹>）也要能被看到。
 * @returns {{key:string, at:string, attempt:object}|null}
 */
export function latestCompactionAttempt(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(localStatePath(ws, RECORD_FILE), 'utf8'));
    let best = null;
    for (const [key, entry] of Object.entries(data && typeof data === 'object' ? data : {})) {
      const attempt = entry && typeof entry === 'object' ? entry.lastAttempt : null;
      if (!attempt || typeof attempt !== 'object') continue;
      const at = typeof attempt.at === 'string' ? attempt.at : '';
      if (!best || at.localeCompare(best.at) > 0) best = { key, at, attempt };
    }
    return best;
  } catch { return null; }
}

/** 心跳最长静默：计数器没变化时也要至少这么久写一次，用来证明定时器还活着。 */
const TICK_HEARTBEAT_MS = 5 * 60 * 1000;

/**
 * 写一次巡检心跳（只有数字，没有会话 id / 消息正文）。
 * 没变化时不每次都落盘：巡检本身 0.25ms，但磁盘写入在 Windows + 杀软下会被放大，
 * 因此「计数不变且上次写入 <5 分钟」直接跳过，空闲工作区从 2880 次/天降到 ~288 次/天。
 */
export function recordCompactionTick(ws, summary) {
  if (!ws) return;
  const file = localStatePath(ws, TICK_FILE);
  const next = { at: new Date().toISOString(), ...summary };
  try {
    const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    const same = JSON.stringify({ ...prev, at: null }) === JSON.stringify({ ...next, at: null });
    const age = Date.now() - Date.parse(String(prev?.at));
    if (same && Number.isFinite(age) && age < TICK_HEARTBEAT_MS) return;
  } catch { /* 没有文件或坏文件：直接写 */ }
  try {
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch { /* 记录失败不影响压缩本身 */ }
}

/** 读 30s 巡检心跳（面板/体检展示用；没有文件返回 null）。 */
export function readCompactionTick(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(localStatePath(ws, TICK_FILE), 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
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

/**
 * 取压缩 / 计量服务：**先看会话自己的上下文**，再退回插件根上下文。
 *
 * 为什么：`compaction` 的实现是「按上下文加载一个」（服务契约原文），在插件根上下文
 * `ctx.get('compaction')` 可能取不到——2026-12-09 巡检心跳一直是
 * `{"services":false}`，而 DSH 全局压缩事件自 11-24 起再没出现过，两者的共同解释
 * 就是这条服务在根上下文不可见。Agent 带 `ctx`（agentPresets.serviceFor 的契约就是
 * `{ ctx: Context }`），从那里取才是会话真正的可见范围。
 * @returns {{agents:object|null, sessions:object|null, compaction:object|null, meter:object|null}}
 */
export function resolveServices(ctx, agent) {
  const fromAgent = agent?.ctx && typeof agent.ctx === 'object' ? agent.ctx : null;
  // 预设作用域优先：DSH 的 standard 预设把 compaction / toolResultPruner 放在
  // `isolate: { compaction: true }` 的组里（见 dsh-web-app/presets/standard.patch.yml），
  // 隔离后的实例只有预设内的消费者可见——根插件 `ctx.get('compaction')` 永远是 undefined。
  // agentPresets.serviceFor 就是为这种隔离服务准备的解析入口。
  const presets = (() => {
    try { return ctx?.get?.('agentPresets') ?? null; } catch { return null; }
  })();
  const viaPreset = (name) => {
    if (!fromAgent || typeof presets?.serviceFor !== 'function') return null;
    try { return presets.serviceFor(agent, name) ?? null; } catch { return null; }
  };
  const pick = (name) => {
    for (const [scope, label] of [[fromAgent, 'agent'], [ctx, 'root']]) {
      if (!scope || typeof scope !== 'object') continue;
      try {
        const hit = typeof scope.get === 'function' ? scope.get(name) : scope[name];
        if (hit) return { value: hit, source: label };
      } catch { /* 取不到就试下一个作用域 */ }
    }
    return { value: null, source: null };
  };
  const scoped = (name) => {
    const fromPreset = viaPreset(name);
    return fromPreset ? { value: fromPreset, source: 'preset' } : pick(name);
  };
  const agents = pick('agents');
  const sessions = pick('sessions');
  const compaction = scoped('compaction');
  const meter = scoped('tokenMeter');
  return {
    agents: agents.value,
    sessions: sessions.value,
    compaction: compaction.value,
    meter: meter.value,
    // 服务是从哪一级拿到的（preset / agent / root）；诊断用，不含路径与内容
    source: { compaction: compaction.source, meter: meter.source },
  };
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
 * 当前 surface 的实测压力（tokens），取不到返回 null。
 *
 * `contextPressure` 读的是**上一次请求**的用量：压缩完成到下一次请求之间它仍是旧的高值。
 * 2026-12-10 R5 实测：09:14 压完 222K → 75K，09:24（冷却一到）守卫仍看到 222K，又调了一次
 * `compactNow`，可折叠的只剩上一份摘要本身（folded 3,393 ≈ 13,000 字符的摘要）——摘要再摘要。
 * `measure()` 按当前 surface 现算，才是「下一次请求会花多少」。
 */
export function surfacePressureTokens(meter, session) {
  if (typeof meter?.measure !== 'function') return null;
  try {
    const total = Number(meter.measure(session)?.totalTokens);
    return Number.isFinite(total) ? total : null;
  } catch { return null; }
}

/**
 * 会话里最后一条 assistant 消息的 seq（没有则 0）。
 * 用于判断「上次压缩之后有没有新的产出」：没有就不该再压——那只会把摘要再摘一遍。
 */
export function lastAssistantSeq(session) {
  const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : [];
  let last = 0;
  for (const e of events) {
    if (e?.type !== 'assistant/message') continue;
    const seq = Number(e?.seq);
    if (Number.isFinite(seq) && seq > last) last = seq;
  }
  return last;
}

/**
 * 扫一遍所有已初始化工作区，对「属于活动任务 + 空闲 + 超预算」的会话压缩一次。
 * services 全部按可选读取：非 web 组成下静默跳过。
 * @param {Map<string, number>} [lastCompacted] 每个会话上次压缩时的「最后 assistant seq」。
 *   跨轮保存在调用方（panel 的定时器）里；跨进程重启丢失也无妨，实测压力仍能兜住。
 * @returns {Promise<Array<{ws:string,task:string,at:string,before:number,folded:number,root:boolean}>>}
 */
export async function compactIdleSessions({
  ctx, registry, logger, now = Date.now(), attempts = new Map(), maxPerTick = MAX_PER_TICK,
  lastCompacted = new Map(),
} = {}) {
  const agents = ctx?.get?.('agents');
  const sessionsSvc = ctx?.get?.('sessions');
  const rootCompaction = ctx?.get?.('compaction') ?? null;
  const rootMeter = ctx?.get?.('tokenMeter') ?? null;
  if (!registry) return [];
  const done = [];
  for (const w of registry.list()) {
    if (done.length >= maxPerTick) break;
    const ws = w?.path;
    if (!ws || !fs.existsSync(path.join(harnessDir(ws), 'kit.json'))) continue;
    // 每轮对每个工作区留一条心跳：定时器是否在跑、看到几个绑定/在线/超预算会话。
    // 没有这行，「空闲压缩一次都没触发」和「定时器根本没注册」在磁盘上无法区分。
    const tick = {
      bound: 0,
      owned: 0,
      checked: 0,
      over: 0,
      compacted: 0,
      // 根级可见性 + 会话级命中数：compaction/tokenMeter 可能是「按上下文加载」，
      // 根上下文取不到但会话上下文取得到（2026-12-09 心跳只有 services:false，
      // 分不清是哪个服务、也看不出是作用域问题）。
      services: {
        agents: !!agents,
        sessions: !!sessionsSvc,
        compaction: !!rootCompaction,
        meter: !!rootMeter,
      },
      agentServices: { compaction: 0, meter: 0, presetCompaction: 0 },
    };
    if (!agents) { recordCompactionTick(ws, tick); continue; }
    let kit = null;
    try { kit = readKit(ws); } catch { continue; }
    const settings = readContextSettings(ws);
    if (!autoCompactEnabled(kit, settings)) { recordCompactionTick(ws, { ...tick, off: true }); continue; }
    const bindings = readTaskSessions(ws);
    const bound = new Map();
    for (const task of activeTasks(ws)) {
      const sessionId = bindings?.[task]?.sessionId;
      if (typeof sessionId === 'string' && sessionId) bound.set(sessionId, { ws, task });
    }
    tick.bound = bound.size;
    if (bound.size === 0) { recordCompactionTick(ws, tick); continue; }
    const owned = collectOwnedAgents(agents, bound);
    tick.owned = owned.size;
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
      // 服务按会话取：每个 Agent 自己的 ctx 才是它真实的可见范围。
      const svc = resolveServices(ctx, owner.agent);
      if (svc.compaction) tick.agentServices.compaction += 1;
      if (svc.meter) tick.agentServices.meter += 1;
      if (svc.compaction && svc.source?.compaction === 'preset') tick.agentServices.presetCompaction += 1;
      const key = `${ws}|${owner.task}|${sessionId}`;
      if (now - (attempts.get(key) ?? 0) < RETRY_COOLDOWN_MS) continue;
      // 刚压过、还没有新的 assistant 产出：再压只能折上一份摘要（R5 实测的 3,393 tokens）。
      // 人工门禁停一小时会重复 6 次，摘要每轮被重写一次，纯浪费。
      const compactedMarker = lastCompacted.get(key);
      if (Number.isFinite(compactedMarker)
        && lastAssistantSeq(owner.agent.session) <= compactedMarker) continue;
      if (!svc.compaction || !svc.meter) {
        attempts.set(key, now);
        recordCompactionAttempt(ws, owner.task, {
          kind: 'idle',
          reason: 'service-missing',
          services: { compaction: !!svc.compaction, meter: !!svc.meter },
          serviceSource: svc.source,
        });
        continue;
      }
      const compaction = svc.compaction;
      let pressure = null;
      try { pressure = svc.meter.contextPressure(owner.agent.session); } catch { continue; }
      // 优先用 surface 实测：压缩后 contextPressure 仍是上一次请求的旧值（见函数头注释）。
      const before = surfacePressureTokens(svc.meter, owner.agent.session) ?? Number(pressure?.pressureTokens);
      if (!Number.isFinite(before)) continue;
      const budget = readContextBudget(kit, Number(pressure?.contextWindow), settings);
      tick.checked += 1;
      if (!budget || before <= budget) continue;
      tick.over += 1;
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
      const marker = lastAssistantSeq(owner.agent.session);
      if (marker > 0) lastCompacted.set(key, marker);
      recordCompactionAttempt(ws, owner.task, {
        kind: 'idle', reason: 'compacted', before, budget, folded: entry.folded,
      });
      done.push({ ws, task: owner.task, ...entry });
      tick.compacted += 1;
      logger?.info?.(`harness-kit 上下文压缩：${owner.task}${owner.root ? '' : '（Worker 会话）'} 折叠 ${entry.folded} tokens（压缩前 ${before}，预算 ${budget}）`);
    }
    recordCompactionTick(ws, tick);
  }
  return done;
}

/**
 * surface 节点 0 是系统提示时返回它的 seq，否则 null。
 *
 * DSH 只允许用 `system/message` 覆盖 node 0（`dsh-session/src/surface.ts`
 * 的 `assertSystemHeadRewrite`），摘要不是 system/message，所以把 node 0 算进
 * `compactRegion` 的区间会直接抛
 * `surface replace: node 0 holds the system prompt and may be rewritten only by a
 * system/message over exactly that node`。2026-12-10 09:42 R5 的子会话上实测抛过，
 * 结果是「轮首压缩的区间选择永远失败、却一直有人在开」。
 */
function systemHeadSeq(session, nodes, events) {
  const head = Number(nodes?.[0]);
  if (!Number.isFinite(head)) return null;
  let event = null;
  try {
    if (typeof session?.eventAt === 'function') event = session.eventAt(head) ?? null;
  } catch { event = null; }
  if (!event) {
    for (const e of events) {
      if (Number(e?.seq) === head) { event = e; break; }
    }
  }
  // 事件读不到时按系统提示处理：宁可少折一个节点，也不让 compactRegion 抛错。
  return event === null || event?.type === 'system/message' ? head : null;
}

/**
 * 选「当前轮之前」的 surface 区间，用于轮首压缩。
 * 以最后一个 turn/start 的 seq 为界：seq 更小的节点属于已完成的轮。
 * 压缩检查点（summary）的 seq 很新但位置在前，因此会被自然排除在候选之外。
 * 系统提示所在的 node 0 永远不进区间（见 systemHeadSeq）。对齐 DSH 自己的
 * `selectCompactableRange`：`firstIdx = systemHead ? 1 : 0`。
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
  const head = systemHeadSeq(session, nodes, events);
  const candidates = nodes.filter((seq) => Number(seq) < lastTurnStart && Number(seq) !== head);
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
  const state = {
    dir: typeof ws === 'string' && ws !== '' ? ws : null,
    task: null,
    sessionId: typeof agent?.id === 'string' ? agent.id : null,
  };
  const note = (reason, extra = {}) => recordCompactionAttempt(state.dir, state.task, {
    kind: 'turn-start', reason, sessionId: state.sessionId, ...extra,
  });
  try {
    // 关键：payload.agent 的契约只有 { id }，必须换成注册表里的完整 Agent，
    // 否则读不到 session（曾经因此整条路径静默失效）。
    const live = resolveLiveAgent(ctx, agent);
    const session = live?.session;
    if (typeof session?.id === 'string' && session.id !== '') state.sessionId = session.id;
    state.dir = state.dir ?? (typeof session?.header?.cwd === 'string' ? session.header.cwd : null);
    if (!state.dir || !fs.existsSync(path.join(harnessDir(state.dir), 'kit.json'))) return null;
    // 心跳：进到「确定是 HK 工作区」这一步就先落一条 hook-fired，证明 agent/pre-step
    // 钩子确实被投递过。后续分支会用真实原因覆盖它；跑完仍是 hook-fired，说明函数
    // 在检查之前异常退出（或只走到这里）——这正是 2026-11-30/12-03 两次「0 次压缩、
    // 连记录都没有」时最缺的信号。
    note('hook-fired');
    if (!session) { note('no-session'); return null; }
    state.task = taskOfSession(state.dir, session.id);
    const settings = readContextSettings(state.dir);
    if (settings.turnStartCompact !== true) { note('disabled'); return null; }
    const kit = readKit(state.dir);
    if (!autoCompactEnabled(kit, settings)) { note('auto-off'); return null; }
    // 服务从会话自己的上下文取（compaction 按上下文加载），再退回插件根。
    const svc = resolveServices(ctx, live ?? agent);
    const compaction = svc.compaction;
    const meter = svc.meter;
    if (!compaction || !meter) {
      note('service-missing', {
        services: { compaction: !!compaction, meter: !!meter },
        serviceSource: svc.source,
      });
      return null;
    }
    let pressure = null;
    try { pressure = meter.contextPressure(session); } catch { note('pressure-error'); return null; }
    // surface 实测优先：上一轮刚被压过时，上一请求的用量已经不代表这一轮要花多少。
    const before = surfacePressureTokens(meter, session) ?? Number(pressure?.pressureTokens);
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
    note('error', { error: String(cause?.message ?? cause).slice(0, 120) });
    logger?.warn?.(`harness-kit 轮首压缩跳过：${cause?.message ?? cause}`);
    return null;
  }
}
