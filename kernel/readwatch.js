// 读重复观测（只记录，不拦截）：同一个文件的同一段被反复读了多少。
//
// 为什么需要：2026-12-03 phm-ai-dignosis 实测（7 个会话、891 步），读的字符占回放成本
// 35.7%，其中「≥80% 的行已经读过」的重复读占读回放的 27%（≈1180 万 token）：
// RR 一个会话读 56 次共 88.8 万字符，design.md（10.3 万字符）被读 31 次共 49.1 万字符
// = 全文 4.8 倍；PM 读 proposal.md 9 次（offset 0 连读 3 次）。
// 先只观测：确认重复率在不同任务上稳定复现，再决定要不要做「软拒绝」。
//
// 口径（可在测试里复现）：
// - 只统计 read 工具；行区间按 offset/limit（缺省 limit 按 2000 行估算，只影响重复判定）
// - 同一路径的请求区间与历史区间重叠 ≥80% 记为重复，字符数取该次工具结果的文本长度
// - write/edit 同一路径后清空该路径历史（改过的内容不算「已读过」）
// - 出现 compaction/prune 或 compaction/summary 后清空全部历史（折叠后上文可能没了）
import path from 'node:path';

/** 请求区间里 ≥80% 的行已被读过 → 记为重复。 */
export const DUP_OVERLAP = 0.8;
/** 没写 limit 时按 2000 行估算区间。 */
const DEFAULT_LIMIT = 2000;

function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') out += part.text;
  }
  return out;
}

/** 解析 read 工具的参数（path/offset/limit）；坏参数返回 null。 */
export function readArgsOf(argumentsText) {
  try {
    const a = JSON.parse(argumentsText || '{}');
    const file = a.path ?? a.file_path ?? a.file ?? '';
    if (typeof file !== 'string' || file === '') return null;
    const offset = Number(a.offset);
    const limit = Number(a.limit);
    return {
      path: file,
      offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 1,
      limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT,
    };
  } catch { return null; }
}

/** 路径分类：交付物 / .harness 其他 / 源码（只用于汇总展示，不落具体路径）。 */
export function readCategory(file) {
  const p = String(file ?? '').replace(/\\/g, '/');
  if (/\/\.harness\/deliverables\//.test(p)) return 'deliverables';
  if (/\/\.harness\//.test(p)) return 'harness';
  return 'source';
}

const emptyBucket = () => ({ calls: 0, chars: 0, dupCalls: 0, dupChars: 0 });

/**
 * 统计一段会话事件里的读重复情况。
 * @param {ReadonlyArray<{type?:string,data?:any}>} events 会话自身事件（按 seq 顺序）
 * @returns {{calls:number,chars:number,dupCalls:number,dupChars:number,dupRate:number,
 *            byKind:Record<string,{calls:number,chars:number,dupCalls:number,dupChars:number}>,
 *            files:Array<{name:string,calls:number,chars:number,dupCalls:number,dupChars:number}>}}
 */
export function readDupStats(events, { overlap = DUP_OVERLAP } = {}) {
  const pending = new Map();
  const ranges = new Map();
  const byKind = new Map();
  const files = new Map();
  let calls = 0;
  let chars = 0;
  let dupCalls = 0;
  let dupChars = 0;
  for (const e of events ?? []) {
    const type = e?.type;
    const d = e?.data ?? {};
    if (type === 'tool/call') {
      if (d.name === 'write' || d.name === 'edit') {
        // 改过的内容不能再算「已读过」；参数解析失败就整体清空，宁可少报不可多报。
        const parsed = readArgsOf(d.arguments);
        if (parsed) ranges.delete(parsed.path);
        else ranges.clear();
      } else if (d.name === 'read') {
        const info = readArgsOf(d.arguments);
        if (info) pending.set(d.callId, info);
      }
      continue;
    }
    if (type === 'compaction/prune' || type === 'compaction/summary') {
      // 折叠之后上文可能已经不在上下文里，历史覆盖全部作废。
      ranges.clear();
      continue;
    }
    if (type !== 'tool/result') continue;
    const info = pending.get(d?.message?.toolCallId);
    if (!info) continue;
    pending.delete(d.message.toolCallId);
    const n = textOf(d.message).length;
    const start = info.offset;
    const end = start + Math.max(1, info.limit);
    const prev = ranges.get(info.path) ?? [];
    let covered = 0;
    for (const [a, b] of prev) covered += Math.max(0, Math.min(b, end) - Math.max(a, start));
    const dup = covered / Math.max(1, end - start) >= overlap;
    prev.push([start, end]);
    ranges.set(info.path, prev);

    calls += 1;
    chars += n;
    const kind = readCategory(info.path);
    const bucket = byKind.get(kind) ?? emptyBucket();
    bucket.calls += 1;
    bucket.chars += n;
    byKind.set(kind, bucket);
    const name = path.basename(info.path) || '?';
    const entry = files.get(name) ?? { name, calls: 0, chars: 0, dupCalls: 0, dupChars: 0 };
    entry.calls += 1;
    entry.chars += n;
    files.set(name, entry);
    if (dup) {
      dupCalls += 1;
      dupChars += n;
      bucket.dupCalls += 1;
      bucket.dupChars += n;
      entry.dupCalls += 1;
      entry.dupChars += n;
    }
  }
  return {
    calls,
    chars,
    dupCalls,
    dupChars,
    dupRate: chars > 0 ? dupChars / chars : 0,
    byKind: Object.fromEntries(byKind),
    files: [...files.values()].sort((a, b) => b.chars - a.chars),
  };
}

/** 合并多个会话的统计（按 kind / 文件名累加）。 */
export function mergeReadDup(a, b) {
  if (!a) return b;
  if (!b) return a;
  const byKind = { ...a.byKind };
  for (const [k, v] of Object.entries(b.byKind ?? {})) {
    const cur = byKind[k] ?? emptyBucket();
    byKind[k] = {
      calls: cur.calls + v.calls,
      chars: cur.chars + v.chars,
      dupCalls: cur.dupCalls + v.dupCalls,
      dupChars: cur.dupChars + v.dupChars,
    };
  }
  const files = new Map();
  for (const f of [...(a.files ?? []), ...(b.files ?? [])]) {
    const cur = files.get(f.name) ?? { name: f.name, calls: 0, chars: 0, dupCalls: 0, dupChars: 0 };
    cur.calls += f.calls;
    cur.chars += f.chars;
    cur.dupCalls += f.dupCalls;
    cur.dupChars += f.dupChars;
    files.set(f.name, cur);
  }
  const calls = a.calls + b.calls;
  const chars = a.chars + b.chars;
  return {
    calls,
    chars,
    dupCalls: a.dupCalls + b.dupCalls,
    dupChars: a.dupChars + b.dupChars,
    dupRate: chars > 0 ? (a.dupChars + b.dupChars) / chars : 0,
    byKind,
    files: [...files.values()].sort((x, y) => y.chars - x.chars),
  };
}

const kfmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : `${Math.round(n / 1000)}K`);

/** /hk-doctor 的一行（没有读取记录时返回空串）。 */
export function formatReadDup(stats) {
  if (!stats || !stats.calls) return '';
  const pct = Math.round(stats.dupRate * 100);
  const kindText = ['deliverables', 'harness', 'source']
    .map((k) => [k, stats.byKind?.[k]])
    .filter(([, v]) => v && v.calls)
    .map(([k, v]) => `${k === 'deliverables' ? '交付物' : k === 'harness' ? '.harness' : '源码'} ${v.calls} 次（重复 ${v.dupCalls}）`)
    .join(' / ');
  const top = (stats.files ?? []).find((f) => f.dupCalls > 0) ?? (stats.files ?? [])[0];
  const topText = top ? `；最多 \`${top.name}\` 读 ${top.calls} 次（重复 ${top.dupCalls}）` : '';
  return `- 读重复：${stats.calls} 次 / 重复 ${stats.dupCalls} 次（占读字符 ${pct}%，${kfmt(stats.dupChars)}）`
    + `${kindText ? `；${kindText}` : ''}${topText}`;
}
