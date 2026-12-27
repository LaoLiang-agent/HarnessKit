// M4/M4b 面板数据通道：webServer 路由向 Client 面板暴露状态、配置与命令转发。
// - GET  /harness-kit/state     工作区看板 + 流程进度 + 认领 + 同步健康 + 注意力项
// - GET  /harness-kit/config    kit.json + local/models.json 配置视图（?workspace=）
// - POST /harness-kit/config    {workspace, patch} 更新 kit.json / local/models.json
// - GET  /harness-kit/activity  资产仓库团队动态（git log，?workspace=）
// - POST /harness-kit/sync      {workspace} 立即同步（Host 直跑，不占会话）
// - POST /harness-kit/command   {workspace, line} 把 /hk-* 命令转发给该工作区的活动会话（成功自动登记任务↔会话）
// - POST /harness-kit/bind-session {workspace, task, sessionId} 登记任务↔会话绑定（客户端新开会话后回调）
// - POST /harness-kit/workspace/inspect {path}   目录预检（新建/打开向导共用）
// - POST /harness-kit/workspace/create  {path, title?} 注册任意已存在目录为 DSH 工作区
// - POST /harness-kit/workspace/open    {path, title?} 打开已有 Harness 工作区（须含 .harness/kit.json）
// - POST /harness-kit/workspace/init    {workspace, assets?, sources?} 面板初始化向导（/hk-init + /hk-setup --add 等价，幂等）
// - GET  /harness-kit/env       向导环境预检（git / Python 3 + 对应平台安装指引，不自动安装）
// - GET  /harness-kit/update-check  npm 最新版本检查（1 小时缓存；只提示，不自动升级）
// 纯函数（parseBoard / taskProgress / nextAction / laneOf / parseClaims /
// attentionItems / parseGitLog / updateKit）与 HTTP 接线分离，供 sim 测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { harnessDir, readKit, writeKit, defaultKit, workspaceDirectory } from './paths.js';
import { loadFlow } from './flows.js';
import { runGit } from './exec.js';
import { checkEnvironment } from './env.js';
import { assetsLayout, syncAssets, previewSync, pullAssets, kitProtectionProblem, recoverRepoState } from './sync.js';
import { runInit, formatInitReport, inspectDir, ensurePackFiles, packScriptDrift } from './setup.js';
import { readTaskSessions, recordTaskSession } from './bindings.js';
import { scanAutoAdvance, markAdvanceFired } from './advance.js';
import { listRoles } from './roles.js';
import { readWorkspaces } from './worktree.js';
import { listAllGitBranches } from './worktree.js';
import { reconcileTestEnv, readTestEnv } from './te.js';
import { readDecisions } from './worktree.js';
import { readArchiveFinalizes } from './archive-finalize.js';
import { discoverSource, readLocalFiles, writeLocalFiles, provisionAllSlots } from './local-files.js';
import { collectTaskMetrics, readLatestTaskMetrics } from './metrics.js';
import { compactIdleSessions, readContextSettings, writeContextSettings } from './compact.js';
import { readLocalModels, writeLocalModels, clearLocalModels } from './local-models.js';
import { modelDisplayName, normalizeModelMap } from './models.js';
import { checkPluginUpdate } from './update.js';
import { stageUpload, clearStage, MAX_UPLOAD_BYTES } from './materials.js';
import { readImConfig, writeImConfig, appendImAudit, readImAudit, hasEnabledChannel } from './im/config.js';
import { ApprovalBridge } from './im/bridge.js';
import { readMember, setMember, readBoardSources, readOwner, findAvatar, saveAvatar, removeAvatar, avatarMap, AVATAR_MAX_BYTES } from './members.js';
import { parseBoardTable, splitBoardRow } from './board.js';
import { gateValue, writeVerdict, writeLocalAudit } from './verdicts.js';

/** 解析看板 markdown 表（7 列契约，唯一实现见 kernel/board.js；保留此导出供面板/旧调用）。 */
export function parseBoard(text) {
  return parseBoardTable(text);
}

/** 从 stage.do 行提取产物文件名（「产出 xxx.md」）。 */
function evidenceFiles(stage) {
  const out = [];
  for (const item of stage.do ?? []) {
    const re = /产出\s*`?([\w.-]+\.md)/g;
    let m;
    while ((m = re.exec(item)) !== null) out.push(m[1]);
  }
  return [...new Set(out)];
}

/** 审批标记：proposal.md / bugfix.md 中出现「<阶段名>：通过」。 */
function approvalPassed(dir, name) {
  for (const doc of ['proposal.md', 'bugfix.md']) {
    const file = path.join(dir, doc);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:]\\s*通过`).test(text)) return true;
  }
  return false;
}

/** 解析看板 Apply进度 链：`R<n>：Dev✅ 验证▶` → { round, chain: [{name, mark}] }；不合规/—/已归档返回 null。 */
export function parseApplyChain(text) {
  const m = /^R(\d+)[：:]\s*(.+)$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const chain = [];
  for (const tok of m[2].trim().split(/\s+/)) {
    const sm = /^(.+?)(✅|▶|…|⛔|—)$/.exec(tok);
    if (!sm) return null; // 任一 token 不合规 → 放弃链驱动，回退证据驱动
    chain.push({ name: sm[1], mark: sm[2] });
  }
  return chain.length ? { round: Number(m[1]), chain } : null;
}

/** 看板链阶段 → 面板阶段对象（与 flow yml 派生的结构同构）。 */
function chainStages(chain) {
  return chain.map(({ name, mark }) => ({
    name,
    kind: /^审批/.test(name) ? 'approval' : 'worker',
    phase: ['影响面', 'propose', '审批1'].includes(name) ? 'propose' : 'apply',
    done: mark === '✅',
    skipped: mark === '—',
    blocked: mark === '⛔',
    evidence: [],
  }));
}

/**
 * 推导单任务流程进度。
 * 返回 { flow, stages: [{name, phase, kind, done, evidence}], pendingApproval, current }
 * kind: worker|approval|plain；current = 首个未完成阶段下标（-1 表示全部完成）。
 */
export function taskProgress(ws, kit, task, profile, status, applyText = null) {
  const dir = path.join(harnessDir(ws), 'deliverables', task);
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
    : [];
  let flowName = profile && profile !== '—' ? profile : null;
  // v4.1 三态：bugfix=全流程；fix-full/fix-light=直通；裸 fix=直通裁决未定（兼容旧板：
  // 旧短名 fix 曾覆盖 bugfix 全流程，无链回退时仍按 proposal.md 消解）
  if (flowName === 'fix-full' || flowName === 'fix-light') flowName = 'fix';
  else if (flowName === 'fix') flowName = files.includes('proposal.md') ? 'bugfix' : 'fix';
  if (!flowName) flowName = files.includes('bugfix.md') ? 'fix' : 'standard';

  // 看板 Apply进度 链是 PM 维护的权威进度（v3 语法）：有链则以链驱动圆点，与看板文本严格一致；
  // 无链（—）才回退证据文件推导（老数据/新立项未写链）。
  const parsed = parseApplyChain(applyText);
  if (parsed) {
    const stages = chainStages(parsed.chain);
    if (status === 'DONE') for (const s of stages) { s.done = true; s.blocked = false; }
    let current = parsed.chain.findIndex((c) => c.mark === '▶');
    if (current < 0) current = stages.findIndex((s) => !s.done && !s.skipped);
    const pending = stages.find((s, i) => s.kind === 'approval' && !s.done && !s.skipped
      && stages.slice(0, i).every((p) => p.done || p.skipped));
    // 越序检测：▶ 之前存在未完成（非 ✅/—）阶段 = 写板不规范，面板应浮出水面
    const outOfOrder = current > 0 && parsed.chain.slice(0, current).some((c) => c.mark !== '✅' && c.mark !== '—');
    return { flow: flowName, stages, pendingApproval: pending?.name ?? null, current, deliverables: files, round: parsed.round, outOfOrder };
  }

  const loaded = loadFlow(ws, kit ?? defaultKit(), flowName);
  if (!loaded) return { flow: flowName, stages: [], pendingApproval: null, current: -1, deliverables: files };
  const stages = (loaded.flow.stages ?? []).map((s) => {
    const kind = s.approval ? 'approval' : s.worker ? 'worker' : 'plain';
    let done;
    let evidence = [];
    if (kind === 'approval') {
      done = approvalPassed(dir, s.name);
    } else {
      evidence = evidenceFiles(s);
      done = evidence.length > 0 && evidence.every((f) => files.includes(f));
      // 就绪评审/就绪自评是否完成不能只看报告存在：ready=BLOCK 时报告也在，
      // 仍处于返工/复核中。否则会误把下一阶段“审批 1”推导成等待人工审批。
      if (done && (s.name === '就绪评审' || s.name.includes('就绪自评'))
        && gateValue(ws, task, 'ready') === 'BLOCK') done = false;
    }
    return { name: s.name, phase: s.phase ?? null, kind, done, evidence };
  });
  let current = stages.findIndex((s) => !s.done);
  if (status === 'DONE') {
    // 已归档任务活目录已清空，证据文件不在——按状态视作全程完成
    for (const s of stages) s.done = true;
    current = -1;
  }
  const pending = stages.find((s, i) => s.kind === 'approval' && !s.done && stages.slice(0, i).every((p) => p.done));
  return { flow: flowName, stages, pendingApproval: pending?.name ?? null, current, deliverables: files };
}

/** 单任务面板动作：{kind: reopen|archive|wait|apply|propose, line?, approval?}。 */
export function nextAction(row, progress) {
  const { task, status } = row;
  if (status === 'DONE') return { kind: 'reopen', line: `/hk-apply ${task}` };
  if (status === 'AWAITING_ARCHIVE') return { kind: 'archive', line: `/hk-archive ${task}` };
  if (progress.pendingApproval) return { kind: 'wait', approval: progress.pendingApproval };
  const cur = progress.current >= 0 ? progress.stages[progress.current] : null;
  if (cur && cur.phase === 'apply') return { kind: 'apply', line: `/hk-apply ${task}` };
  return { kind: 'propose', line: `/hk-propose ${task}` };
}

/** 泳道分派：plan=规划中 / build=实施中 / archive=待归档 / done=已归档（M4b）。 */
export function laneOf(row, progress) {
  if (row.status === 'DONE') return 'done';
  if (row.status === 'AWAITING_ARCHIVE') return 'archive';
  // 未启动（PENDING）一律归「规划中」，不看链阶段——否则全 … 的 fix 任务会因
  // 质量门 phase=apply 落进「实施中」
  if (row.status === 'PENDING') return 'plan';
  const cur = progress.current >= 0 ? progress.stages[progress.current] : null;
  return cur?.phase === 'apply' ? 'build' : 'plan';
}

/** 解析 claims.json（追加式 JSONL，每行 {task, by, ts}；by=null 表示释放，后者覆盖前者）。 */
export function parseClaims(text) {
  const claims = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j.task !== 'string' || !j.task) continue;
      if (j.by == null) delete claims[j.task];
      else claims[j.task] = { by: String(j.by), ts: typeof j.ts === 'string' ? j.ts : null };
    } catch { /* 容忍坏行 */ }
  }
  return claims;
}

/** 追加一条认领记录（任务创建/propose 自动调用；文件纳入 sync 纯追加白名单）。
 *  同一任务连续认领给同一个人时不重复追加。 */
export function claimTask(ws, task, by) {
  const file = path.join(harnessDir(ws), 'tasks', 'claims.json');
  try {
    const claims = parseClaims(fs.readFileSync(file, 'utf8'));
    if (claims[task]?.by === by) return false;
  } catch { /* 文件不存在/坏行：正常追加 */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ task, by, ts: new Date().toISOString() })}\n`, 'utf8');
  return true;
}

// ---------------------------------------------------------- 任务 ↔ 会话绑定
// .harness/local/sessions.json：{ tasks: { <任务名>: { sessionId, at, sessions } } }
// 实现已下沉 kernel/bindings.js（kernel 命令 handler 与自动续接引擎共用），此处转出口径不变。
export { readTaskSessions, recordTaskSession } from './bindings.js';

/**
 * 初始化完整性缺口：根 AGENTS.md/CLAUDE.md 与各子工程的 build.json / AGENTS.md（兼容 CLAUDE.md）。
 * 确定性物化（面板「重跑初始化」）只铺骨架与脚本，子工程文档由初始化编排
 * （PM 流程）生成 —— 有缺口时面板给出「运行初始化编排」入口而不是让用户
 * 对着「初始化成功」却缺文件的工程发懵。
 */
export function initGapItems(ws, kit) {
  const gaps = [];
  if (!fs.existsSync(path.join(ws, 'AGENTS.md')) && !fs.existsSync(path.join(ws, 'CLAUDE.md'))) {
    gaps.push({ kind: 'root-entry', repo: null, label: '根 AGENTS.md/CLAUDE.md', path: 'AGENTS.md', action: 'orchestrate' });
  }
  for (const s of kit?.sources ?? []) {
    if (!s?.path) continue;
    const sp = path.join(ws, s.path);
    if (!fs.existsSync(sp)) continue;
    if (!fs.existsSync(path.join(sp, '.harness', 'build.json'))) {
      gaps.push({ kind: 'build-json', repo: s.name, label: `${s.name} 的 build.json`, path: `${s.path}/.harness/build.json`, action: 'orchestrate' });
    }
    if (!fs.existsSync(path.join(sp, 'AGENTS.md')) && !fs.existsSync(path.join(sp, 'CLAUDE.md'))) {
      gaps.push({ kind: 'subproject-entry', repo: s.name, label: `${s.name} 的 AGENTS.md/CLAUDE.md`, path: `${s.path}/AGENTS.md`, action: 'orchestrate' });
    }
  }
  return gaps;
}

/** 兼容旧调用：只返回人类可读标签。 */
export function initGaps(ws, kit) {
  return initGapItems(ws, kit).map((g) => g.label);
}

/**
 * 「需要你」注意力项（M4b）：审批/待归档/同步阻塞·落后/初始化缺口。
 * 返回 [{level: block|warn, kind, task?, text, line?, jump?}]，block 在前。
 *
 * viewer（本机成员）参与任务级过滤：审批/阶段阻塞/待归档/链越序都只能在
 * 归属人的会话与本机上处理（审批在归属人的运行会话里回答；归档要读本机
 * 会话绑定与 worktree 台账），其他成员看到也处理不了，只会形成噪声
 * （2026-11-30 反馈：A 成员的任务提醒全队可见）。归属判定两级：
 * 任务在成员分片（ownerSlug）→ 只有该成员可见；任务在遗留看板但有
 * claims.json 认领记录（claimBy，git user.name 体系）→ 只对身份匹配者
 * （viewer.identities：成员 slug/display + 本机用户名，大小写不敏感）可见；
 * 既无分片又无认领 → 全员可见；未设成员名的单机模式不过滤。
 * 同步/初始化/TE/决策点等工作区级或本机台账级项不受过滤影响。
 */
export function attentionItems(tasks, sync, gaps = [], staleSlots = [], teEnv = null, decisions = {}, archivedLedger = [], finalize = {}, viewer = null) {
  const items = [];
  const identities = viewer
    ? new Set((viewer.identities ?? [viewer.slug, viewer.display]).filter(Boolean).map((s) => String(s).toLowerCase()))
    : null;
  const visible = (t) => {
    if (!identities) return true;
    if (t.ownerSlug) return t.ownerSlug === viewer.slug;
    if (t.claimBy) return identities.has(String(t.claimBy).toLowerCase());
    return true;
  };
  for (const t of tasks) {
    if (t.status === 'DONE') continue;
    if (!visible(t)) continue;
    if (t.progress?.pendingApproval) {
      items.push({ level: 'block', kind: 'approval', task: t.task, text: `${t.task} · ${t.progress.pendingApproval} 等待人工审批`, jump: true });
    }
    const blocked = t.progress?.stages?.find((s) => s.blocked);
    if (blocked) {
      items.push({ level: 'block', kind: 'stage-blocked', task: t.task, text: `${t.task} · ${blocked.name} 阻塞，待人工裁决`, jump: true });
    }
  }
  if (sync?.state === 'blocked') {
    // embedded：rebase 中途发生在工作区根仓库，面板不能替用户动代码仓库，只指路不挂动作
    items.push(sync.layout === 'embedded'
      ? { level: 'block', kind: 'sync-blocked', text: `根仓库 rebase 中途（上次冲突未处理完），需人工在 ${sync.repoRoot ?? '根仓库'} 解冲突后 git rebase --continue` }
      : { level: 'block', kind: 'sync-blocked', text: '资产同步被中断的 rebase 卡住：点「提交并同步」会先中止残留 rebase 再重试（手工解到一半的冲突改动不会保留）', sync: true });
  }
  const archiveConflictTasks = new Set(Object.entries(decisions ?? {})
    .filter(([, d]) => d?.code === 'archive-conflict')
    .map(([task]) => task));
  for (const t of tasks) {
    if (t.status === 'AWAITING_ARCHIVE' && visible(t) && !archiveConflictTasks.has(t.task)) {
      items.push({ level: 'warn', kind: 'archive', task: t.task, text: `${t.task} · 已完成待归档`, line: `/hk-archive ${t.task}` });
    }
  }
  for (const a of archivedLedger) {
    const reps = a.repos?.length ? a.repos.join('、') : '无仓记录';
    items.push({
      level: 'warn', kind: 'worktree-archived', task: a.task,
      text: `${a.task} · 已归档，但工作区台账仍绑定（${reps}）；点处理解绑（本地任务分支保留）`,
      line: `/hk-archive ${a.task}`,
    });
  }
  for (const t of tasks) {
    if (t.status !== 'DONE' && visible(t) && t.progress?.outOfOrder) {
      items.push({ level: 'warn', kind: 'chain-out-of-order', task: t.task, text: `${t.task} · 看板链越序：当前阶段之前还有未完成阶段（应补 ✅ 或 —）`, jump: true });
    }
  }
  if (gaps.length > 0) {
    items.push({ level: 'warn', kind: 'init-incomplete', text: `初始化不完整：缺 ${gaps.join('、')}（由初始化编排生成，重跑骨架物化不产生这些文件）`, init: true });
  }
  if (sync?.state === 'behind' || sync?.state === 'diverged') {
    // embedded：落后的是工作区根仓库，资产随根仓库 commit/push 共享，/hk-sync 不适用——
    // 只提示不挂「立即同步」动作（挂了只会得到"不适用"报错，2026-11-13 用户踩中）
    items.push(sync.layout === 'embedded'
      ? { level: 'warn', kind: 'sync-behind', text: `工作区根仓库落后远端 ${sync.behind} 个提交${sync.dirty ? '，.harness 有未提交变更' : ''}（资产随根仓库管理，在根仓库 git pull/push 即共享）` }
      : { level: 'warn', kind: 'sync-behind', text: `资产仓库落后远端 ${sync.behind} 个提交${sync.dirty ? '（有未提交变更，拉取会自动暂存并恢复）' : ''}`, sync: true });
  }
  // M2：stale slot（任务已归档但分支未合入，槽位被保留占用）→ 提醒人确认合入后重跑归档释放
  for (const s of staleSlots) {
    items.push({ level: 'warn', kind: 'workspace-stale', task: s.task, text: `${s.repo} 的 ${s.slot} 保留未释放：任务 ${s.task} 的工作树有未提交改动或切回基线失败（处理后重跑 /hk-archive ${s.task}；本地分支保留）`, jump: true });
  }
  // TE 串行：有人在排队时提示当前持有者与等待者
  if (teEnv?.holder && (teEnv.queue?.length ?? 0) > 0) {
    items.push({ level: 'warn', kind: 'te-queued', task: teEnv.holder, text: `TE 环境被 ${teEnv.holder} 占用，排队等待：${teEnv.queue.join(' → ')}（TE 完成后自动释放，无需人工）` });
  }
  // 归档收尾：收尾记录只表示「还没 finish」。只有停住的步骤（waiting）或长时间
  // 没人跑 finish 才提醒；资产脏/领先由 finish 自己处理，不再用快照判断（快照必过期）。
  for (const [task, f] of Object.entries(finalize ?? {})) {
    const tag = f?.tag ? ` ${f.tag}` : '';
    const waiting = f?.waiting;
    const age = Date.now() - Date.parse(f?.updatedAt ?? '');
    if (waiting) {
      items.push({
        level: 'warn', kind: 'archive-finalize', task,
        text: `${task} · 已归档${tag}，收尾未完成${f?.waitingDetail ? `：${f.waitingDetail}` : ''}`,
        line: `/hk-archive ${task} --finish`,
      });
    } else if (Number.isFinite(age) && age > 5 * 60 * 1000) {
      items.push({
        level: 'warn', kind: 'archive-finalize', task,
        text: `${task} · 已归档${tag}，收尾还没完成（合并完点处理即可）`,
        line: `/hk-archive ${task} --finish`,
      });
    }
  }
  // 待裁决决策点（外来分支占用等）：block 级常驻，options 由面板渲染为可点按钮
  for (const [task, d] of Object.entries(decisions ?? {})) {
    items.push({
      level: 'block', kind: d?.kind ?? 'workspace-decision', task,
      text: d.text || `任务 ${task} 有待裁决决策点（${d.code}）`,
      options: Array.isArray(d.options) ? d.options : [], jump: true,
    });
  }
  return items;
}

/** 解析 git log 行（%h%x1f%an%x1f%ad%x1f%s）。 */
export function parseGitLog(text) {
  return text.split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash, author, at, ...rest] = line.split('\x1f');
      return { hash, author, at, subject: rest.join('\x1f') };
    })
    .filter((e) => e.hash && e.subject);
}

/**
 * 受控更新 kit.json（M4b 配置视图第 2 层）。
 * patch: { sources?: [{name, branch}], autoSync?: boolean, models?: {logical: {provider?, model, reasoning_effort?}},
 *          localModels?: {logical: {provider?, model, reasoning_effort?}} }
 * 返回 { ok: true, kit, localModels? } 或 { error }。
 * models 写团队 kit.json；localModels 写 .harness/local/models.json（不提交、不同步）。
 */
export function updateKit(ws, patch) {
  const kit = readKit(ws);
  if (!kit) return { error: '尚未初始化：请先运行 /hk-init' };
  if (patch == null || typeof patch !== 'object') return { error: 'patch 必须是对象' };
  let localPatch;
  if (patch.localModels !== undefined) {
    const norm = normalizeModelMap(patch.localModels, 'localModels');
    if (norm.error) return { error: norm.error };
    localPatch = norm.models;
  }

  if (patch.sources !== undefined) {
    if (!Array.isArray(patch.sources)) return { error: 'sources 必须是数组' };
    for (const s of patch.sources) {
      if (typeof s?.name !== 'string' || typeof s?.branch !== 'string' || !s.branch.trim()) {
        return { error: 'sources 每项需含 name 与非空 branch' };
      }
      const target = kit.sources.find((k) => k.name === s.name);
      if (!target) return { error: `未知子工程：${s.name}` };
      target.branch = s.branch.trim();
    }
  }
  if (patch.worktree !== undefined) {
    if (patch.worktree == null || typeof patch.worktree !== 'object' || Array.isArray(patch.worktree)) {
      return { error: 'worktree 必须是对象' };
    }
    if (patch.worktree.autoClose !== undefined && typeof patch.worktree.autoClose !== 'boolean') {
      return { error: 'worktree.autoClose 必须是布尔值' };
    }
    if (patch.worktree.integration !== undefined && !['push', 'off'].includes(patch.worktree.integration)) {
      return { error: "worktree.integration 必须是 'push' / 'off'（local 已移除，一次性本地合入用 --merge）" };
    }
    if (patch.worktree.targetSync !== undefined && !['safe', 'ff-only', 'off'].includes(patch.worktree.targetSync)) {
      return { error: "worktree.targetSync 必须是 'safe' / 'ff-only' / 'off'" };
    }
    kit.worktree = { ...(kit.worktree ?? {}), ...patch.worktree };
    // integration 是唯一的集成口径；写它时清掉遗留 autoClose，避免两个键各说各话。
    if (patch.worktree.integration !== undefined) delete kit.worktree.autoClose;
  }
  if (patch.autoSync !== undefined) {
    if (typeof patch.autoSync !== 'boolean') return { error: 'autoSync 必须是布尔值' };
    kit.assets = kit.assets ?? { mode: 'local' };
    kit.assets.autoSync = patch.autoSync;
  }
  // 流程配置（2026-11-18 从 .harness/config.json 迁入 kit.json，面板设置页可改）
  if (patch.applyMode !== undefined) {
    if (!['auto', 'review'].includes(patch.applyMode)) return { error: "applyMode 必须是 'auto' 或 'review'" };
    kit.applyMode = patch.applyMode;
  }
  if (patch.models !== undefined) {
    if (typeof patch.models !== 'object' || patch.models === null || Array.isArray(patch.models)) {
      return { error: 'models 必须是对象' };
    }
    for (const [k, v] of Object.entries(patch.models)) {
      if (v == null) continue; // null = 删除映射
      if (typeof v !== 'object' || typeof v.model !== 'string' || !v.model.trim()) {
        return { error: `models.${k} 需为 {provider?, model, reasoning_effort?}` };
      }
      if (v.reasoning_effort !== undefined && v.reasoning_effort !== null
        && (typeof v.reasoning_effort !== 'string' || !v.reasoning_effort.trim())) {
        return { error: `models.${k}.reasoning_effort 必须是非空字符串` };
      }
    }
    kit.models = kit.models ?? {};
    for (const [k, v] of Object.entries(patch.models)) {
      if (v == null) delete kit.models[k];
      else {
        const previous = kit.models[k] ?? {};
        const next = { ...(v.provider ? { provider: v.provider } : {}), model: v.model.trim() };
        const effort = v.reasoning_effort !== undefined
          ? (v.reasoning_effort == null ? '' : v.reasoning_effort.trim())
          : (previous.reasoning_effort ?? '');
        if (effort) next.reasoning_effort = effort;
        kit.models[k] = next;
      }
    }
  }
  writeKit(ws, kit);
  if (localPatch !== undefined) {
    if (Object.keys(localPatch).length === 0) clearLocalModels(ws);
    else writeLocalModels(ws, localPatch);
    return { ok: true, kit, localModels: localPatch };
  }
  return { ok: true, kit };
}

// 运行时脚本自愈与体检缓存：自愈按插件版本执行（同版本只做 existsSync 级别的补齐，
// 见 kernel/setup.js ensurePackFiles），面板 30s 最多碰一次；
// 漂移体检要读全部脚本内容，按 5 分钟缓存，全量对齐后立即失效。
const packDriftCache = new Map();
const packHealAt = new Map();

function scriptDrift(ws) {
  const hit = packDriftCache.get(ws);
  if (hit && Date.now() - hit.at < 300_000) return hit;
  const v = { at: Date.now(), ...packScriptDrift(ws) };
  packDriftCache.set(ws, v);
  return v;
}

/** 面板轮询触发的自愈：按插件版本执行一次（同版本只补缺失文件，O(1) 检查），
 *  不要求人去跑 /hk-doctor --fix；自动刷新失败（只读盘等）留给注意力项点名。 */
function healRuntimeScripts(ws) {
  const now = Date.now();
  if (now - (packHealAt.get(ws) ?? 0) < 30_000) return null;
  packHealAt.set(ws, now);
  try {
    const r = ensurePackFiles(ws);
    if (r.aligned) packDriftCache.delete(ws); // 刚全量对齐：下次体检重算
    return r;
  } catch { return null; }
}

/** 汇总一个工作区的面板状态；无 .harness 返回 null。 */
export function workspaceState(ws, { sync = null } = {}) {
  if (!fs.existsSync(harnessDir(ws))) return null;
  const member = readMember(ws);
  const sources = readBoardSources(ws);
  const boardFiles = sources.map((s) => s.file);
  // 行归属：同名任务出现在多个分片时，按「较新时间戳 + DONE 优先」裁决展示一条。
  const chooseRow = (a, b) => {
    if (!a) return b;
    if (!b) return a;
    if (a.updated && b.updated && a.updated !== b.updated) return a.updated > b.updated ? a : b;
    if (a.status !== b.status) {
      if (a.status === 'DONE' && b.status !== 'DONE') return a;
      if (b.status === 'DONE' && a.status !== 'DONE') return b;
    }
    // 同一分钟：成员分片是当前唯一写入目标，遗留 board.md 只作历史
    if (a.ownerSlug && !b.ownerSlug) return a;
    if (!a.ownerSlug && b.ownerSlug) return b;
    return a;
  };
  const merged = { headers: [], rows: [] };
  const duplicates = [];
  for (const src of sources) {
    const parsed = fs.existsSync(src.file) ? parseBoard(fs.readFileSync(src.file, 'utf8')) : { headers: [], rows: [] };
    if (!merged.headers.length && parsed.headers.length) merged.headers = parsed.headers;
    for (const row of parsed.rows) {
      const existing = merged.rows.find((x) => x.task === row.task);
      if (!existing) merged.rows.push({ ...row, ownerSlug: src.slug, sourceFile: src.file });
      else {
        const keep = chooseRow(existing, { ...row, ownerSlug: src.slug, sourceFile: src.file });
        const keptFile = keep.sourceFile ?? existing.sourceFile;
        duplicates.push({
          task: row.task,
          kept: path.relative(ws, keptFile),
          dropped: path.relative(ws, keptFile === existing.sourceFile ? src.file : existing.sourceFile),
        });
        if (keep !== existing) Object.assign(existing, keep);
        else if (!existing.ownerSlug && src.slug) existing.ownerSlug = src.slug;
      }
    }
  }
  const board = merged;
  let kit = null;
  try { kit = readKit(ws) ?? defaultKit(); } catch { kit = defaultKit(); }
  const claimsFile = path.join(harnessDir(ws), 'tasks', 'claims.json');
  const claims = fs.existsSync(claimsFile) ? parseClaims(fs.readFileSync(claimsFile, 'utf8')) : {};
  const taskSessions = readTaskSessions(ws);
  const ledger = readWorkspaces(ws);
  const ledgerTe = readTestEnv(ws);
  const finalize = readArchiveFinalizes(ws);
  // Rename is a human action on board.md. If the old row says it was renamed
  // to this task, carry the old claim over so the new card keeps its owner.
  const claimFor = (task) => {
    if (claims[task]) return claims[task];
    const escaped = task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alias = board.rows.find((r) => r.task !== task
      && claims[r.task]
      && new RegExp(`(?:重命名|改名|更名为)为?[\\s:：]*${escaped}(?![\\w-])`).test(r.hint ?? ''));
    return alias ? claims[alias.task] : null;
  };
  // 认领迁移候选（②）：本机有 claims/sessions 证据、且仍躺在遗留「未分配」泳道的进行中任务。
  const legacyClaims = claims;
  const claimCandidates = member
    ? board.rows.filter((row) => !row.ownerSlug && row.status !== 'DONE'
      && (legacyClaims[row.task] || taskSessions[row.task]))
      .map((row) => ({ task: row.task, status: row.status, updated: row.updated, hint: row.hint }))
    : [];
  const ownerCache = new Map();
  const ownerFor = (slug) => {
    if (!slug) return null;
    if (!ownerCache.has(slug)) ownerCache.set(slug, readOwner(ws, slug));
    return ownerCache.get(slug);
  };
  const displayFor = (row) => {
    if (!row.ownerSlug) return null;
    if (member && row.ownerSlug === member.slug) return member.display;
    return ownerFor(row.ownerSlug)?.display || row.ownerSlug;
  };
  const tasks = board.rows.map((row) => {
    const progress = taskProgress(ws, kit, row.task, row.profile, row.status, row.apply);
    return {
      ...row,
      progress,
      action: nextAction(row, progress),
      lane: laneOf(row, progress),
      claimer: displayFor(row) ?? claimFor(row.task)?.by ?? null,
      // 认领人原始标识（git user.name 体系，可能与成员 slug 不同）：供注意力归属过滤兜底
      claimBy: claimFor(row.task)?.by ?? null,
      member: member && row.ownerSlug === member.slug ? member.display : null,
      ownerDisplay: displayFor(row),
      sessionId: taskSessions[row.task]?.sessionId ?? null,
      // M2 工作区分配（本机台账）：{ <repo>: { placement: 'main'|'slot-N', branch, base } } | null
      workspace: ledger.tasks[row.task]?.repos ?? null,
      // TE 环境持有者标记（串行租约）
      teHolder: ledgerTe.holder === row.task,
    };
  });
  // 泳道分组（三行固定结构，2026-11-28 定）：
  //   第一行 = 本人（未设成员名时不出现）；第二行 = 所有其他成员合并一行（卡片上显示归属人）；
  //   最后一行 = 默认看板（遗留 board.md 的未分配任务）垫底。
  const lanes = (() => {
    const mine = member ? tasks.filter((t) => t.ownerSlug === member.slug) : [];
    const others = tasks.filter((t) => t.ownerSlug && t.ownerSlug !== member?.slug)
      .sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')));
    const unassigned = tasks.filter((t) => !t.ownerSlug);
    const otherSlugs = [...new Set(others.map((t) => t.ownerSlug))];
    const out = [];
    if (member) out.push({ slug: member.slug, kind: 'mine', display: member.display, tasks: mine, mine: true, unassigned: false });
    if (others.length > 0) out.push({ slug: null, kind: 'others', display: `其他人（${otherSlugs.length}）`, tasks: others, mine: false, unassigned: false });
    if (unassigned.length > 0) out.push({ slug: null, kind: 'unassigned', display: '未分配', tasks: unassigned, mine: false, unassigned: true });
    return out;
  })();
  // M2 slot 池概览 + stale 清单（未合入保留的槽位，需人确认后重跑归档释放）
  const slots = Object.fromEntries(Object.entries(ledger.slots).map(([repo, m]) => [repo,
    Object.entries(m).map(([slot, b]) => ({ slot, task: b.task, branch: b.branch, state: b.state ?? 'bound' }))]));
  // 有收尾记录的 stale slot 由 finish 的 waiting 提醒承载，这里不重复报同一条。
  const staleSlots = Object.entries(slots).flatMap(([repo, arr]) => arr.filter((s) => s.state === 'stale-unmerged').map((s) => ({ repo, ...s })))
    .filter((s) => !finalize.tasks?.[s.task]);
  const gapItems = initGapItems(ws, kit);
  // 已归档任务仍占着主工作树台账。有收尾记录的，解绑由 `/hk-archive <任务> --finish`
  // 负责，不另发一条提醒；只有旧版本遗留、没有收尾记录的才在这里兜底提示。
  const archivedLedger = Object.entries(ledger.tasks ?? {})
    .filter(([task]) => !fs.existsSync(path.join(harnessDir(ws), 'deliverables', task)))
    .filter(([task]) => !finalize.tasks?.[task])
    .map(([task, entry]) => ({ task, repos: Object.keys(entry?.repos ?? {}) }));
  return {
    path: ws,
    board,
    tasks,
    claims,
    sync,
    slots,
    te: ledgerTe,
    finalize: finalize.tasks ?? {},
    initGaps: gapItems,
    member: member ? { ...member, avatar: !!findAvatar(ws, member.slug) } : null,
    avatars: avatarMap(ws),
    boardFiles,
    lanes,
    claimCandidates,
    boardDuplicates: duplicates,
    attention: (() => {
      // 认领记录写的是 git user.name（如 leo/liangjingjie），与成员 slug 可能不同名；
      // 并入本机用户名做宽松匹配，保证「认领人本机一定看得到、他人看不到」。
      const viewer = member
        ? { ...member, identities: [member.slug, member.display, os.userInfo()?.username].filter(Boolean) }
        : null;
      const items = attentionItems(tasks, sync, gapItems.map((g) => g.label), staleSlots, ledgerTe, readDecisions(ws), archivedLedger, finalize.tasks ?? {}, viewer);
      for (const d of duplicates.slice(0, 5)) {
        items.push({ level: 'warn', kind: 'board-duplicate', task: d.task, line: '/hk-doctor --fix', text: `${d.task} · 看板重复归属：同时出现在 ${d.kept} 与 ${d.dropped}，已按较新/DONE 优先展示一条；点「处理」自动合并到成员分片并删除多余行（旧版看板脚本会把行写进遗留 board.md）` });
      }
      // 运行时脚本：落后（自动刷新没成功才残留）与本地改动（不覆盖，需人裁决）
      if (kit && fs.existsSync(path.join(harnessDir(ws), 'scripts'))) {
        const drift = scriptDrift(ws);
        if (drift.stale.length > 0) {
          items.push({
            level: 'warn', kind: 'scripts-stale', line: '/hk-doctor --fix',
            text: `运行时脚本落后插件 ${drift.stale.length} 个（${drift.stale.slice(0, 3).join('、')}${drift.stale.length > 3 ? ' 等' : ''}）：旧脚本会按旧约定写文件（看板分片/探针/校验）→ 点「处理」刷新，面板每 30s 自动重试`,
          });
        }
        if (drift.local.length > 0) {
          items.push({
            level: 'warn', kind: 'scripts-local', line: '/hk-doctor --fix',
            text: `运行时脚本有本地改动、不随插件更新：${drift.local.slice(0, 3).join('、')}${drift.local.length > 3 ? ' 等' : ''} → 确认后点「处理」覆盖（先备份到 .harness/local/backup/），或恢复原文件`,
          });
        }
      }
      // 初始化失败 → block 级常驻提示（页面重开仍可见；成功后自动消失）
      const initJob = initProgress.get(ws);
      if (initJob?.done && initJob.error) {
        items.push({ level: 'block', kind: 'init-failed', text: `初始化失败：${String(initJob.error).replace(/\s+/g, ' ').slice(0, 240)}（到「配置」页重跑初始化）`, init: true });
      }
      return items;
    })(),
    assets: kit.assets
      ? { mode: kit.assets.mode ?? 'local', url: kit.assets.url ?? null, branch: kit.assets.branch ?? null, autoSync: kit.assets.autoSync === true }
      : { mode: 'local', url: null, branch: null, autoSync: false },
  };
}

/** 旧版 .harness/config.json（仅用于设置页提示迁移；新配置一律写 kit.json）。 */
function readLegacyConfig(ws) {
  try {
    const p = path.join(harnessDir(ws), 'config.json');
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { applyMode: raw['apply-mode'] ?? null, mainlineBranch: raw['mainline-branch'] ?? null };
  } catch { return null; }
}

// ---------------------------------------------------------- 初始化进度（向导动态提示）
// wsPath → { stage, detail, startedAt, done, error }；仅内存态，进程重启即清空
const initProgress = new Map();

// ---------------------------------------------------------- 同步健康（缓存）
const SYNC_TTL_MS = 5 * 60 * 1000;
const syncCache = new Map(); // ws → { at, data, inflight }

/** 拉取宿主 LLM 注册的 provider/模型清单，供设置页模型映射下拉。失败容忍为 []。 */
export async function listModelCatalog(llm) {
  try {
    if (!llm || typeof llm.listProviders !== 'function') return [];
    const providers = llm.listProviders();
    const out = [];
    for (const p of providers) {
      let models = [];
      try { models = (await llm.listModels?.(p.id)) ?? []; } catch { /* 单 provider 失败不拖垮整体 */ }
      const resolved = [];
      for (const m of models) {
        let info = null;
        // 推理等级是模型能力，不是全局枚举：DeepSeek 是 off/low/high/max，
        // 其他厂商可能是 minimal/low/medium/high 或没有推理等级。只透传宿主
        // resolveModelInfo 返回的 efforts，不在前端硬编码一个“通用”列表。
        if (typeof llm.resolveModelInfo === 'function') {
          try { info = await llm.resolveModelInfo(p.id, m.id); } catch { /* 单模型探测失败不拖垮整体 */ }
        }
        const reasoning = info?.reasoning && Array.isArray(info.reasoning.efforts) && info.reasoning.efforts.length > 0
          ? {
              defaultEffort: info.reasoning.defaultEffort ?? null,
              efforts: info.reasoning.efforts.map((e) => ({
                id: e.id,
                name: e.name ?? e.id,
                description: e.description ?? '',
              })),
            }
          : null;
        resolved.push({ id: m.id, name: modelDisplayName(m), reasoning });
      }
      out.push({ provider: p.id, name: p.name ?? p.id, models: resolved });
    }
    return out;
  } catch { return []; }
}

/**
 * 飞书 tenant_access_token 失败的可操作解释。
 * 21001 是飞书策略层拒绝（常见于个人版租户），不是 App ID/Secret 或权限 scope 错误。
 */
export function explainFeishuTokenError(res = {}) {
  const code = Number(res.code);
  const msg = String(res.msg ?? res.error ?? '');
  if (code === 21001 || /platform\s*policy|access denied due to policy/i.test(msg)) {
    return {
      code,
      hint: '飞书以「平台策略」拒绝了 tenant_access_token。注意：「企业自建应用」是应用类型，不等于企业租户；个人租户里也能创建该类型应用，但 tenant_access_token 仍会被拒。请创建/切换到企业或团队租户后，在该租户下新建应用（旧应用不会随租户切换迁移）。若已是企业租户，请让管理员检查应用发布状态、可用范围与安全策略，或联系飞书客服。',
    };
  }
  if (code === 10014 || code === 10003 || code === 10013) {
    return {
      code,
      hint: '请检查 App ID / App Secret 是否来自「企业自建应用」，确认没有空格/换行；商店应用不能调用 tenant_access_token/internal。',
    };
  }
  return { code, hint: '' };
}

/** 模型下拉建议：kit.json models 已映射的逻辑名 + catalog 里的全部模型 id（provider 过滤）。 */
export function modelSuggest(models, provider) {
  return (models ?? []).filter((mo) => !provider || mo.provider === provider).flatMap((mo) => mo.models ?? []).map((m) => m.id);
}

/** 设置页角色名下拉数据源：团队 + 本机已映射的键（角色名或逻辑名）。 */
function logicalModelNames(kit, localModels = null) {
  try {
    return [...new Set([...Object.keys(kit?.models ?? {}), ...Object.keys(localModels ?? {})])]
      .map((name) => ({ name }));
  } catch { return []; }
}

async function computeSyncHealth(ws) {
  const hd = harnessDir(ws);
  const g = (args, timeoutMs = 30_000) => runGit(args, { cwd: hd, timeoutMs });
  const at = new Date().toISOString();
  if (!fs.existsSync(path.join(hd, '.git'))) {
    // .harness 无独立 git：可能随工作区根仓库管理（embedded）——健康从父仓库取，
    // dirty 只看 .harness 路径范围，ahead/behind 随根仓库分支（push 会一并携带资产）。
    const lay = await assetsLayout(ws);
    if (lay.layout !== 'embedded') {
      return { state: 'local', ahead: 0, behind: 0, dirty: false, checkedAt: at };
    }
    try {
      const root = lay.repoRoot;
      const g2 = (args, timeoutMs = 30_000) => runGit(args, { cwd: root, timeoutMs });
      const gitDirOut = (await g2(['rev-parse', '--git-dir'])).stdout.trim();
      const gd = path.isAbsolute(gitDirOut) ? gitDirOut : path.join(root, gitDirOut || '.git');
      if (fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply'))) {
        return { state: 'blocked', layout: 'embedded', repoRoot: root, ahead: 0, behind: 0, dirty: true, checkedAt: at };
      }
      const dirty = !!(await g2(['status', '--porcelain', '--', lay.rel])).stdout.trim();
      const remotes = (await g2(['remote'])).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      if (remotes.length === 0) {
        return { state: 'embedded', layout: 'embedded', repoRoot: root, ahead: 0, behind: 0, dirty, checkedAt: at };
      }
      const remote = remotes.includes('origin') ? 'origin' : remotes[0];
      const branch = (await g2(['branch', '--show-current'])).stdout.trim() || 'master';
      const fetch = await g2(['fetch', remote, branch], 60_000);
      if (fetch.code !== 0) {
        return { state: 'offline', layout: 'embedded', repoRoot: root, ahead: 0, behind: 0, dirty, checkedAt: at, error: (fetch.stderr || fetch.stdout).trim().slice(0, 300) };
      }
      const counts = (await g2(['rev-list', '--left-right', '--count', `HEAD...${remote}/${branch}`])).stdout.trim().split(/\s+/);
      const ahead = Number(counts[0]) || 0;
      const behind = Number(counts[1]) || 0;
      const state = ahead > 0 && behind > 0 ? 'diverged' : behind > 0 ? 'behind' : ahead > 0 ? 'ahead' : 'clean';
      return { state, layout: 'embedded', repoRoot: root, ahead, behind, dirty, checkedAt: at };
    } catch (cause) {
      return { state: 'unknown', layout: 'embedded', ahead: 0, behind: 0, dirty: false, checkedAt: at, error: cause.message };
    }
  }
  try {
    // rebase 中途 = 上次冲突中止未处理完
    if (fs.existsSync(path.join(hd, '.git', 'rebase-merge')) || fs.existsSync(path.join(hd, '.git', 'rebase-apply'))) {
      return { state: 'blocked', ahead: 0, behind: 0, dirty: true, checkedAt: at };
    }
    const remotes = (await g(['remote'])).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (remotes.length === 0) {
      return { state: 'no-remote', ahead: 0, behind: 0, dirty: false, checkedAt: at };
    }
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    const branch = readKit(ws)?.assets?.branch
      || (await g(['branch', '--show-current'])).stdout.trim() || 'master';
    const dirty = !!(await g(['status', '--porcelain'])).stdout.trim();
    const fetch = await g(['fetch', remote, branch], 60_000);
    if (fetch.code !== 0) {
      return { state: 'offline', ahead: 0, behind: 0, dirty, checkedAt: at, error: (fetch.stderr || fetch.stdout).trim().slice(0, 300) };
    }
    const upstream = `${remote}/${branch}`;
    const counts = (await g(['rev-list', '--left-right', '--count', `HEAD...${upstream}`])).stdout.trim().split(/\s+/);
    const ahead = Number(counts[0]) || 0;
    const behind = Number(counts[1]) || 0;
    const state = ahead > 0 && behind > 0 ? 'diverged' : behind > 0 ? 'behind' : ahead > 0 ? 'ahead' : 'clean';
    return { state, ahead, behind, dirty, checkedAt: at };
  } catch (cause) {
    return { state: 'unknown', ahead: 0, behind: 0, dirty: false, checkedAt: at, error: cause.message };
  }
}

/** 资产仓库里 kit.json 丢失时的恢复指引；历史里也没有则回落到「尚未初始化」。
 *  sparse checkout 可能把 kit.json 排除在工作区外，先自愈再判断，避免误报「被删了」。 */
async function kitHint(wsPath) {
  const hd = harnessDir(wsPath);
  if (!fs.existsSync(path.join(hd, '.git'))) return '尚未初始化：请先运行 /hk-init';
  const rec = await recoverRepoState(hd);
  try { if (readKit(wsPath)) return '资产仓库中间状态已修复（完整检出），请重试同步。'; } catch { /* 解析失败：继续给恢复指引 */ }
  if (rec.failures.length > 0) return `资产仓库中间状态修复失败：${rec.failures[0]}`;
  return (await kitProtectionProblem(hd))
    ?? 'kit.json 解析失败（可能残留冲突标记）：可执行 cd .harness && git checkout HEAD -- kit.json 恢复';
}

/** 低频缓存的同步健康（同步返回，后台刷新）；force=true 强制后台重检。 */
/** 工作区内目录列举（新建任务「浏览…」）：拒绝越界/符号链接逃逸，过滤 .git 与 node_modules，目录优先排序。 */
export function browseDir(wsPath, rel = '') {
  const rootReal = fs.realpathSync(wsPath);
  const abs = path.resolve(wsPath, String(rel).replace(/^\/+|\/+$/g, '') || '.');
  if (!fs.existsSync(abs)) return { error: '目录不存在' };
  const absReal = fs.realpathSync(abs);
  if (absReal !== rootReal && !absReal.startsWith(rootReal + path.sep)) return { error: '目录越界' };
  if (!fs.statSync(absReal).isDirectory()) return { error: '不是目录' };
  const SKIP = new Set(['.git', 'node_modules']);
  const entries = fs.readdirSync(absReal, { withFileTypes: true })
    .filter((e) => !SKIP.has(e.name))
    .map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : (e.isFile() ? 'file' : 'other') }))
    .filter((e) => e.kind !== 'other')
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    .slice(0, 500);
  const dir = path.relative(rootReal, absReal).split(path.sep).filter(Boolean).join('/');
  return { ok: true, dir, parent: dir ? (path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir)) : null, entries };
}

export function syncHealth(ws, { force = false } = {}) {
  const cached = syncCache.get(ws);
  if (force || !cached || (!cached.inflight && Date.now() - cached.at >= SYNC_TTL_MS)) {
    if (!cached?.inflight) {
      const inflight = computeSyncHealth(ws).then((data) => {
        syncCache.set(ws, { at: Date.now(), data, inflight: null });
        return data;
      }).catch(() => cached?.data ?? null);
      syncCache.set(ws, { at: Date.now(), data: cached?.data ?? null, inflight });
    }
  }
  return syncCache.get(ws)?.data ?? { state: 'checking', ahead: 0, behind: 0, dirty: false };
}

/** 团队动态（git log，缓存 5 分钟）。 */
const activityCache = new Map();
export function teamActivity(ws, { force = false } = {}) {
  const cached = activityCache.get(ws);
  if (!force && cached && Date.now() - cached.at < SYNC_TTL_MS) return Promise.resolve(cached.data);
  const hd = harnessDir(ws);
  if (!fs.existsSync(path.join(hd, '.git'))) return Promise.resolve([]);
  return runGit(['log', '-n', '50', '--pretty=format:%h%x1f%an%x1f%ad%x1f%s', '--date=format:%Y-%m-%d %H:%M'], { cwd: hd, timeoutMs: 15_000 })
    .then((r) => {
      const entries = r.code === 0 ? parseGitLog(r.stdout) : [];
      activityCache.set(ws, { at: Date.now(), data: entries });
      return entries;
    })
    .catch(() => cached?.data ?? []);
}

// --------------------------------------------------------------- HTTP 接线
function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Binary body for local uploads, bounded before buffering grows past the limit. */
function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      total += c.length;
      if (total > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error(`单个文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
        error.code = 'too-large';
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

/**
 * Guard one panel HTTP handler with DSH Connection's Host/Origin and browser
 * authentication check. Every route is owner-private (workspace paths,
 * commands, filesystem browsing, git operations), so a route that skips this
 * can be called by any web page open in the same browser.
 *
 * Exported for the regression suite. `connection` must expose
 * `requestRejection(req)`; the caller decides whether a missing service is a
 * mount-time error. Here a missing service fails closed.
 */
export function guardPanelHandler(handler, connection) {
  return async function guardedPanelHandler(req, res, peer) {
    if (!connection) {
      return sendJson(res, 500, { ok: false, error: 'connection-unavailable' });
    }
    // DSH 0.3.x：webServer 路由默认 auth:'required'，handler 之前已完成准入并把
    // Peer 作为第三个参数传入，直接用平台结果，避免二次认证（token 交换可能一次性）。
    if (peer !== undefined) return handler(req, res, peer);
    // 自管理 handler / 旧载体：0.3.x 用 connection.admit()，0.2.x 回退 requestRejection()。
    if (typeof connection.admit === 'function') {
      let verdict;
      try {
        verdict = connection.admit(req);
      } catch {
        return sendJson(res, 500, { ok: false, error: 'connection-unavailable' });
      }
      if (!verdict || typeof verdict !== 'object') {
        return sendJson(res, 500, { ok: false, error: 'connection-unavailable' });
      }
      if ('rejection' in verdict) {
        const raw = Number(verdict.rejection);
        const status = Number.isFinite(raw) && raw >= 400 ? raw : 403;
        return sendJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' });
      }
      // DSH 0.3.x 的 PeerAdmission 成功值是 { peer: PeerScope }，不是 PeerScope 本身。
      // 同时兼容把 PeerScope 直接作为返回值的老实现。
      const peer = 'peer' in verdict ? verdict.peer : verdict;
      if (peer === undefined || peer === null) {
        return sendJson(res, 500, { ok: false, error: 'connection-unavailable' });
      }
      return handler(req, res, peer);
    }
    if (typeof connection.requestRejection === 'function') {
      const refused = connection.requestRejection(req);
      if (refused !== undefined) {
        return sendJson(res, refused, { ok: false, error: refused === 401 ? 'unauthorized' : 'forbidden' });
      }
      return handler(req, res);
    }
    return sendJson(res, 500, { ok: false, error: 'connection-unavailable' });
  };
}

const findWs = (registry, ref) => ref == null
  ? undefined
  : registry.list().find((w) => w.id === ref || workspaceDirectory(registry, w) === ref);

/**
 * 注册面板 HTTP 端点。全部服务按可选读取（非 web 组成下静默跳过）。
 * 返回 disposer 列表（调用方负责挂 ctx.effect）。
 */
export function registerPanelApi(ctx) {
  const webServer = ctx.get('webServer');
  const registry = ctx.get('workspaceRegistry');
  if (!webServer || !registry) return [];
  const agents = ctx.get('agents');
  const commands = ctx.get('commands');
  const sessionTitle = ctx.get('sessionTitle');
  const llm = ctx.get('llm');
  const connection = ctx.get('connection');
  const logger = ctx.get('logger');
  if (!connection) {
    logger?.warn?.('harness-kit: connection service unavailable; panel API not mounted');
    return [];
  }

  const disposers = [];
  const mount = (route) => {
    try {
      const guarded = typeof route.handler === 'function'
        ? { ...route, handler: guardPanelHandler(route.handler, connection) }
        : route;
      const rawDispose = webServer.register(guarded);
      // webServer 的 disposer 按 key 删除（table.delete(path)）：旧 fiber 的处置
      // 若晚于新 fiber 注册执行，会误删新注册。挂 identity 守卫——仅当表中
      // 当前条目确为本 fiber 注册的 route 对象时才真正摘除。
      const table = guarded.kind === 'exact' ? webServer.exact : webServer.prefixes;
      disposers.push(() => {
        if (table?.get?.(guarded.path) === guarded) rawDispose();
      });
    } catch (cause) {
      // 热重载残留的史前注册无法在进程内摘除；容忍复用，重启 Host 后由新代码接管。
      if (/duplicate/.test(cause.message)) {
        logger?.warn?.(`harness-kit: route ${route.path} 已被旧实例占用，沿用旧处理器（重启 Host 后刷新）`);
      } else throw cause;
    }
  };

  // ---- 自动续接引擎：人裁决（定稿 approved / 审批 1：通过）落盘后自动接力下一条命令，
  // 不再要求人手动敲 /hk-propose、/hk-apply。7s 轮询全部含 .harness 的工作区；
  // 触发需同时满足：看板闸门（PENDING/IN_PROGRESS）+ 一次性标记未落盘 +
  // 任务有会话绑定且该会话 agent 在线。失败按 5 分钟退避重试，成功才落标记。
  // kit.json 里 autoAdvance=false 可整区关闭。审批/归档本身始终是人裁决。
  const advanceBackoff = new Map(); // `${wsPath}|${task}|${hop}` → 上次尝试 ts
  let advanceRunning = false;
  const autoAdvanceTick = async () => {
    if (advanceRunning || !agents || !commands) return;
    advanceRunning = true;
    try {
      for (const w of registry.list()) {
        const ws = workspaceDirectory(registry, w);
        if (!ws) continue;
        if (!fs.existsSync(harnessDir(ws))) continue;
        let kit = null;
        try { kit = readKit(ws); } catch { continue; }
        if (kit?.autoAdvance === false) continue;
        let hops;
        try { hops = scanAutoAdvance(ws); } catch { continue; }
        const decisions = readDecisions(ws);
        for (const hop of hops) {
          // 有待裁决决策点的任务：引擎不自动重试（重试无意义且刷日志），等人在面板/会话裁决后清决策点
          if (decisions[hop.task]) continue;
          const key = `${ws}|${hop.task}|${hop.hop}`;
          if (Date.now() - (advanceBackoff.get(key) ?? 0) < 5 * 60 * 1000) continue;
          const sessionId = readTaskSessions(ws)[hop.task]?.sessionId;
          if (!sessionId) continue;
          const agent = agents.get(sessionId);
          if (!agent) continue;
          advanceBackoff.set(key, Date.now());
          try {
            const exec = await commands.execute(agent, hop.line, [], new AbortController().signal);
            if (exec?.result?.kind === 'error') {
              logger?.warn?.(`harness-kit 自动续接失败：${hop.line} → ${exec.result.text}`);
              // finish 失败不自动重试：原因（门禁/脏工作树）要人处理，重试只会每 5 分钟刷一次；
              // 面板的 waiting 提醒负责让人重跑，成功后再由人/命令清信号。
              if (hop.hop === 'finish') markAdvanceFired(ws, hop.task, hop.hop);
              continue;
            }
            markAdvanceFired(ws, hop.task, hop.hop);
            advanceBackoff.delete(key);
            logger?.info?.(`harness-kit 自动续接：${hop.task} ${hop.hop === 'propose' ? '定稿→propose' : hop.hop === 'archive' ? '审批2→archive' : hop.hop === 'finish' ? '合并完→finish' : '审批1→apply'}（${hop.line} → ${sessionId}）`);
          } catch (cause) {
            logger?.warn?.(`harness-kit 自动续接异常：${hop.line} → ${cause.message}`);
          }
        }
        // TE 环境对账：holder 越过 TE（链标 ✅/—/归档）→ 自动释放并晋升队首，
        // 向被晋升任务绑定的会话注入「轮到你了」。排队任务自己越过 TE → 自动出队。
        try {
          const board = parseBoard(fs.readFileSync(path.join(harnessDir(ws), 'tasks', 'board.md'), 'utf8')).rows;
          const { promoted } = reconcileTestEnv(ws, board);
          if (promoted) {
            const sessionId = readTaskSessions(ws)[promoted]?.sessionId;
            const agent = sessionId && agents.get(sessionId);
            if (agent) {
              try {
                await commands.execute(agent, `TE 环境已释放，已授权给本任务：请继续 TE 阶段（环境独占，直接派发 Test Engineer 即可，无需再 acquire）。`, [], new AbortController().signal);
                logger?.info?.(`harness-kit TE 环境晋升：${promoted}（→ ${sessionId}）`);
              } catch (cause) {
                logger?.warn?.(`harness-kit TE 晋升注入失败：${promoted} → ${cause.message}`);
              }
            }
          }
        } catch { /* 对账失败下轮重试 */ }
      }
    } finally {
      advanceRunning = false;
    }
  };
  const advanceTimer = setInterval(() => { void autoAdvanceTick(); }, 7000);
  if (typeof advanceTimer.unref === 'function') advanceTimer.unref();
  disposers.push(() => clearInterval(advanceTimer));

  // ---- HK 专属上下文压缩：只对本插件任务绑定的会话、只在空闲间隙、只超预算时压一次。
  // 不改 DSH 全局 compaction 配置（那是 profile 级、影响所有会话且要重启）。
  // 30s 轮一次：压缩要调一次摘要模型，不必更勤；同一会话 10 分钟冷却。
  let compactRunning = false;
  const compactAttempts = new Map();
  // 每个会话上次压缩时的「最后 assistant seq」：压缩完到下一次请求之间 contextPressure
  // 还是旧的高值，没有这一层就会把上一份摘要再摘要一遍（R5 实测 10 分钟后重压）。
  const compactDone = new Map();
  const compactTick = async () => {
    if (compactRunning) return;
    compactRunning = true;
    try {
      await compactIdleSessions({
        ctx, registry, logger, attempts: compactAttempts, lastCompacted: compactDone,
      });
    } catch (cause) {
      logger?.warn?.(`harness-kit 上下文压缩异常：${cause.message}`);
    } finally {
      compactRunning = false;
    }
  };
  const compactTimer = setInterval(() => { void compactTick(); }, 30_000);
  if (typeof compactTimer.unref === 'function') compactTimer.unref();
  disposers.push(() => clearInterval(compactTimer));

  mount({
    kind: 'exact',
    path: '/harness-kit/state',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const workspaces = [];
        for (const w of registry.list()) {
          const ws = workspaceDirectory(registry, w);
          if (!ws) continue;
          if (!fs.existsSync(harnessDir(ws))) continue;
          // 只有真正初始化过 Harness 的工作区才进面板；仅因 IM 配置等产生的 .harness/ 不算
          if (!fs.existsSync(path.join(harnessDir(ws), 'kit.json'))) continue;
          // 运行时脚本自愈：面板轮询即触发（30s 节流；有差异才写、旧文件先备份、本地改过的保留）
          healRuntimeScripts(ws);
          // 同步健康走缓存：命中立即返回，未命中后台刷新本轮先给旧值/空
          const sync = syncHealth(ws);
          const state = workspaceState(ws, { sync });
          if (!state) continue;
          const archivedSet = new Set(registry.archivedSessionIds ?? []);
          const sessions = w.sessionIds.map((id) => ({ id, live: !!agents?.get(id), archived: archivedSet.has(id) }));
          // 分支清单按需加载（/harness-kit/branches），不再阻塞 state：Windows 上
          // 每次 3s 轮询都为每个仓 spawn git 会让面板一直停在“加载中”。
          // init：初始化任务进行状态（页面关掉后重开也能看到，防止无感知重复初始化）
          workspaces.push({ id: w.id, title: w.title, ...state, sessions, init: initProgress.get(ws) ?? null });
        }
        sendJson(res, 200, { ok: true, workspaces });
      } catch (cause) {
        logger?.warn?.(`harness-kit panel state failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 新建任务模态框的分支清单：按需加载 + 60s 缓存，避免拖慢 3s 一次的 state 轮询。
  const branchCache = new Map();
  mount({
    kind: 'exact',
    path: '/harness-kit/branches',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const q = new URL(req.url, 'http://x').searchParams;
        const ws = findWs(registry, q.get('workspace'));
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const kit = readKit(workspaceDirectory(registry, ws));
        if (!kit) return sendJson(res, 404, { ok: false, error: '尚未初始化' });
        const hit = branchCache.get(workspaceDirectory(registry, ws));
        if (hit && Date.now() - hit.at < 60_000) return sendJson(res, 200, { ok: true, branches: hit.branches, cached: true });
        const branches = await listAllGitBranches(workspaceDirectory(registry, ws), kit);
        branchCache.set(workspaceDirectory(registry, ws), { at: Date.now(), branches });
        sendJson(res, 200, { ok: true, branches, cached: false });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/config',
    async handler(req, res) {
      const ref = new URL(req.url, 'http://x').searchParams.get('workspace');
      if (req.method === 'GET') {
        try {
          const ws = findWs(registry, ref);
          if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
          const kit = readKit(workspaceDirectory(registry, ws));
          if (!kit) return sendJson(res, 404, { ok: false, error: '尚未初始化' });
          const localModels = readLocalModels(workspaceDirectory(registry, ws));
          const member = readMember(workspaceDirectory(registry, ws));
          sendJson(res, 200, {
            ok: true,
            member: member ? { ...member, avatar: !!findAvatar(workspaceDirectory(registry, ws), member.slug) } : null,
            kit: {
              pack: kit.pack ?? 'ai-coding',
              hosts: kit.hosts ?? [],
              sources: kit.sources ?? [],
              models: kit.models ?? {},
              localModels,
              assets: kit.assets ?? { mode: 'local' },
              worktree: kit.worktree ?? {},
              // 流程配置（原 .harness/config.json，2026-11-18 迁入 kit.json）
              applyMode: kit.applyMode ?? 'auto',
              legacyConfig: readLegacyConfig(workspaceDirectory(registry, ws)),
            },
            // 上下文压缩设置：工作区级、本机、git 忽略（.harness/local/context.json）
            context: readContextSettings(workspaceDirectory(registry, ws)),
            contextDefaults: { autoCompact: true, budget: '20%', turnStartCompact: false },
            sync: syncHealth(workspaceDirectory(registry, ws)),
            catalog: await listModelCatalog(llm),
            presetModels: logicalModelNames(kit, localModels),
            roles: listRoles(workspaceDirectory(registry, ws), kit).map((r) => ({ role: r.role, name: r.meta?.name ?? r.role, logical: r.meta?.model ?? null, origin: r.origin })),
          });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      if (req.method === 'POST') {
        try {
          const { workspace, patch } = JSON.parse(await readBody(req) || '{}');
          const ws = findWs(registry, workspace);
          if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
          if (patch?.member !== undefined) {
            const m = patch.member;
            if (m == null || typeof m !== 'object' || typeof m.slug !== 'string' || typeof m.display !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'member 需为 {display, slug}' });
            }
            const r = setMember(workspaceDirectory(registry, ws), { display: m.display.trim(), slug: m.slug.trim() });
            if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
            return sendJson(res, 200, { ok: true, member: r.member });
          }
          if (patch?.context !== undefined) {
            const c = patch.context;
            if (c == null || typeof c !== 'object' || Array.isArray(c)) {
              return sendJson(res, 400, { ok: false, error: 'context 需为 {autoCompact?, budget?, turnStartCompact?}' });
            }
            try {
              const saved = writeContextSettings(workspaceDirectory(registry, ws), c);
              return sendJson(res, 200, { ok: true, context: saved });
            } catch (err) {
              return sendJson(res, 400, { ok: false, error: err.message });
            }
          }
          const r = updateKit(workspaceDirectory(registry, ws), patch);
          if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
          sendJson(res, 200, { ok: true });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/update-check',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        sendJson(res, 200, { ok: true, update: await checkPluginUpdate() });
      } catch (cause) {
        sendJson(res, 200, { ok: true, update: { ok: false, current: null, latest: null, updateAvailable: false, error: cause.message } });
      }
    },
  });

  // 任务运行统计：按任务会话树汇总 model/effort/token/耗时；只读元数据。
  const insightCache = new Map();
  mount({
    kind: 'exact',
    path: '/harness-kit/task-insight',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      const url = new URL(req.url, 'http://x');
      const ws = findWs(registry, url.searchParams.get('workspace'));
      if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
      const task = url.searchParams.get('task');
      if (!task) return sendJson(res, 400, { ok: false, error: '缺少 task' });
      const kit = readKit(workspaceDirectory(registry, ws));
      if (!kit) return sendJson(res, 404, { ok: false, error: '尚未初始化' });
      const key = `${workspaceDirectory(registry, ws)}::${task}`;
      const hit = insightCache.get(key);
      if (hit && Date.now() - hit.at < 10_000) return sendJson(res, 200, { ok: true, metrics: hit.metrics });
      try {
        // 已归档任务优先用归档快照：同一 PM 会话可能连续做了多个任务，实时聚合会串任务。
        const archivedTask = !fs.existsSync(path.join(harnessDir(workspaceDirectory(registry, ws)), 'deliverables', task));
        const archived = readLatestTaskMetrics(workspaceDirectory(registry, ws), task);
        let metrics;
        if (archivedTask && archived) {
          metrics = { ...archived, source: 'archive' };
        } else {
          metrics = await collectTaskMetrics(workspaceDirectory(registry, ws), kit, task, {
            sessionQuery: ctx.get('sessionQuery'),
            tokenMeter: ctx.get('tokenMeter'),
            sessions: ctx.get('sessions'),
            llm,
          });
          if (metrics.coverage === 'unavailable' && archived) metrics = { ...archived, source: 'archive' };
          if (archivedTask && (metrics.coverage === 'unavailable' || (metrics.totals?.totalTokens ?? 0) === 0)) {
            metrics = {
              ...metrics,
              notes: [...new Set([...(metrics.notes ?? []), '该任务归档时未采集到会话 usage；会话日志保存在归档人的机器上，本机无法补算'])].slice(0, 12),
            };
          }
        }
        const payload = { ...metrics, task };
        insightCache.set(key, { at: Date.now(), metrics: payload });
        sendJson(res, 200, { ok: true, metrics: payload });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 本机配置（git-ignored）发现/确认：面板化 /hk-local；确认后只为已绑定 slot 补齐。
  mount({
    kind: 'exact',
    path: '/harness-kit/local',
    async handler(req, res) {
      const ref = new URL(req.url, 'http://x').searchParams.get('workspace');
      if (req.method === 'GET') {
        const ws = findWs(registry, ref);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const kit = readKit(workspaceDirectory(registry, ws));
        if (!kit) return sendJson(res, 404, { ok: false, error: '尚未初始化' });
        try {
          const manifest = readLocalFiles(workspaceDirectory(registry, ws));
          const sources = [];
          for (const source of kit.sources ?? []) {
            if (!source?.path) continue;
            const candidates = await discoverSource(workspaceDirectory(registry, ws), source);
            const entry = manifest.sources?.[source.name] ?? {};
            const approved = [...new Set([...(Array.isArray(source.localFiles) ? source.localFiles : []), ...(Array.isArray(entry.approved) ? entry.approved : [])])];
            const skipped = Array.isArray(entry.skipped) ? entry.skipped : [];
            sources.push({
              name: source.name,
              path: source.path,
              mode: entry.mode === 'symlink' ? 'symlink' : 'copy',
              approved,
              skipped,
              candidates: candidates.map((c) => ({ path: c.path, kind: c.kind, reason: c.reason, size: c.size, pending: !approved.includes(c.path) && !skipped.includes(c.path) })),
            });
          }
          sendJson(res, 200, { ok: true, sources });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      if (req.method === 'POST') {
        try {
          const { workspace, repo, action, paths } = JSON.parse(await readBody(req) || '{}');
          const targetWs = findWs(registry, workspace);
          if (!targetWs) return sendJson(res, 404, { ok: false, error: '未知工作区' });
          if (!['approve', 'skip'].includes(action)) return sendJson(res, 400, { ok: false, error: "action 必须是 'approve' 或 'skip'" });
          const targetKit = readKit(workspaceDirectory(registry, targetWs));
          const source = (targetKit?.sources ?? []).find((s) => s.name === repo);
          if (!source) return sendJson(res, 404, { ok: false, error: `未知子工程：${repo ?? '?'}` });
          const candidates = await discoverSource(workspaceDirectory(registry, targetWs), source);
          const valid = new Set(candidates.map((c) => c.path));
          const manifest = readLocalFiles(workspaceDirectory(registry, targetWs));
          const entry = manifest.sources?.[repo] ?? {};
          const approved = new Set(Array.isArray(entry.approved) ? entry.approved : []);
          const skipped = new Set(Array.isArray(entry.skipped) ? entry.skipped : []);
          const requested = Array.isArray(paths) && paths.length > 0 ? paths : candidates.map((c) => c.path);
          const chosen = [...new Set(requested)].filter((p) => valid.has(p));
          if (chosen.length === 0) return sendJson(res, 400, { ok: false, error: '没有有效的候选路径' });
          for (const p of chosen) {
            if (action === 'approve') { approved.add(p); skipped.delete(p); }
            else { skipped.add(p); approved.delete(p); }
          }
          manifest.sources[repo] = { ...entry, approved: [...approved], skipped: [...skipped], updatedAt: new Date().toISOString() };
          writeLocalFiles(workspaceDirectory(registry, targetWs), manifest);
          const notes = action === 'approve' ? await provisionAllSlots(workspaceDirectory(registry, targetWs), [source]) : [];
          sendJson(res, 200, { ok: true, notes });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    },
  });

  // 新建任务「浏览…」：工作区内目录列举（仅供选文件；拒绝越界/符号链接逃逸；过滤 .git 与 node_modules）
  mount({
    kind: 'exact',
    path: '/harness-kit/browse',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const q = new URL(req.url, 'http://x').searchParams;
        const ws = findWs(registry, q.get('workspace'));
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const r = browseDir(workspaceDirectory(registry, ws), q.get('dir') ?? '');
        if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
        sendJson(res, 200, r);
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 新建任务「上传文件…」：浏览器把本地文件流式暂存到 .harness/local/staging/，
  // /hk-new 再从暂存路径拷入任务 inputs/。暂存目录被 .harness/.gitignore 的 local/ 排除。
  mount({
    kind: 'exact',
    path: '/harness-kit/stage',
    async handler(req, res) {
      try {
        const q = new URL(req.url, 'http://x').searchParams;
        const ws = findWs(registry, q.get('workspace'));
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const batch = q.get('batch') ?? '';
        if (req.method === 'DELETE') {
          clearStage(workspaceDirectory(registry, ws), batch);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        const declared = Number(req.headers?.['content-length'] ?? 0);
        if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
          return sendJson(res, 413, { ok: false, error: `单个文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB 上限` });
        }
        const buffer = await readBodyBuffer(req, MAX_UPLOAD_BYTES);
        const saved = stageUpload(workspaceDirectory(registry, ws), { batch, name: q.get('name') ?? 'upload', buffer });
        sendJson(res, 201, { ok: true, ...saved });
      } catch (cause) {
        sendJson(res, cause.code === 'too-large' ? 413 : 400, { ok: false, error: cause.message });
      }
    },
  });

  // 环境预检：向导打开时检查 git / Python 3，缺失项返回对应平台的安装命令。
  mount({
    kind: 'exact',
    path: '/harness-kit/env',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        sendJson(res, 200, { ok: true, ...(await checkEnvironment()) });
      } catch (cause) {
        logger?.warn?.(`harness-kit env check failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/activity',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const ref = new URL(req.url, 'http://x').searchParams.get('workspace');
        const ws = findWs(registry, ref);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        sendJson(res, 200, { ok: true, entries: await teamActivity(workspaceDirectory(registry, ws)) });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/sync',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, allowDeletions } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        let kit = null;
        try { kit = readKit(workspaceDirectory(registry, ws)); } catch { kit = null; }
        if (!kit) {
          const hint = await kitHint(workspaceDirectory(registry, ws));
          try { kit = readKit(workspaceDirectory(registry, ws)); } catch { kit = null; }
          if (!kit) return sendJson(res, 404, { ok: false, error: hint });
        }
        const r = await syncAssets(workspaceDirectory(registry, ws), kit, { allowDeletions: allowDeletions === true });
        syncCache.delete(workspaceDirectory(registry, ws)); // 同步后强制下次重检
        sendJson(res, r.kind === 'success' ? 200 : 409, { ok: r.kind === 'success', text: r.text });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/sync/preview',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const r = await previewSync(workspaceDirectory(registry, ws));
        sendJson(res, r.kind === 'success' ? 200 : 409, { ok: r.kind === 'success', text: r.text, preview: r.preview });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/sync/apply',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, mode = 'commit', paths = null, allowDeletions } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        let kit = null;
        try { kit = readKit(workspaceDirectory(registry, ws)); } catch { kit = null; }
        if (!kit) {
          const hint = await kitHint(workspaceDirectory(registry, ws));
          try { kit = readKit(workspaceDirectory(registry, ws)); } catch { kit = null; }
          if (!kit) return sendJson(res, 404, { ok: false, error: hint });
        }
        if (mode !== 'pull' && mode !== 'commit') return sendJson(res, 400, { ok: false, error: 'mode 必须是 pull 或 commit' });
        if (mode === 'pull' && paths !== null) return sendJson(res, 400, { ok: false, error: '拉取模式不接受 paths' });
        const r = mode === 'pull'
          ? await pullAssets(workspaceDirectory(registry, ws), kit)
          : await syncAssets(workspaceDirectory(registry, ws), kit, { allowDeletions: allowDeletions === true, paths });
        syncCache.delete(workspaceDirectory(registry, ws));
        sendJson(res, r.kind === 'success' ? 200 : 409, { ok: r.kind === 'success', text: r.text });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 认领迁移（②）：把遗留 board.md 里的进行中任务行搬到本人分片；DONE 历史行永不迁移。
  mount({
    kind: 'exact',
    path: '/harness-kit/claim-board',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, tasks: wanted } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const member = readMember(workspaceDirectory(registry, ws));
        if (!member) return sendJson(res, 400, { ok: false, error: '尚未设置成员名' });
        if (!Array.isArray(wanted) || wanted.length === 0) return sendJson(res, 400, { ok: false, error: '缺少要认领的任务列表' });
        const names = new Set(wanted.map((x) => String(x ?? '').trim()).filter(Boolean));
        const legacyFile = path.join(harnessDir(workspaceDirectory(registry, ws)), 'tasks', 'board.md');
        if (!fs.existsSync(legacyFile)) return sendJson(res, 200, { ok: true, moved: [] });
        const text = fs.readFileSync(legacyFile, 'utf8');
        const lines = text.split('\n');
        const moved = [];
        const kept = [];
        for (const line of lines) {
          const m = line.match(/^\|\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s*\|/);
          const name = m?.[1];
          const isHeader = name === '任务名' || (name && !name.trim('-: '));
          if (!name || isHeader || !names.has(name)) { kept.push(line); continue; }
          const cells = splitBoardRow(line);
          if (cells[1] === 'DONE') { kept.push(line); continue; } // 已完成历史行留在遗留看板
          moved.push({ task: name, line });
        }
        if (moved.length === 0) return sendJson(res, 200, { ok: true, moved: [] });
        const shardDir = path.join(harnessDir(workspaceDirectory(registry, ws)), 'tasks', member.slug);
        const shardFile = path.join(shardDir, 'board.md');
        fs.mkdirSync(shardDir, { recursive: true });
        let shard = fs.existsSync(shardFile) ? fs.readFileSync(shardFile, 'utf8') : null;
        if (!shard) {
          // 从遗留看板提取表头/分隔线/引用块作为分片骨架，不带数据行。
          shard = fs.readFileSync(legacyFile, 'utf8')
            .split('\n')
            .filter((l) => !l.startsWith('|') || l.includes('任务名') || /^\|[-: |]+\|$/.test(l.trim()))
            .join('\n');
        }
        const shardLines = shard.split('\n');
        let lastRow = -1;
        for (let i = 0; i < shardLines.length; i += 1) if (shardLines[i].startsWith('|')) lastRow = i;
        shardLines.splice(lastRow + 1, 0, ...moved.map((x) => x.line));
        fs.writeFileSync(shardFile, shardLines.join('\n'), 'utf8');
        fs.writeFileSync(legacyFile, kept.join('\n'), 'utf8');
        sendJson(res, 200, { ok: true, moved: moved.map((x) => x.task) });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 人工验收放行（面板按钮）：写 test-report PASS 门禁记录。门禁只读记录；
  // 归档报告正文保留原判定，人工放行原因由记录备注承载。
  mount({
    kind: 'exact',
    path: '/harness-kit/approve',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, task, note } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const member = readMember(workspaceDirectory(registry, ws));
        if (!member) return sendJson(res, 400, { ok: false, error: '尚未设置成员名' });
        const name = String(task ?? '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return sendJson(res, 400, { ok: false, error: '任务名非法' });
        const dir = path.join(harnessDir(workspaceDirectory(registry, ws)), 'deliverables', name);
        if (!fs.existsSync(dir)) return sendJson(res, 404, { ok: false, error: `任务 ${name} 的活目录不存在（已归档的任务无需放行）` });
        if (!fs.existsSync(path.join(dir, 'test-report.md'))) {
          return sendJson(res, 400, { ok: false, error: '该任务没有 test-report.md：fix 轻量流程不需要人工验收放行' });
        }
        const record = writeVerdict(workspaceDirectory(registry, ws), name, {
          gate: 'test-report',
          verdict: 'PASS',
          by: `human:${member.slug}`,
          source: 'human',
          note: String(note ?? '').trim() || '面板人工验收通过',
          evidence: ['test-report.md'],
        });
        writeLocalAudit(workspaceDirectory(registry, ws), { task: name, gate: 'test-report', verdict: 'PASS', by: `human:${member.slug}`, session: null, quote: null });
        return sendJson(res, 200, { ok: true, record });
      } catch (cause) {
        return sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 成员头像（可选）：GET 读图（团队共享，看板卡片用）；POST 上传（仅 jpg/jpeg/png，≤2MB）；
  // DELETE 删除（回退名首字母）。存 tasks/<slug>/avatar.<ext>，随资产仓库同步。
  mount({
    kind: 'exact',
    path: '/harness-kit/member-avatar',
    async handler(req, res) {
      try {
        const url = new URL(req.url, 'http://x');
        const ws = findWs(registry, url.searchParams.get('workspace'));
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        if (req.method === 'GET') {
          const slug = url.searchParams.get('slug') ?? readMember(workspaceDirectory(registry, ws))?.slug;
          const hit = slug ? findAvatar(workspaceDirectory(registry, ws), slug) : null;
          if (!hit) return sendJson(res, 404, { ok: false, error: '无头像' });
          const body = fs.readFileSync(hit.file);
          res.writeHead(200, {
            'content-type': hit.ext === 'png' ? 'image/png' : 'image/jpeg',
            'cache-control': 'no-cache',
          });
          return res.end(body);
        }
        if (req.method === 'POST') {
          const member = readMember(workspaceDirectory(registry, ws));
          if (!member) return sendJson(res, 400, { ok: false, error: '尚未设置成员名' });
          const declared = Number(req.headers?.['content-length'] ?? 0);
          if (Number.isFinite(declared) && declared > AVATAR_MAX_BYTES) {
            return sendJson(res, 413, { ok: false, error: '头像超过 2 MB 上限' });
          }
          const buffer = await readBodyBuffer(req, AVATAR_MAX_BYTES);
          const r = saveAvatar(workspaceDirectory(registry, ws), member.slug, buffer);
          if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
          return sendJson(res, 200, { ok: true, ext: r.ext });
        }
        if (req.method === 'DELETE') {
          const member = readMember(workspaceDirectory(registry, ws));
          if (!member) return sendJson(res, 400, { ok: false, error: '尚未设置成员名' });
          return sendJson(res, 200, { ok: true, removed: removeAvatar(workspaceDirectory(registry, ws), member.slug) });
        }
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      } catch (cause) {
        sendJson(res, cause.code === 'too-large' ? 413 : 500, { ok: false, error: cause.message });
      }
    },
  });

  // 临时排障（2026-11-13，「继续推进跳转异常」）：命令路由关键步骤落盘，事后可回放点击链路。
  const dbg = (obj) => {
    try {
      fs.appendFileSync('/tmp/hk-command-debug.log',
        JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
    } catch { /* 排障日志失败不阻断 */ }
  };

  mount({
    kind: 'exact',
    path: '/harness-kit/command',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, line, sessionId } = JSON.parse(await readBody(req) || '{}');
        dbg({ ev: 'recv', workspace, line, sessionId: sessionId ?? null });
        if (typeof line !== 'string' || !line.startsWith('/hk-')) {
          return sendJson(res, 400, { ok: false, error: '仅允许 /hk-* 命令' });
        }
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        let found;
        if (typeof sessionId === 'string' && sessionId) {
          // 定向注入（立项专属会话）：新建会话的 agent 注册有延迟，轮询等待就绪（≤15s）
          const deadline = Date.now() + 15000;
          let agent = agents?.get(sessionId);
          while (!agent && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 300));
            agent = agents?.get(sessionId);
          }
          if (agent) found = { id: sessionId, agent };
        } else {
          // 优先有活 agent 的会话（最近注册优先）
          found = [...ws.sessionIds].reverse().map((id) => ({ id, agent: agents?.get(id) })).find((x) => x.agent);
        }
        if (!found) {
          dbg({ ev: 'no-agent', directed: !!sessionId, wsSessions: [...ws.sessionIds] });
          return sendJson(res, 409, {
            ok: false,
            error: sessionId ? '目标会话尚未就绪，请稍后重试' : '该工作区没有活动会话，请先打开一个会话再操作',
          });
        }
        dbg({ ev: 'pick', directed: !!sessionId, picked: found.id });
        // execute 返回 CommandExecution|undefined（语法/名称未解析时 undefined，且不落任何日志）；
        // 必须检查 result.kind——handler 失败（如任务撞名）时把真实错误透传给面板，
        // 否则用户只看到「已发送」而会话里什么都没发生。
        //
        // DSH 命令注册表只接受 success / error，自定义 decision kind 会在 normalizeResult
        // 抛 TypeError。结构化决策点改为：handler 返回 error + 把 options 落到 decisions.json，
        // 这里对比执行前后的决策台账，还原成面板可点选项。
        const beforeDecisions = readDecisions(workspaceDirectory(registry, ws));
        const commandTask = line.match(/^\/hk-(?:fix|apply)\s+([A-Za-z0-9][A-Za-z0-9_-]*)/)?.[1];
        const exec = await commands.execute(found.agent, line, [], new AbortController().signal);
        dbg({ ev: 'exec', sessionId: found.id, execUndefined: !exec, resultKind: exec?.result?.kind ?? null });
        if (!exec) {
          return sendJson(res, 400, { ok: false, error: `命令未注册或无法解析：${line}`, sessionId: found.id });
        }
        const afterDecisions = readDecisions(workspaceDirectory(registry, ws));
        const decisionEntry = commandTask
          ? afterDecisions[commandTask]
          : Object.entries(afterDecisions).find(([t, d]) => JSON.stringify(beforeDecisions[t]) !== JSON.stringify(d))?.[1];
        if (decisionEntry) {
          // 结构化决策点：面板渲染可点选项（不登记绑定——命令未成功执行）
          return sendJson(res, 200, {
            ok: false, decision: true, code: decisionEntry.code,
            text: decisionEntry.text, options: decisionEntry.options, sessionId: found.id,
          });
        }
        if (exec.result?.kind === 'error') {
          return sendJson(res, 200, { ok: false, error: exec.result.text || '命令执行失败', sessionId: found.id });
        }
        // 任务↔会话绑定：命令成功才登记；命令行可解析出 ASCII 任务名即登记（--auto 自动命名场景由后续 hk-propose/apply 补绑）
        const boundTask = line.match(/^\/hk-(?:new|fix|propose|apply|archive)\s+([A-Za-z0-9][A-Za-z0-9_-]*)/)?.[1];
        if (boundTask) {
          try { recordTaskSession(workspaceDirectory(registry, ws), boundTask, found.id); } catch { /* 绑定失败不阻断命令 */ }
        }
        // 立项会话命名：hk-new/hk-fix 成功后把会话标题固定为任务名（user 源，后续自动标题生成不再覆盖）。
        // --auto 场景命令行没有任务名，从成功文本的 **task** 提取。
        if (/^\/hk-(?:new|fix)\s/.test(line)) {
          const named = boundTask || exec.result?.text?.match(/\*\*([A-Za-z0-9][A-Za-z0-9_-]*)\*\*/)?.[1];
          if (named && found.agent?.session) {
            try { sessionTitle?.rename(found.agent.session, named); } catch { /* 命名失败不阻断命令 */ }
          }
        }
        sendJson(res, 200, { ok: true, line, sessionId: found.id, text: exec.result?.text });
        // 归档兜底（2026-11-13 定位）：绑定会话被归档后，客户端 openSession 选中它会被
        // 导航效应立刻清回空白「新会话」视图（归档会话在侧栏隐藏），表现为「跳到一个空白
        // 新对话窗」。命令成功即视为用户关注该会话，这里幂等取消归档；放在响应之后，
        // 不影响时延，失败只记日志。
        if (registry.archivedSessionIds?.includes?.(found.id)) {
          registry.unarchiveSession(found.id).catch((e) => logger?.warn?.(`harness-kit unarchive failed: ${e.message}`));
        }
      } catch (cause) {
        logger?.warn?.(`harness-kit panel command failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // 临时排障端点：客户端把跳转步骤（hasLiveSession/openSession 结果）回报到同一日志文件。
  mount({
    kind: 'exact',
    path: '/harness-kit/debug-log',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        dbg({ ev: 'client', ...body });
      } catch { /* 忽略坏包 */ }
      sendJson(res, 200, { ok: true });
    },
  });

  mount({
    kind: 'exact',
    path: '/harness-kit/bind-session',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, task, sessionId } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        if (typeof task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(task)) {
          return sendJson(res, 400, { ok: false, error: '任务名非法' });
        }
        if (typeof sessionId !== 'string' || !sessionId) {
          return sendJson(res, 400, { ok: false, error: 'sessionId 缺失' });
        }
        recordTaskSession(workspaceDirectory(registry, ws), task, sessionId);
        sendJson(res, 200, { ok: true });
      } catch (cause) {
        logger?.warn?.(`harness-kit bind-session failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // ------------------------------------------------------- 工作区开通/初始化（面板向导）
  // inspect：目录预检（打开/新建向导共用，返回是否 Harness 工作区与注册状态）
  mount({
    kind: 'exact',
    path: '/harness-kit/workspace/inspect',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const info = inspectDir(body.path);
        const registered = info.path ? findWs(registry, info.path) : undefined;
        sendJson(res, 200, {
          ok: true,
          inspect: info,
          registered: registered ? { id: registered.id, title: registered.title, path: workspaceDirectory(registry, registered) } : null,
        });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // create：把任意已存在目录注册为 DSH 工作区（新建向导第一步；不建目录、不写资产）
  mount({
    kind: 'exact',
    path: '/harness-kit/workspace/create',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const wsPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!wsPath || !path.isAbsolute(wsPath)) return sendJson(res, 400, { ok: false, error: 'path 必须是绝对路径' });
        const info = inspectDir(wsPath);
        if (!info.exists) return sendJson(res, 400, { ok: false, error: `目录不存在：${wsPath}` });
        if (!info.isDir) return sendJson(res, 400, { ok: false, error: `不是目录：${wsPath}` });
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined;
        const w = await registry.create(wsPath, title);
        const workspaceDir = workspaceDirectory(registry, w) ?? wsPath;
        sendJson(res, 200, { ok: true, workspace: { id: w.id, title: w.title, path: workspaceDir }, inspect: inspectDir(workspaceDir) });
      } catch (cause) {
        logger?.warn?.(`harness-kit workspace create failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // open：打开已有 Harness 工作区——必须含可解析的 .harness/kit.json，否则 409
  mount({
    kind: 'exact',
    path: '/harness-kit/workspace/open',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const wsPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!wsPath || !path.isAbsolute(wsPath)) return sendJson(res, 400, { ok: false, error: 'path 必须是绝对路径' });
        const info = inspectDir(wsPath);
        if (!info.exists) return sendJson(res, 400, { ok: false, error: `目录不存在：${wsPath}` });
        if (!info.isDir) return sendJson(res, 400, { ok: false, error: `不是目录：${wsPath}` });
        if (!info.hasKit) {
          return sendJson(res, 409, { ok: false, code: 'not-harness', error: '该目录不是 Harness 工作区：缺少 .harness/kit.json（可改用「新建工作区」并在此目录初始化）', inspect: info });
        }
        if (info.kitError) {
          return sendJson(res, 409, { ok: false, code: 'kit-corrupt', error: `.harness/kit.json 解析失败：${info.kitError}`, inspect: info });
        }
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined;
        const w = await registry.create(wsPath, title);
        sendJson(res, 200, { ok: true, workspace: { id: w.id, title: w.title, path: workspaceDirectory(registry, w) ?? wsPath }, inspect: info });
      } catch (cause) {
        logger?.warn?.(`harness-kit workspace open failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // init：在已注册工作区上执行 /hk-init 等价物化（幂等），可附带登记子工程（/hk-setup --add 等价）。
  // body: {workspace, assets?: {mode:'local'|'init'|'url', url?, branch?}, sources?: [{url, name?, path?, role?, branch?}]}
  mount({
    kind: 'exact',
    path: '/harness-kit/workspace/init',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, body.workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区（请先在 DSH 注册该目录）' });
        let assets;
        let branch;
        if (body.assets != null) {
          const a = body.assets;
          if (!a || typeof a !== 'object' || !['local', 'init', 'url'].includes(a.mode)) {
            return sendJson(res, 400, { ok: false, error: 'assets.mode 必须是 local/init/url' });
          }
          if (a.mode === 'url') {
            const url = typeof a.url === 'string' ? a.url.trim() : '';
            if (!url) return sendJson(res, 400, { ok: false, error: 'assets.mode=url 时必须提供 assets.url' });
            assets = url;
          } else {
            assets = a.mode;
          }
          branch = typeof a.branch === 'string' && a.branch.trim() ? a.branch.trim() : undefined;
        }
        const sources = [];
        if (body.sources != null) {
          if (!Array.isArray(body.sources)) return sendJson(res, 400, { ok: false, error: 'sources 必须是数组' });
          for (const s of body.sources) {
            if (!s || typeof s !== 'object') return sendJson(res, 400, { ok: false, error: 'sources 元素必须是对象' });
            const url = typeof s.url === 'string' ? s.url.trim() : '';
            if (!url) return sendJson(res, 400, { ok: false, error: '每个子工程必须提供 url' });
            const sourceBranch = typeof s.branch === 'string' ? s.branch.trim() : '';
            if (!sourceBranch) {
              const label = (typeof s.name === 'string' && s.name.trim()) || url;
              return sendJson(res, 400, { ok: false, error: `子工程 ${label} 必须填写分支（如 dev）；分支为空时不会创建并克隆子工程` });
            }
            const spec = { url, branch: sourceBranch };
            for (const k of ['name', 'path', 'role', 'branch']) {
              if (typeof s[k] === 'string' && s[k].trim()) spec[k] = s[k].trim();
            }
            if (spec.path) {
              const abs = path.resolve(workspaceDirectory(registry, ws), spec.path);
              if (abs !== workspaceDirectory(registry, ws) && !abs.startsWith(workspaceDirectory(registry, ws) + path.sep)) {
                return sendJson(res, 400, { ok: false, error: `子工程路径越界：${spec.path}` });
              }
            }
            sources.push(spec);
          }
        }
        // 异步任务化（2026-11-17）：初始化可能持续十几分钟（大仓克隆），不能挂在单个
        // HTTP 请求上——页面刷新/重载会掐断请求，前端只看到 "Failed to fetch" 而任务其实在跑。
        // 改为：POST 立即返回 started，后台执行 + 进度端点轮询；刷新页面不影响任务完成。
        const prevJob = initProgress.get(workspaceDirectory(registry, ws));
        if (prevJob && !prevJob.done) {
          return sendJson(res, 409, { ok: false, error: '该工作区初始化已在进行中，请等待完成（可刷新页面，任务不受影响）' });
        }
        initProgress.set(workspaceDirectory(registry, ws), { stage: '准备', detail: '校验参数', startedAt: Date.now(), done: false, error: null, result: null });
        void (async () => {
          const setP = (patch) => {
            initProgress.set(workspaceDirectory(registry, ws), { ...(initProgress.get(workspaceDirectory(registry, ws)) ?? {}), ...patch });
          };
          try {
            const r = await runInit(workspaceDirectory(registry, ws), {
              assets, branch, sources,
              onProgress: (p) => setP({ stage: p.stage, detail: p.detail, done: false, error: null }),
            });
            if (!r.ok) {
              logger?.warn?.(`harness-kit init failed for ${workspaceDirectory(registry, ws)}: ${String(r.error).replace(/\s+/g, ' ').slice(0, 400)}`);
              setP({ stage: '失败', detail: '', done: true, error: r.error });
              return;
            }
            setP({
              stage: '完成', detail: '', done: true, error: null, finishedAt: Date.now(),
              result: {
                report: formatInitReport(r),
                created: r.created,
                kept: r.kept,
                scanned: r.scanned,
                warnings: r.warnings,
                verification: r.verification ?? null,
                sources: r.kit.sources,
                sourceErrors: r.sourceReports.filter((x) => !x.ok).map((x) => x.error),
              },
            });
          } catch (cause) {
            setP({ stage: '失败', detail: '', done: true, error: String(cause?.message ?? cause) });
          }
        })();
        return sendJson(res, 200, { ok: true, started: true, workspace: ws.id });
      } catch (cause) {
        logger?.warn?.(`harness-kit workspace init failed: ${cause.message}`);
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // IM 通知配置：读取/保存 .harness/local/im-config.json
  mount({
    kind: 'exact',
    path: '/harness-kit/im-config',
    async handler(req, res) {
      const ref = new URL(req.url, 'http://x').searchParams.get('workspace');
      if (req.method === 'GET') {
        const ws = findWs(registry, ref);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        try {
          const config = readImConfig(workspaceDirectory(registry, ws));
          sendJson(res, 200, { ok: true, config });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      if (req.method === 'POST') {
        try {
          const { workspace, config } = JSON.parse(await readBody(req) || '{}');
          const ws = findWs(registry, workspace);
          if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
          if (!config || typeof config !== 'object') return sendJson(res, 400, { ok: false, error: 'config 必须是对象' });
          writeImConfig(workspaceDirectory(registry, ws), config);
          appendImAudit(workspaceDirectory(registry, ws), { type: 'config-saved', result: 'ok' });
          sendJson(res, 200, { ok: true });
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: cause.message });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    },
  });

  // 飞书 Open ID 一键获取：用 App ID/Secret 换 tenant_access_token，再列应用可见用户。
  // 需要应用开通 contact:contact.base:readonly（或 contact:contact:readonly）。
  mount({
    kind: 'exact',
    path: '/harness-kit/im-feishu-openid',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { appId, appSecret } = JSON.parse(await readBody(req) || '{}');
        if (typeof appId !== 'string' || !appId.trim() || typeof appSecret !== 'string' || !appSecret.trim()) {
          return sendJson(res, 400, { ok: false, error: '请先填写 App ID 和 App Secret' });
        }
        const timeout = AbortSignal.timeout(12000);
        const tokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ app_id: appId.trim(), app_secret: appSecret.trim() }),
          signal: timeout,
        });
        const token = await tokenRes.json();
        if (token.code !== 0 || !token.tenant_access_token) {
          const explained = explainFeishuTokenError(token);
          const detail = token.msg ?? token.error ?? `code ${token.code ?? tokenRes.status}`;
          return sendJson(res, 400, {
            ok: false,
            code: Number.isFinite(explained.code) ? explained.code : undefined,
            error: `获取 tenant_access_token 失败（code ${token.code ?? tokenRes.status}）：${detail}${explained.hint ? `\n${explained.hint}` : ''}`,
          });
        }
        const usersRes = await fetch('https://open.feishu.cn/open-apis/contact/v3/users?page_size=20&user_id_type=open_id', {
          headers: { authorization: `Bearer ${token.tenant_access_token}` },
          signal: AbortSignal.timeout(12000),
        });
        const users = await usersRes.json();
        if (users.code !== 0) {
          const hint = /99991672|permission|scope/i.test(String(users.msg ?? ''))
            ? '请到「权限管理」开通 contact:contact.base:readonly（或 contact:contact:readonly）后重新发布应用'
            : '';
          return sendJson(res, 400, { ok: false, error: `获取用户失败：${users.msg ?? users.code}${hint ? `。${hint}` : ''}` });
        }
        const items = users.data?.items ?? [];
        if (items.length === 0) {
          return sendJson(res, 404, { ok: false, error: '应用可见范围内没有用户。请确认应用可用范围包含你自己，或先给机器人发一条私聊消息' });
        }
        // 优先选当前应用创建者/第一个可见用户；返回完整列表供 UI 选择
        const first = items[0];
        sendJson(res, 200, {
          ok: true,
          openId: first.open_id,
          name: first.name ?? null,
          users: items.slice(0, 20).map((u) => ({ openId: u.open_id, name: u.name ?? null })),
        });
      } catch (cause) {
        const message = cause?.name === 'TimeoutError' || cause?.name === 'AbortError'
          ? '请求飞书超时，请检查网络后重试'
          : (cause?.message ?? String(cause));
        sendJson(res, 500, { ok: false, error: message });
      }
    },
  });

  // IM 测试发送：验证飞书配置是否正确
  mount({
    kind: 'exact',
    path: '/harness-kit/im-test',
    async handler(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      try {
        const { workspace, channel } = JSON.parse(await readBody(req) || '{}');
        const ws = findWs(registry, workspace);
        if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
        const config = readImConfig(workspaceDirectory(registry, ws));
        const channelConfig = config.channels?.[channel];
        if (!channelConfig) return sendJson(res, 400, { ok: false, error: `未知渠道：${channel}` });
        if (channel === 'feishu') {
          if (!channelConfig.appId || !channelConfig.appSecret) {
            return sendJson(res, 400, { ok: false, error: '飞书配置缺少 appId 或 appSecret' });
          }
          // 测试允许在“未启用”状态下进行：临时只启用该渠道，避免必须先去 UI 勾选
          const testConfig = {
            ...config,
            channels: Object.fromEntries(Object.entries(config.channels).map(([key, value]) => [
              key, key === channel ? { ...value, enabled: true } : { ...value, enabled: false },
            ])),
          };
          const bridge = new ApprovalBridge({ ws: workspaceDirectory(registry, ws), logger, userQuestions: null, config: testConfig });
          try {
            await bridge.init();
            const transport = bridge.transports.get('feishu');
            if (!transport) return sendJson(res, 500, { ok: false, error: '飞书 transport 未初始化' });
            const target = channelConfig.targetOpenId;
            if (!target) return sendJson(res, 400, { ok: false, error: '未绑定目标用户（请先给机器人发一条消息）' });
            const card = JSON.stringify({
              config: { wide_screen_mode: true },
              header: { title: { tag: 'plain_text', content: 'Harness Kit 测试' }, template: 'blue' },
              elements: [{ tag: 'div', text: { tag: 'lark_md', content: '这是一条测试消息，如果你看到它，说明飞书配置正确。' } }],
            });
            const messageId = await transport.sendCard(target, card);
            sendJson(res, 200, { ok: true, messageId });
          } finally {
            await bridge.dispose().catch(() => {});
          }
          return;
        }
        sendJson(res, 400, { ok: false, error: `渠道 ${channel} 暂不支持测试` });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  // IM 审计日志
  mount({
    kind: 'exact',
    path: '/harness-kit/im-audit',
    async handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      const ref = new URL(req.url, 'http://x').searchParams.get('workspace');
      const ws = findWs(registry, ref);
      if (!ws) return sendJson(res, 404, { ok: false, error: '未知工作区' });
      try {
        const entries = readImAudit(workspaceDirectory(registry, ws), 100);
        sendJson(res, 200, { ok: true, entries });
      } catch (cause) {
        sendJson(res, 500, { ok: false, error: cause.message });
      }
    },
  });

  logger?.info?.('harness-kit: M4b panel API mounted (state/config/activity/sync/command/bind-session/workspace-inspect/create/open/init/im-config/im-test/im-audit)');
  return disposers;
}
