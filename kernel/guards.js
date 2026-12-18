// ToolGuard set. M1 scope:
//  - unconditional: destructive git operations (reset --hard / clean -f / push --force)
//  - phase-conditional (Bootstrap red line): writes to kit.json sources paths
//    and e2e/ while a planning task that belongs to this member lacks a recorded
//    human gate (see kernel/state.js — 别人的 planning 任务不再跨成员锁人).
import fs from 'node:fs';
import path from 'node:path';
import { wsRoot, readKit, protectedSourcePaths } from './paths.js';
import { planningTasks } from './state.js';
import { readMember } from './members.js';

const DESTRUCTIVE = /\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-zA-Z]*f|\bgit\s+push\b[^|&;]*--force|\bgit\s+push\s+-f\b/;
const NPM_PUBLISH = /\b(?:npm|pnpm|yarn)\s+publish\b/;
const BASH_WRITE = />>?|\bsed\s+-i\b|\btee\b|\b(mv|cp|rm|touch|mkdir|install|rsync|patch)\b|\bgit\s+(apply|restore|checkout\s+--|commit|add)\b/;

function normalizeTarget(ws, filePath) {
  if (typeof filePath !== 'string' || filePath === '') return null;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(ws, filePath);
  return abs;
}

function pathHits(abs, ws, relPaths) {
  return relPaths.find((rel) => {
    const base = path.resolve(ws, rel);
    return abs === base || abs.startsWith(base + path.sep);
  });
}

function bashHitsProtected(command, locked) {
  if (!BASH_WRITE.test(command)) return null;
  // cheap token scan: any protected relative path appearing as a token
  return locked.find((rel) => {
    const token = rel.replace(/\/$/, '');
    return new RegExp(`(^|[\\s'"|;&>])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/|\\s|'|"|:|$)`).test(command);
  });
}

/**
 * 从 DSH `apply_patch` 的 `input` 文本里取出会被改动的路径。
 * DSH 的补丁头是 `*** Add/Update/Delete File: path`，更新操作还可以带
 * `*** Move to: path`；后者同时改了旧路径和新路径，两个都要检查。
 * 只认行首的标记，避免把新增文件正文里的 `+*** Update File:` 当补丁头。
 * @param {unknown} input
 * @returns {string[]}
 */
export function applyPatchTargets(input) {
  if (typeof input !== 'string') return [];
  const targets = [];
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '');
    for (const prefix of ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']) {
      if (!line.startsWith(prefix)) continue;
      const target = line.slice(prefix.length).trim();
      if (target) targets.push(target);
      break;
    }
  }
  return targets;
}

export function installGuards(ctx, logger) {
  const dispose = ctx.tools.guard((execution) => {
    const name = execution.name;
    const args = execution.arguments ?? {};

    if (name === 'bash' && typeof args.command === 'string' && DESTRUCTIVE.test(args.command)) {
      return 'Harness Kit 红线：禁止破坏性 git 操作（reset --hard / clean -f / push --force）。';
    }

    const agent = execution.agent;
    if (!agent) return undefined;
    let ws;
    try {
      ws = wsRoot(agent);
    } catch {
      return undefined; // no workspace context → not our call
    }
    // 本插件仓库的 npm 发布只允许 CI：推送 v* tag 后自动触发。
    // 直接阻止本地 publish，避免误发/漏走 tag。
    if (name === 'bash' && typeof args.command === 'string' && NPM_PUBLISH.test(args.command)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
        if (pkg.name === 'dsh-harness-kit') {
          return 'Harness Kit 发布红线：禁止本地 npm publish。请提交并推送 v* tag，由 CI 自动发布。';
        }
      } catch { /* 非本插件仓库，忽略 */ }
    }
    let kit;
    try {
      kit = readKit(ws);
    } catch (cause) {
      logger?.warn?.('harness-kit guard: kit.json 读取失败，跳过红线检查: %o', cause);
      return undefined;
    }
    if (!kit) return undefined;
    // 规划锁按成员作用域：只有「本成员自己（或归属不明）」的计划中任务才会锁住写源码。
    let member = null;
    try { member = readMember(ws)?.slug ?? null; } catch { /* 无成员名 → 保守全量锁 */ }
    const planning = planningTasks(ws, { member });
    const locked = planning.length > 0 ? protectedSourcePaths(kit) : [];
    if (locked.length === 0) return undefined;
    const who = `${planning.slice(0, 2).map((t) => `\`${t}\``).join('、')}${planning.length > 2 ? ` 等 ${planning.length} 个任务` : ''}`;
    const gate = 'proposal.md 缺审批 1（`/hk approve approval-1 <任务>`）/ bugfix.md 缺「裁决：轻量|--full」';

    if ((name === 'edit' || name === 'write') && typeof args.file_path === 'string') {
      const abs = normalizeTarget(ws, args.file_path);
      const hit = abs && pathHits(abs, ws, locked);
      if (hit) {
        return `Harness Bootstrap 红线：${who} 的规划文档还没有人裁决（${gate}），禁止修改源码区 ${hit}。`;
      }
    }
    // DSH 0.2.3-alpha.2 起 apply_patch 默认随 edit 一起提供；它只有整段
    // `input` 补丁文本，没有 file_path，必须自己解析目标路径，否则会绕过红线。
    if (name === 'apply_patch' && typeof args.input === 'string') {
      for (const target of applyPatchTargets(args.input)) {
        const abs = normalizeTarget(ws, target);
        const hit = abs && pathHits(abs, ws, locked);
        if (hit) {
          return `Harness Bootstrap 红线：${who} 的规划文档还没有人裁决（${gate}），禁止修改源码区 ${hit}。`;
        }
      }
    }
    if (name === 'bash' && typeof args.command === 'string') {
      const hit = bashHitsProtected(args.command, locked);
      if (hit) {
        return `Harness Bootstrap 红线：${who} 的规划文档还没有人裁决（${gate}），禁止通过 shell 写源码区 ${hit}。`;
      }
    }
    return undefined;
  });
  return dispose;
}
