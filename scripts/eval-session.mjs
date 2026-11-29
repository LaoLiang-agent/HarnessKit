#!/usr/bin/env node
// 会话分析器：把一个 DSH 会话日志（.jsonl / .jsonl.zst）折算成「只有数字」的指标，
// 用来对比优化前后：等待方式、探针次数、重启次数、步数、耗时、上下文与 token。
//
// 数据安全（见 AGENTS.md「数据安全红线」）：
//   - --json 输出不含命令原文、文件路径、消息正文、session id；
//   - 人读输出默认也不打印命令，只有显式 --commands 才显示（仅限本机排查）。
//
// 用法：
//   node scripts/eval-session.mjs ~/.dsh/sessions/.../session-xxx.v4.jsonl.zstd
//   node scripts/eval-session.mjs <会话文件> --json
//   node scripts/eval-session.mjs <会话文件> --commands   # 本机排查，会打印命令
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SCHEMA_VERSION = 1;
const DEFAULT_BUDGET_RATIO = 0.2;
const DEFAULT_BUDGET_TOKENS = 200_000;

/** 读日志：.zst 走 zstdcat，其余按纯文本 JSONL。 */
function readEvents(file) {
  const text = /\.zst(d)?$/.test(file)
    ? execFileSync('zstdcat', [file], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
    : fs.readFileSync(file, 'utf8');
  const events = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { events.push(JSON.parse(s)); } catch { /* 坏行跳过 */ }
  }
  return events;
}

const norm = (cmd) => cmd.replace(/^\s*(cd\s+[^;&|]+(\s*&&\s*|\s*;\s*)?)/, '').trim();

/** 命令分类（顺序敏感：sleep 优先，probe 先于 build）。 */
function classify(cmd) {
  const c = cmd;
  if (/\bsleep\s+\d+/.test(c)) return 'sleep';
  if (/wait_ready\.py/.test(c)) return 'waitReady';
  if (/\bnode\s+\S+\.(?:m?js)\b|npx\s+playwright|playwright\s+test|probe\.py/.test(c)) return 'probe';
  if (/java\s+-jar|spring-boot:run/.test(c)) return 'backendStart';
  if (/\b(?:mvn|gradle|pnpm|npm|npx|yarn)\b/.test(c)) return 'build';
  if (/\bcurl\b/.test(c)) return 'http';
  if (/\bgit\b/.test(c)) return 'git';
  if (/^\s*(?:grep|rg|ls|cat|head|tail|sed -n|find|wc|echo|awk|jq|stat|file)\b/.test(norm(c))) return 'readOnly';
  return 'other';
}

const sleepTarget = (cmd) => {
  if (/Started IIOTApplication|be-.*\.log/.test(cmd)) return 'backend';
  if (/e2e|playwright/i.test(cmd)) return 'e2e';
  return 'other';
};

const probeScript = (cmd) => {
  const m = cmd.match(/\/tmp\/([\w.-]+\.m?js)/) || cmd.match(/([\w.-]+\.m?js)/);
  return m ? m[1] : null;
};

/**
 * 统计一次会话。返回只含数字/枚举的对象（无命令文本、无路径）。
 * @param {Array} events DSH 会话事件
 * @param {{budgetRatio?: number, budgetTokens?: number}} opts
 */
export function analyzeSession(events, opts = {}) {
  const budgetRatio = opts.budgetRatio ?? DEFAULT_BUDGET_RATIO;
  const budgetFallback = opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS;

  let window = null;
  const spawn = new Map(); // turn → start time
  const turnSpans = [];
  let turns = 0;
  let steps = 0;
  let llmMs = 0;
  const stepStart = new Map();
  const toolFailures = new Set();
  const usage = { input: 0, cacheRead: 0, output: 0 };
  const stepContexts = [];
  let first = null;
  let last = null;
  let prune = 0;
  let summary = 0;

  for (const e of events) {
    const t = Number(e?.time);
    if (Number.isFinite(t)) {
      if (first === null || t < first) first = t;
      if (last === null || t > last) last = t;
    }
    const d = e?.data ?? {};
    switch (e?.type) {
      case 'request/context':
        if (Number.isFinite(Number(d.contextWindow)) && Number(d.contextWindow) > 0) window = Number(d.contextWindow);
        break;
      case 'turn/start':
        spawn.set(d.turn, t);
        break;
      case 'turn/end':
        turns += 1;
        if (Number.isFinite(spawn.get(d.turn)) && Number.isFinite(t)) turnSpans.push(t - spawn.get(d.turn));
        break;
      case 'step/start':
        stepStart.set(`${d.turn}:${d.step}`, t);
        break;
      case 'assistant/message': {
        steps += 1;
        const u = d.usage ?? {};
        const input = Number(u.inputTokens) || 0;
        const cacheRead = Number(u.cacheReadTokens) || 0;
        usage.input += input;
        usage.cacheRead += cacheRead;
        usage.output += Number(u.outputTokens) || 0;
        if (input || cacheRead) stepContexts.push(input + cacheRead);
        const start = stepStart.get(`${d.turn}:${d.step}`);
        if (Number.isFinite(start) && Number.isFinite(t) && t >= start) llmMs += t - start;
        break;
      }
      case 'tool/result': {
        const callId = d.message?.toolCallId;
        if ((d.error || d.message?.isError) && callId) toolFailures.add(callId);
        break;
      }
      case 'compaction/prune':
        prune += 1;
        break;
      case 'compaction/summary':
        summary += 1;
        break;
      default:
        break;
    }
  }

  // 工具调用时长与分类：callId → 最早的结果时间
  const results = new Map();
  for (const e of events) {
    if (e?.type !== 'tool/result') continue;
    const id = e?.data?.message?.toolCallId;
    const t = Number(e?.time);
    if (!id || !Number.isFinite(t)) continue;
    const prev = results.get(id);
    if (prev === undefined || t < prev) results.set(id, t);
  }

  const tools = {
    sleep: { count: 0, ms: 0, targets: { backend: 0, e2e: 0, other: 0 } },
    probe: { count: 0, ms: 0, maxMs: 0, repeatedScripts: 0 },
    waitReady: { count: 0, ms: 0 },
    build: { count: 0, ms: 0 },
    backendStart: { count: 0, ms: 0 },
    readOnly: { count: 0, ms: 0 },
    http: { count: 0, ms: 0 },
    git: { count: 0, ms: 0 },
    other: { count: 0, ms: 0 },
  };
  const probeRuns = new Map();
  let toolMs = 0;
  let toolCalls = 0;

  for (const e of events) {
    if (e?.type !== 'tool/call') continue;
    toolCalls += 1;
    const d = e.data ?? {};
    const callTime = Number(e.time);
    const resultTime = results.get(d.callId);
    const dur = Number.isFinite(resultTime) && Number.isFinite(callTime) && resultTime >= callTime ? resultTime - callTime : 0;
    toolMs += dur;
    if (d.name !== 'bash') {
      tools.other.count += 1;
      tools.other.ms += dur;
      continue;
    }
    let args = {};
    try { args = JSON.parse(d.arguments ?? '{}'); } catch { /* 忽略 */ }
    const cmd = String(args.command ?? '');
    const kind = classify(cmd);
    const bucket = tools[kind] ?? tools.other;
    bucket.count += 1;
    bucket.ms += dur;
    if (kind === 'sleep') bucket.targets[sleepTarget(cmd)] += 1;
    if (kind === 'probe') {
      bucket.maxMs = Math.max(bucket.maxMs, dur);
      const name = probeScript(cmd);
      if (name) probeRuns.set(name, (probeRuns.get(name) ?? 0) + 1);
    }
  }
  tools.probe.repeatedScripts = [...probeRuns.values()].filter((n) => n > 1).length;

  const activeMs = turnSpans.reduce((a, b) => a + b, 0);
  const wallMs = first !== null && last !== null ? last - first : 0;
  const peak = stepContexts.length ? Math.max(...stepContexts) : null;
  const avg = stepContexts.length ? Math.round(stepContexts.reduce((a, b) => a + b, 0) / stepContexts.length) : null;
  const budget = window ? Math.round(window * budgetRatio) : budgetFallback;
  const overBudgetSteps = stepContexts.filter((c) => c > budget).length;
  const totalInput = usage.input + usage.cacheRead;

  return {
    schemaVersion: SCHEMA_VERSION,
    window,
    turns,
    steps,
    toolCalls,
    toolFailures: toolFailures.size,
    timeMs: {
      wall: Math.max(0, wallMs),
      active: Math.max(0, activeMs),
      llm: Math.round(llmMs),
      tool: Math.round(toolMs),
      wait: Math.max(0, wallMs - activeMs),
    },
    tokens: {
      uncachedInput: usage.input,
      cacheRead: usage.cacheRead,
      output: usage.output,
      cacheHitRate: totalInput > 0 ? usage.cacheRead / totalInput : null,
    },
    context: { peak, avg, budget, overBudgetSteps },
    tools,
    compaction: { prune, summary },
  };
}

function humanReport(m, file) {
  const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const min = (ms) => `${(ms / 60000).toFixed(1)}min`;
  const n = (x) => (typeof x === 'number' ? x.toLocaleString() : '—');
  const lines = [
    `# 会话分析${file ? `（${path.basename(file)}）` : ''}`,
    `轮次 ${m.turns} · 步数 ${m.steps} · 工具调用 ${m.toolCalls}（失败 ${m.toolFailures}）· 工具/步 ${m.steps ? (m.toolCalls / m.steps).toFixed(2) : '—'}`,
    `墙钟 ${min(m.timeMs.wall)} · 活跃 ${min(m.timeMs.active)} · 模型 ${min(m.timeMs.llm)} · 工具 ${min(m.timeMs.tool)} · 等待 ${min(m.timeMs.wait)}`,
    `token 未缓存 ${n(m.tokens.uncachedInput)} · 缓存读取 ${n(m.tokens.cacheRead)} · 输出 ${n(m.tokens.output)} · 命中率 ${m.tokens.cacheHitRate == null ? '—' : `${(m.tokens.cacheHitRate * 100).toFixed(1)}%`}`,
    `上下文 峰值 ${n(m.context.peak)} · 平均 ${n(m.context.avg)} · 预算 ${n(m.context.budget)} · 超预算 ${m.context.overBudgetSteps} 步`,
    `sleep ${m.tools.sleep.count} 次 ${min(m.tools.sleep.ms)}（等后端 ${m.tools.sleep.targets.backend} / 等 E2E ${m.tools.sleep.targets.e2e}）`,
    `探针 ${m.tools.probe.count} 次 ${min(m.tools.probe.ms)}（最长 ${sec(m.tools.probe.maxMs)}，重复脚本 ${m.tools.probe.repeatedScripts} 个） · 就绪脚本 ${m.tools.waitReady.count} 次`,
    `构建 ${m.tools.build.count} 次 ${min(m.tools.build.ms)} · 后端启动 ${m.tools.backendStart.count} 次 · 只读探查 ${m.tools.readOnly.count} 次 ${sec(m.tools.readOnly.ms)}`,
    `压缩 prune ${m.compaction.prune} · summary ${m.compaction.summary}`,
  ];
  return lines.join('\n');
}

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const file = argv.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('用法: node scripts/eval-session.mjs <session.jsonl[.zst]> [--json] [--commands]');
    return 2;
  }
  if (!fs.existsSync(file)) {
    console.error(`找不到文件：${file}`);
    return 2;
  }
  const metrics = analyzeSession(readEvents(file));
  if (flags.has('--json')) {
    process.stdout.write(`${JSON.stringify(metrics, null, 2)}\n`);
    return 0;
  }
  console.log(humanReport(metrics, file));
  if (flags.has('--commands')) {
    // 仅本机排查用：会打印命令原文（可能含业务信息），不要重定向到仓库文件。
    const events = readEvents(file);
    const results = new Map();
    for (const e of events) {
      if (e?.type !== 'tool/result') continue;
      const id = e?.data?.message?.toolCallId;
      if (id) results.set(id, Number(e.time));
    }
    const rows = [];
    for (const e of events) {
      if (e?.type !== 'tool/call') continue;
      const d = e.data ?? {};
      if (d.name !== 'bash') continue;
      let args = {};
      try { args = JSON.parse(d.arguments ?? '{}'); } catch { /* 忽略 */ }
      const start = Number(e.time);
      const end = results.get(d.callId);
      const dur = Number.isFinite(end) && end >= start ? end - start : 0;
      rows.push({ dur, cmd: String(args.command ?? '').replace(/\s+/g, ' ').slice(0, 120) });
    }
    rows.sort((a, b) => b.dur - a.dur);
    console.log('\n# 最慢命令（--commands，含原文，勿落盘）');
    for (const r of rows.slice(0, 10)) console.log(`  ${(r.dur / 60000).toFixed(1)}min  ${r.cmd}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
