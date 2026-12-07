// 归档收尾状态：文档已归档 ≠ 收尾完成。
//
// 2026-12-04 起收尾收敛成一条链：归档（push 任务分支 + 归档文档）→ PM 做
// Spec/Memory Merge 并本地提交 → `/hk-archive <任务> --finish` 一次做完资产推送、
// 工作树解绑、spec/memory 门禁，然后清掉本记录。
//
// 本文件只回答两个问题：这个任务是不是还没 finish、上次 finish 停在哪一步。
// 不再记录 assetSync/specMemory 之类的“快照”——快照会过期，面板拿它判断必然误报。
import fs from 'node:fs';
import path from 'node:path';
import { localStatePath } from './paths.js';

const statePath = (ws) => localStatePath(ws, 'archive-finalize.json', 'tasks/archive-finalize.json');

/** 读收尾记录（v1 记录自动收敛为 v2：只保留 tag/waiting）。 */
export function readArchiveFinalizes(ws) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(ws), 'utf8'));
    if (!data || typeof data.tasks !== 'object' || data.tasks === null) return { version: 2, tasks: {} };
    const tasks = {};
    for (const [task, rec] of Object.entries(data.tasks)) {
      if (!rec || typeof rec !== 'object') continue;
      tasks[task] = {
        tag: typeof rec.tag === 'string' ? rec.tag : null,
        waiting: typeof rec.waiting === 'string' ? rec.waiting : null,
        waitingDetail: typeof rec.waitingDetail === 'string' ? rec.waitingDetail : null,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(0).toISOString(),
      };
    }
    return { version: 2, tasks };
  } catch {
    return { version: 2, tasks: {} };
  }
}

export function readTaskArchiveFinalize(ws, task) {
  return readArchiveFinalizes(ws).tasks?.[task] ?? null;
}

function writeArchiveFinalizes(ws, data) {
  const file = statePath(ws);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 2, tasks: data.tasks ?? {} }, null, 2)}\n`, 'utf8');
}

export function setTaskArchiveFinalize(ws, task, record) {
  const data = readArchiveFinalizes(ws);
  data.tasks[task] = { ...data.tasks[task], ...record, task, updatedAt: new Date().toISOString() };
  writeArchiveFinalizes(ws, data);
  return data.tasks[task];
}

export function updateTaskArchiveFinalize(ws, task, patch) {
  const data = readArchiveFinalizes(ws);
  if (!(task in data.tasks)) return null;
  data.tasks[task] = { ...data.tasks[task], ...patch, updatedAt: new Date().toISOString() };
  writeArchiveFinalizes(ws, data);
  return data.tasks[task];
}

export function clearTaskArchiveFinalize(ws, task) {
  const data = readArchiveFinalizes(ws);
  if (!(task in data.tasks)) return;
  delete data.tasks[task];
  writeArchiveFinalizes(ws, data);
}
