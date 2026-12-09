// 任务 ↔ 会话绑定表（.harness/local/sessions.json；旧 tasks/sessions.json 自动迁移）。
// 记录点：面板 /harness-kit/command 成功执行、kernel 命令 handler（hk-new/hk-fix 内直接登记，
// 覆盖「在会话里手敲命令」的场景）、客户端新开会话后 POST /harness-kit/bind-session。
// 用途：面板「重开/继续实施/转到会话」跳转；自动续接引擎据此找到任务所属会话。
import fs from 'node:fs';
import path from 'node:path';
import { localStatePath } from './paths.js';

/** 读任务→会话绑定表（坏文件容忍为 {}）。 */
export function readTaskSessions(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(localStatePath(ws, 'sessions.json', 'tasks/sessions.json'), 'utf8'));
    return data && typeof data === 'object' && data.tasks && typeof data.tasks === 'object' ? data.tasks : {};
  } catch { return {}; }
}

/**
 * 只在任务还没有主会话时登记（返回是否写入）。
 *
 * 2026-12-09 事故（phm-fix-ai-dignosis-R2）：人在 11-18 开的老 PM 会话里补敲
 * `/hk-archive`，覆盖式绑定把「归档命令落在哪个窗口」当成任务主会话；指标随后
 * 展开老会话的整棵树，把 21 天历史、别的任务的 13 个子代理全算进本任务。
 * 归档是任务的最后一条命令，不该改变「任务属于哪个会话」。
 */
export function recordTaskSessionIfUnbound(ws, task, sessionId) {
  const prev = readTaskSessions(ws)[task];
  if (prev && typeof prev.sessionId === 'string' && prev.sessionId) return false;
  recordTaskSession(ws, task, sessionId);
  return true;
}

/** 登记/覆盖任务→会话绑定，并保留历史会话（统计归档用；同一会话去重）。 */
export function recordTaskSession(ws, task, sessionId) {
  const file = localStatePath(ws, 'sessions.json', 'tasks/sessions.json');
  const tasks = readTaskSessions(ws);
  const now = new Date().toISOString();
  const prev = tasks[task] && typeof tasks[task] === 'object' ? tasks[task] : {};
  const history = Array.isArray(prev.sessions) ? prev.sessions.filter((x) => x && typeof x.id === 'string') : [];
  if (prev.sessionId && !history.some((x) => x.id === prev.sessionId)) history.push({ id: prev.sessionId, at: prev.at ?? now });
  if (!history.some((x) => x.id === sessionId)) history.push({ id: sessionId, at: now });
  tasks[task] = { sessionId, at: now, sessions: history };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ tasks }, null, 2)}\n`, 'utf8');
}
