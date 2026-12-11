// Task/gate state derived from the workspace: the guard reads these facts
// instead of a session state machine, so reloads and forks stay consistent.
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, protectedSourcePaths } from './paths.js';
import { approval1State, qualityGateState } from './gates.js';
import { parseBoardTable } from './board.js';
import { readBoardSources, readTaskClaims, memberIdentities } from './members.js';

// Full-flow unlock = approval 1. New flow records it via `/hk approve approval-1`
// (kernel/verdicts.js); legacy proposal.md prose is the fallback, both via gates.js.
// M2: fix直通 unlocks on the quality-gate verdict (record via `/hk approve quality-gate`,
// legacy bugfix.md prose as fallback); full flow unlocks on approval 1.
// A full-flow bugfix.md (BA-written, "## 结论" PASS) has no verdict line, so
// the two docs must not be checked interchangeably.
const FIX_DOC = 'bugfix.md';

/** Active task dirs under .harness/deliverables (excluding _archive, _template, dotfiles). */
export function activeTasks(ws) {
  const dir = path.join(harnessDir(ws), 'deliverables');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
    .map((e) => e.name);
}

/**
 * A task is "planning" while its planning doc exists without the recorded
 * human gate. Full flow (proposal.md present) → approval 1; fix直通 → verdict.
 * proposal.md takes precedence: a full-flow bugfix profile writes both docs,
 * and only the proposal approval gate applies.
 */
export function taskIsPlanning(ws, task) {
  const dir = path.join(harnessDir(ws), 'deliverables', task);
  const proposalFile = path.join(dir, 'proposal.md');
  const hasProposal = fs.existsSync(proposalFile);
  const file = hasProposal ? proposalFile : path.join(dir, FIX_DOC);
  if (!fs.existsSync(file)) return false;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return true; // unreadable planning doc → stay locked
  }
  const unlocked = hasProposal
    ? approval1State(ws, task, text) === 'APPROVED'
    : qualityGateState(ws, task, text) !== null;
  return !unlocked;
}

const normId = (v) => String(v ?? '').trim().toLowerCase();

/**
 * 任务 → 归属标识集合，两路来源：
 *  - 成员看板分片首列（slug）：PM 更新看板时写，随 /hk-sync 到本机；
 *  - `tasks/claims.json` 认领人（git user.name，如 leo / liangjingjie）：
 *    任务创建时就写，是跨机器最早可见的归属线索。
 * 只看看板会漏掉「别人刚建、分片还没同步」的任务，退化成归属不明 → 全局锁
 * （2026-12-11 R6 事故：apps-component-phm-alarm-2 只有 claims 没有分片行）。
 */
function taskOwners(ws) {
  const owners = new Map();
  const add = (task, id) => {
    const id2 = normId(id);
    if (!task || !id2) return;
    if (!owners.has(task)) owners.set(task, new Set());
    owners.get(task).add(id2);
  };
  for (const src of readBoardSources(ws)) {
    if (!src.slug) continue; // 遗留 tasks/board.md 没有归属
    let text = '';
    try { text = fs.readFileSync(src.file, 'utf8'); } catch { continue; }
    for (const row of parseBoardTable(text).rows) add(row.task, src.slug);
  }
  for (const [task, by] of readTaskClaims(ws)) add(task, by);
  return owners;
}

/**
 * 规划中（planning）的任务列表。
 * 给了 member 时只返回「本成员或归属不明」的任务：别人分片里还没过审批的任务
 * 不该拦住本成员的开发（共享资产仓库里，成员 A 的草稿会让成员 B 全局锁死）。
 * 归属同时看板行与 claims 认领（认领写得更早）；两路都没有才保守算数。
 */
export function planningTasks(ws, { member = null } = {}) {
  const me = member ? new Set([normId(member), ...memberIdentities(ws)]) : null;
  const owners = me ? taskOwners(ws) : null;
  return activeTasks(ws).filter((task) => {
    if (!taskIsPlanning(ws, task)) return false;
    if (!me) return true;
    const set = owners.get(task);
    if (!set || set.size === 0) return true; // 归属不明（既无分片行也无认领记录）
    return [...set].some((id) => me.has(id));
  });
}

/**
 * Source paths currently locked by the Bootstrap red line: non-empty while
 * an active task that belongs to this member is still in planning.
 */
export function lockedSourcePaths(ws, kit, opts = {}) {
  return planningTasks(ws, opts).length > 0 ? protectedSourcePaths(kit) : [];
}
