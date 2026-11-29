#!/usr/bin/env node
// 作者侧资产成本分析器：只回答「插件设计让 agent 花了多少上下文去翻资产」。
//
// 用户侧指标（哪个文件该精简）由面板负责；这里的逐文件明细只用于作者定位契约问题，
// 人读输出会明确标注「仅本机、用于定位」，不进任何公开产物。
//
// 用法：
//   node scripts/eval-assets.mjs <任务> [--workspace <目录>] [--json] [--files]
//
// 数据来源：.harness/local/sessions.json 里的会话绑定 + DSH 会话日志（本机，只读）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHARS_PER_TOKEN = 3.3; // 与 eval-session 一致的粗估系数
const RUNTIME_DIRS = new Set(['.logs', 'local', 'scripts', '.git', 'logs']);
const CONTENT_CMD = /\b(cat|sed|head|tail|less|more|grep|rg|awk|nl|wc)\b/;
const WHOLE_FILE_MIN_CHARS = 8000;

/** DSH 会话目录名：非 ASCII 逐字编码为 `~HEX`，斜杠换成 `-`，两端补 `--`。 */
export function encodeSessionDir(cwd) {
  const encoded = String(cwd)
    .replace(/[^\x00-\x7f]/g, (c) => `~${c.codePointAt(0).toString(16).toUpperCase()}`)
    .replace(/\//g, '-');
  return `--${encoded.replace(/^-+/, '')}--`;
}

/** 从工具参数里取出落在工作区 `.harness/` 下的相对路径（绝对路径折叠为相对路径）。 */
export function assetPathsFromArgs(name, args, ws) {
  const prefix = `${ws}/.harness/`;
  const out = new Set();
  const add = (raw) => {
    if (typeof raw !== 'string' || !raw) return;
    const value = raw.replace(/[)\]`"',;]+$/, '');
    if (value.startsWith(prefix)) out.add(`.harness/${value.slice(prefix.length)}`);
    else if (value.startsWith('.harness/')) out.add(value);
  };
  for (const key of ['file_path', 'path', 'notebook_path']) add(args?.[key]);
  const command = typeof args?.command === 'string' ? args.command : '';
  if (command) {
    for (const m of command.matchAll(/(?:\/Users\/[^\s"'`]*?\/\.harness\/[\w./@-]+|\.harness\/[\w./@-]+)/g)) add(m[0]);
  }
  return [...out];
}

/** 调用分类：内容读取（read / bash 文本命令）、目录扫描、其他。 */
export function classifyCall(name, args) {
  if (name === 'read') return 'read';
  if (name === 'edit' || name === 'write') return 'write';
  if (name !== 'bash') return 'other';
  const command = typeof args?.command === 'string' ? args.command : '';
  return CONTENT_CMD.test(command) ? 'contentBash' : 'scanBash';
}

/** 是否整份读：read 工具且未给 offset/limit，且结果足够大。 */
export function isWholeFileRead(name, args, chars) {
  return name === 'read' && typeof args?.offset !== 'number' && typeof args?.limit !== 'number'
    && chars >= WHOLE_FILE_MIN_CHARS;
}

const categoryOf = (p) => p.replace(/^\.harness\//, '').split('/')[0] || 'kit.json';
// 目录级读取（grep -rn 整个任务目录）与文件级读取的优化手段不同，必须分开统计：
// 前者是「搜索范围」问题，后者才是「该读哪一版/哪一段」问题。
export const isFilePath = (p) => /\.[A-Za-z0-9]+$/.test(p);
const isRuntime = (p) => RUNTIME_DIRS.has(categoryOf(p));

/**
 * 聚合调用记录。输入是扁平的调用数组（便于测试）：
 * { sessionId, role, tool, kind, paths: string[], chars: number, step }
 */
export function aggregate(calls, totals = {}) {
  const content = calls.filter((c) => c.kind === 'read' || c.kind === 'contentBash');
  const scans = calls.filter((c) => c.kind === 'scanBash');
  const writes = calls.filter((c) => c.kind === 'write');
  const assetChars = calls.reduce((a, c) => a + c.chars, 0);
  const toolCallsAll = totals.calls ?? calls.length;
  const toolCharsAll = totals.chars ?? calls.reduce((a, c) => a + c.chars, 0);
  const contentChars = content.reduce((a, c) => a + c.chars, 0);

  const files = new Map();
  const dup = { calls: 0, chars: 0 };
  const dirReads = { calls: 0, chars: 0 };
  const dupFiles = new Map();
  const wholeFiles = new Map();
  const archiveFiles = new Map();
  const bashRepeats = { calls: 0, chars: 0 };
  const bashRepeatFiles = new Map();
  const dedupe = (bucket, map, c, p) => {
    bucket.calls += 1; bucket.chars += c.chars / c.paths.length;
    const d = map.get(p) ?? { path: p, calls: 0, chars: 0, roles: new Set() };
    d.calls += 1; d.chars += c.chars / c.paths.length; d.roles.add(c.role);
    map.set(p, d);
  };
  const perSessionSeen = new Map();
  const roles = new Map();
  const archive = { calls: 0, chars: 0 };
  const whole = { calls: 0, chars: 0 };
  let searchBeforeRead = 0;
  let contentReadCalls = 0;

  for (const c of content) {
    contentReadCalls += 1;
    let sessionSeen = perSessionSeen.get(c.sessionId);
    if (!sessionSeen) { sessionSeen = new Map(); perSessionSeen.set(c.sessionId, sessionSeen); }
    for (const p of c.paths) {
      if (isRuntime(p)) continue;
      if (!isFilePath(p)) { dirReads.calls += 1; dirReads.chars += c.chars / c.paths.length; continue; }
      const entry = files.get(p) ?? { path: p, calls: 0, chars: 0, sessions: new Set(), roles: new Set() };
      entry.calls += 1;
      entry.chars += c.chars / c.paths.length;
      entry.sessions.add(c.sessionId);
      entry.roles.add(c.role);
      files.set(p, entry);
      // read 工具读同一位置才是真重复；bash 的 sed/grep 反复扫同一文件可能是分段搜索，单独计。
      const isToolRead = c.tool === 'read';
      const key = isToolRead ? `${p}@${c.offset ?? '-'}:${c.limit ?? '-'}` : `${p}#bash`;
      const seen = sessionSeen.get(key) ?? 0;
      if (seen >= 1 && isToolRead) dedupe(dup, dupFiles, c, p);
      else if (seen >= 1 && c.kind === 'contentBash') dedupe(bashRepeats, bashRepeatFiles, c, p);
      sessionSeen.set(key, seen + 1);
      if (p.includes('/_archive/')) {
        archive.calls += 1; archive.chars += c.chars / c.paths.length;
        const a = archiveFiles.get(p) ?? { path: p, calls: 0, chars: 0, roles: new Set() };
        a.calls += 1; a.chars += c.chars / c.paths.length; a.roles.add(c.role);
        archiveFiles.set(p, a);
      }
    }
    if (c.paths.some(isFilePath) && isWholeFileRead(c.tool, c.args, c.chars)) {
      whole.calls += 1; whole.chars += c.chars;
      for (const p of c.paths.filter(isFilePath)) {
        const w = wholeFiles.get(p) ?? { path: p, calls: 0, chars: 0, roles: new Set() };
        w.calls += 1; w.chars += c.chars / c.paths.length; w.roles.add(c.role);
        wholeFiles.set(p, w);
      }
    }
    if (c.searchedBefore) searchBeforeRead += 1;
  }

  for (const c of calls) {
    const role = c.role ?? '?';
    const e = roles.get(role) ?? { role, sessions: new Set(), calls: 0, chars: 0 };
    e.calls += 1; e.chars += c.chars; e.sessions.add(c.sessionId);
    roles.set(role, e);
  }

  const rows = [...files.values()].map((e) => ({ ...e, sessions: e.sessions.size, roles: [...e.roles] }));
  const knowledgeChars = rows.reduce((a, b) => a + b.chars, 0);

  return {
    contentReadCalls,
    scanCalls: scans.length,
    scanChars: scans.reduce((a, c) => a + c.chars, 0),
    writeCalls: writes.length,
    writeChars: writes.reduce((a, c) => a + c.chars, 0),
    assetChars,
    toolCallsAll,
    toolCharsAll,
    share: toolCharsAll ? assetChars / toolCharsAll : 0,
    contentChars,
    knowledgeChars,
    distinctFiles: rows.length,
    dup,
    bashRepeats,
    dupRate: contentReadCalls ? dup.calls / contentReadCalls : 0,
    searchBeforeReadRate: contentReadCalls ? searchBeforeRead / contentReadCalls : 0,
    wholeFile: whole,
    archive,
    dirReads,
    wholeFiles: [...wholeFiles.values()].sort((a, b) => b.chars - a.chars).map((d) => ({ ...d, roles: [...d.roles] })),
    archiveFiles: [...archiveFiles.values()].sort((a, b) => b.chars - a.chars).map((d) => ({ ...d, roles: [...d.roles] })),
    dupFiles: [...dupFiles.values()].sort((a, b) => b.calls - a.calls).map((d) => ({ ...d, roles: [...d.roles] })),
    bashRepeatFiles: [...bashRepeatFiles.values()].sort((a, b) => b.calls - a.calls).map((d) => ({ ...d, roles: [...d.roles] })),
    roles: [...roles.values()].map((e) => ({ ...e, sessions: e.sessions.size })),
    roleFamilies: (() => {
      const fam = new Map();
      for (const r of roles.values()) {
        // 家族：去掉任务后缀与序号（rr2/rr3/dev-xxx-r2 都归到 rr/dev）
        const key = String(r.role).replace(/-.*$/, '').replace(/\d+$/, '');
        const e = fam.get(key) ?? { role: key, sessions: 0, chars: 0 };
        e.sessions += r.sessions.size; e.chars += r.chars;
        fam.set(key, e);
      }
      return [...fam.values()].map((e) => ({ ...e, avg: e.chars / Math.max(1, e.sessions) })).sort((a, b) => b.chars - a.chars);
    })(),
    rework: (() => {
      const fam = new Map();
      for (const r of roles.values()) {
        // 家族：去掉任务后缀与序号（rr2/rr3/dev-xxx-r2 都归到 rr/dev）
        const key = String(r.role).replace(/-.*$/, '').replace(/\d+$/, '');
        const e = fam.get(key) ?? { role: key, sessions: 0, chars: 0 };
        e.sessions += r.sessions.size; e.chars += r.chars;
        fam.set(key, e);
      }
      return [...fam.values()].filter((e) => e.sessions > 1 && e.role !== 'lead').sort((a, b) => b.sessions - a.sessions);
    })(),
    files: rows.sort((a, b) => b.chars - a.chars),
  };
}

// ---------------------------------------------------------------- 会话读取

function readSession(file) {
  const raw = execFileSync('zstd', ['-dc', file], { maxBuffer: 1 << 29 }).toString('utf8');
  const recs = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return recs;
}

function loadWorkspaceSessions(ws, task) {
  const file = path.join(ws, '.harness/local/sessions.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 ${file}：先在工作区初始化 Kit`);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = doc?.tasks?.[task];
  if (!entry) throw new Error(`sessions.json 里没有任务 ${task} 的会话绑定`);
  const ids = entry.sessions?.map((s) => s.id) ?? (entry.sessionId ? [entry.sessionId] : []);
  if (!ids.length) throw new Error(`任务 ${task} 没有记录会话`);
  return ids;
}

function resolveStore(cwd, explicit) {
  const base = explicit ?? path.join(os.homedir(), '.dsh/sessions');
  const encoded = path.join(base, encodeSessionDir(cwd));
  if (fs.existsSync(encoded)) return encoded;
  if (!fs.existsSync(base)) throw new Error(`找不到会话目录 ${base}`);
  const hit = fs.readdirSync(base).find((d) => d.includes(path.basename(cwd)));
  if (hit) return path.join(base, hit);
  throw new Error(`会话目录不匹配 ${cwd}（尝试过 ${encoded}）`);
}

function collectCalls(store, startIds) {
  const sessions = new Map();
  const queue = [...startIds];
  const calls = [];
  const visited = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    for (const entry of fs.readdirSync(store)) {
      const file = path.join(store, entry, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file) || sessions.has(entry)) continue;
      // 目录名不总是会话 id，先按目录名匹配再按内容兜底
      if (!entry.includes(id.replace(/^session-/, '')) && !entry.includes(id)) continue;
      const recs = readSession(file);
      sessions.set(entry, recs);
      for (const r of recs) {
        if (r.type !== 'subagent/catalog') continue;
        queue.push(r.data.childId);
      }
    }
  }
  return { sessions, calls };
}

// 简化：一次把 store 里所有会话读进内存，再按会话树遍历（会话数通常在几十个量级）
function loadAll(store) {
  const out = new Map();
  for (const entry of fs.readdirSync(store)) {
    const file = path.join(store, entry, 'session.v4.jsonl.zstd');
    if (!fs.existsSync(file)) continue;
    out.set(entry, readSession(file));
  }
  return out;
}

function treeOf(all, startIds) {
  const tree = [];
  const visited = new Set();
  const queue = startIds.map((id) => ({ id, role: 'lead' }));
  while (queue.length) {
    const { id, role } = queue.shift();
    const key = [...all.keys()].find((k) => k === id || k === id.replace(/^session-/, '') || all.get(k)?.[0]?.id === id);
    if (!key || visited.has(key)) continue;
    visited.add(key);
    const recs = all.get(key);
    tree.push({ key, role, recs });
    for (const r of recs) {
      if (r.type === 'subagent/catalog') queue.push({ id: r.data.childId, role: r.data.name ?? r.data.label ?? 'worker' });
    }
  }
  return tree;
}

function extractCalls(tree, ws) {
  const calls = [];
  let totalCalls = 0;
  let totalChars = 0;
  for (const s of tree) {
    const results = new Map();
    for (const r of s.recs) {
      if (r.type !== 'tool/result') continue;
      const content = r.data?.message?.content;
      const chars = Array.isArray(content)
        ? content.reduce((n, p) => n + (typeof p.text === 'string' ? p.text.length : 0), 0)
        : 0;
      results.set(r.data.message?.toolCallId, chars);
    }
    const searched = new Set();
    for (const r of s.recs) {
      if (r.type !== 'tool/call') continue;
      totalCalls += 1;
      totalChars += results.get(r.data.callId) ?? 0;
      let args = null;
      try { args = typeof r.data.arguments === 'string' ? JSON.parse(r.data.arguments) : r.data.arguments; } catch { /* 保持 null */ }
      const paths = assetPathsFromArgs(r.data.name, args, ws);
      if (!paths.length) continue;
      const kind = classifyCall(r.data.name, args);
      const chars = results.get(r.data.callId) ?? 0;
      const searchedBefore = kind === 'read' && paths.every((p) => searched.has(p));
      if (r.data.name === 'bash') for (const p of paths) searched.add(p);
      calls.push({
        sessionId: s.key,
        role: s.role,
        tool: r.data.name,
        kind,
        paths,
        chars,
        args,
        offset: typeof args?.offset === 'number' ? args.offset : null,
        limit: typeof args?.limit === 'number' ? args.limit : null,
        searchedBefore,
        step: r.data.step,
      });
    }
  }
  return { calls, totalCalls, totalChars };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const n = (x) => Math.round(x).toLocaleString('en-US');
const tok = (chars) => Math.round(chars / CHARS_PER_TOKEN);

function report({ task, ws, tree, agg }) {
  const total = agg.assetChars;
  const lines = [];
  lines.push(`任务 ${task}`);
  lines.push(`工作区 ${ws}`);
  lines.push(`会话 ${tree.length} 个：${tree.map((s) => s.role).join('/')}`);
  lines.push('');
  lines.push('== 插件设计成本（作者侧）');
  lines.push(`工具输出中触及 .harness/：${n(agg.assetChars)} 字符（占全部工具输出 ${pct(agg.share)}）`);
  lines.push(`  内容读 ${n(agg.contentChars)} / 目录扫描 ${n(agg.scanChars)} / 写回 ${n(agg.writeChars)}（${n(agg.writeCalls)} 次）`);
  lines.push(`知识资产读取：${n(agg.knowledgeChars)} 字符（≈${n(tok(agg.knowledgeChars))} tokens 估算），涉及 ${agg.distinctFiles} 个文件`);
  lines.push(`同会话真重复读（read 同路径同位置）：${n(agg.dup.calls)} 次 / 占内容读 ${pct(agg.dupRate)}（${n(agg.dup.chars)} 字符）`);
  lines.push(`bash 反复读同一文件（可能是分段搜索，非必然浪费）：${n(agg.bashRepeats.calls)} 次（${n(agg.bashRepeats.chars)} 字符）`);
  lines.push(`整份读（read 无 offset/limit 且 ≥8K）：${n(agg.wholeFile.calls)} 次（${n(agg.wholeFile.chars)} 字符）`);
  lines.push(`先搜后读比例：${pct(agg.searchBeforeReadRate)}`);
  lines.push(`归档目录读取：${n(agg.archive.calls)} 次（${n(agg.archive.chars)} 字符）`);
  lines.push(`目录级读取（grep/ls 整个目录）：${n(agg.dirReads.calls)} 次（${n(agg.dirReads.chars)} 字符）`);
  if (agg.rework.length) {
    lines.push(`返工信号（同名角色开了多个会话）：${agg.rework.map((e) => `${e.role}×${e.sessions}`).join(' ')}`);
  }
  lines.push('');
  lines.push('-- 每角色投影（按角色家族聚合；avg = 每会话资产读取字符）');
  for (const r of agg.roleFamilies) {
    lines.push(`  ${String(r.role).padEnd(12)} ${String(r.sessions).padStart(2)} 会话  ${n(r.chars).padStart(10)} 合计  avg ${n(r.avg).padStart(8)}`);
  }
  lines.push('');
  lines.push('-- 真重复读明细（read 同路径同位置）');
  for (const d of agg.dupFiles.slice(0, 5)) {
    lines.push(`  ${String(d.calls).padStart(3)} 次 ${n(d.chars).padStart(8)} 字符  ${d.roles.join('/').padEnd(20)} ${d.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('-- bash 反复读明细（可能是分段搜索）');
  for (const d of agg.bashRepeatFiles.slice(0, 5)) {
    lines.push(`  ${String(d.calls).padStart(3)} 次 ${n(d.chars).padStart(8)} 字符  ${d.roles.join('/').padEnd(20)} ${d.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('');
  lines.push('-- 整份读明细（无 offset/limit，最该加分段纪律）');
  for (const w of agg.wholeFiles.slice(0, 6)) {
    lines.push(`  ${String(w.calls).padStart(3)} 次 ${n(w.chars).padStart(8)} 字符  ${w.roles.join('/').padEnd(20)} ${w.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('');
  lines.push('-- 归档目录读取明细（可能合法：上一轮结论）');
  for (const a of agg.archiveFiles.slice(0, 6)) {
    lines.push(`  ${String(a.calls).padStart(3)} 次 ${n(a.chars).padStart(8)} 字符  ${a.roles.join('/').padEnd(20)} ${a.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('');
  lines.push('-- 跨会话交接（同一文件被多个会话读取）');
  for (const f of agg.files.filter((x) => x.sessions > 1).slice(0, 8)) {
    lines.push(`  ${String(f.sessions).padStart(2)} 会话 ×${String(f.calls).padStart(3)}  ${n(f.chars).padStart(9)}  ${f.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('');
  lines.push('== 仅本机、用于定位：逐文件明细（勿粘贴到仓库/issue）');
  for (const f of agg.files.slice(0, 15)) {
    lines.push(`  ${n(f.chars).padStart(8)} ×${String(f.calls).padStart(3)} ${String(f.sessions).padStart(2)} 会话  ${f.path.replace(/^\.harness\//, '')}`);
  }
  lines.push('');
  lines.push(`总计触及资产 ${n(total)} 字符`);
  return lines.join('\n');
}

function main(argv) {
  const args = [...argv];
  let json = false;
  let files = false;
  let workspace = process.cwd();
  let task = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--files') files = true;
    else if (a === '--workspace') workspace = path.resolve(args[++i] ?? '');
    else if (a === '-h' || a === '--help') {
      console.log('用法：node scripts/eval-assets.mjs <任务> [--workspace <目录>] [--json] [--files]');
      console.log('  --json   只输出数字（默认不含路径）');
      console.log('  --files  在 --json 里附加逐文件明细（仅本机定位用）');
      return 0;
    } else if (!a.startsWith('--')) task = a;
  }
  if (!task) {
    console.error('缺少任务名。用法：node scripts/eval-assets.mjs <任务> [--workspace <目录>] [--json] [--files]');
    return 2;
  }
  const ids = loadWorkspaceSessions(workspace, task);
  const store = resolveStore(workspace);
  const all = loadAll(store);
  const tree = treeOf(all, ids);
  const extracted = extractCalls(tree, workspace);
  const agg = aggregate(extracted.calls, { calls: extracted.totalCalls, chars: extracted.totalChars });
  if (json) {
    const payload = {
      task,
      sessions: tree.length,
      roles: agg.roles.map((r) => ({ role: r.role, sessions: r.sessions, chars: r.chars })),
      contentReadCalls: agg.contentReadCalls,
      contentChars: agg.contentChars,
      scanChars: agg.scanChars,
      writeCalls: agg.writeCalls,
      writeChars: agg.writeChars,
      knowledgeChars: agg.knowledgeChars,
      shareOfToolOutput: Number(agg.share.toFixed(4)),
      roleFamilies: agg.roleFamilies.map((r) => ({ role: r.role, sessions: r.sessions, chars: r.chars, avg: Math.round(r.avg) })),
      knowledgeTokensEstimate: tok(agg.knowledgeChars),
      distinctFiles: agg.distinctFiles,
      dupCalls: agg.dup.calls,
      dupChars: agg.dup.chars,
      bashRepeatCalls: agg.bashRepeats.calls,
      bashRepeatChars: agg.bashRepeats.chars,
      dupRate: Number(agg.dupRate.toFixed(4)),
      wholeFileCalls: agg.wholeFile.calls,
      wholeFileChars: agg.wholeFile.chars,
      searchBeforeReadRate: Number(agg.searchBeforeReadRate.toFixed(4)),
      archiveCalls: agg.archive.calls,
      archiveChars: agg.archive.chars,
      dirReadCalls: agg.dirReads.calls,
      dirReadChars: agg.dirReads.chars,
      rework: agg.rework.map((e) => ({ role: e.role, sessions: e.sessions, chars: e.chars })),
    };
    if (files) payload.files = agg.files.map((f) => ({ path: f.path, calls: f.calls, chars: Math.round(f.chars), sessions: f.sessions }));
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }
  console.log(report({ task, ws: workspace, tree, agg }));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`eval-assets: ${e.message}`);
    process.exitCode = 1;
  }
}
