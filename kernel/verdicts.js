// 结构化门禁记录（流程状态，不进交付物）。
//
// 为什么存在：门禁以前读文档正文（`## 结论` / `判定：` 等自由文本）。人/Agent 的写法无穷，
// 解析器只能靠正则猜，每次新写法都会误判（2026-12-01 首行加粗、2026-12-08 标题带注解、
// 2026-12-09 「**人工验收 PASS（日期）**。」被下文引用的历史 BLOCK 带偏）。
// 现在门禁只认本文件里的结构化记录，正文只给人看、不再参与判定。
//
// 门禁：`ready` / `test-report`（RR/TE）、`proposal` 定稿 / `approval-1` 审批 1 / `quality-gate` 质量门裁决
// （人工，经 `/hk approve`）。
//
// 生命周期：写入 `.harness/deliverables/<任务>/verdicts.jsonl`（append-only，一行一条，最后一条
// 该 gate 生效）。它在共享的 `.harness` 里，因此换机器/换会话执行门禁也能读到；归档时随活目录
// 一起删除，**不进 `_archive`**——归档后的权威记录是归档报告本身（人工验收补充写在那里）。
//
// 数据红线：本文件会随 `hk-sync` 进共享仓库，因此只收判定元数据：
// 不含原始 session id、对话引文、绝对路径、命令原文。这些只写 `.harness/local/verdicts-audit.jsonl`
// （本机，已 gitignore），供本机核对「人确实在哪个会话说过这句话」。
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir, localDir } from './paths.js';

/**
 * 记录生命周期内的门禁与合法判定值。新增 gate 时同步 gate 读取方与测试。
 * ready / test-report 由 RR/TE 写；proposal / approval-1 / quality-gate 由 `/hk approve` 写（人工门）。
 */
export const GATE_VALUES = {
  ready: ['PASS', 'BLOCK'],
  'test-report': ['PASS', 'BLOCK'],
  proposal: ['APPROVED'],
  'approval-1': ['APPROVED'],
  'quality-gate': ['LIGHT', 'FULL'],
};
export const VERDICT_GATES = new Set(Object.keys(GATE_VALUES));
/** 可被旧正文“采纳一次”的值：只有放行值，避免留下陈旧阻塞记录。 */
const ADOPTABLE = new Set(['PASS', 'APPROVED', 'LIGHT', 'FULL']);

const SOURCES = new Set(['human', 'role', 'legacy']);
const MAX_BY = 48;
const MAX_NOTE = 200;
const MAX_EVIDENCE = 20;
const MAX_EVIDENCE_ITEM = 160;

const LINE = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** 证据路径限定为任务目录相对路径：拒绝绝对路径/盘符/上跳，避免把本机路径写进共享仓库。 */
function cleanEvidence(list) {
  const out = [];
  for (const raw of list ?? []) {
    const p = String(raw ?? '').trim().replace(/\\/g, '/');
    if (!p) continue;
    if (p.startsWith('/') || /^[A-Za-z]:\//.test(p) || p === '..' || p.startsWith('../') || p.includes('/../')) continue;
    const rel = p.replace(/^\.\//, '').slice(0, MAX_EVIDENCE_ITEM);
    if (!rel || out.includes(rel)) continue;
    out.push(rel);
    if (out.length >= MAX_EVIDENCE) break;
  }
  return out;
}

/** 判定记录文件（活任务目录内）。 */
export function verdictFile(ws, task) {
  return path.join(harnessDir(ws), 'deliverables', task, 'verdicts.jsonl');
}

/**
 * 规范化一条记录：字段白名单 + 长度/格式限制。非法输入抛 Error（命令层转成 err 文本），
 * 不做“猜写法”的容错——容错只发生在读取历史行时跳过损坏行。
 */
export function normalizeVerdict(input) {
  const gate = String(input?.gate ?? '').trim();
  if (!VERDICT_GATES.has(gate)) throw new Error(`未知门禁 ${gate || '（空）'}；可用：${[...VERDICT_GATES].join(' / ')}`);
  const verdict = String(input?.verdict ?? '').trim().toUpperCase();
  const allowed = GATE_VALUES[gate] ?? [];
  if (!allowed.includes(verdict)) {
    throw new Error(`门禁 ${gate} 的判定只能是 ${allowed.join(' / ')}（收到 ${input?.verdict ?? '空'}）`);
  }
  const by = LINE(input?.by, MAX_BY) || 'agent';
  const source = SOURCES.has(input?.source) ? input.source : (/^human/i.test(by) ? 'human' : 'role');
  const at = String(input?.at ?? '').trim();
  const record = {
    gate,
    verdict,
    by,
    source,
    at: /^\d{4}-\d{2}-\d{2}T[\d:.]{8,}$/.test(at) ? at : new Date().toISOString(),
  };
  const note = LINE(input?.note, MAX_NOTE);
  if (note) record.note = note;
  const evidence = cleanEvidence(input?.evidence);
  if (evidence.length > 0) record.evidence = evidence;
  return record;
}

/**
 * 读取全部记录：{ records, invalid }。损坏行不抛错（历史/手改过的文件不该让门禁崩），
 * 由 invalid 计数在 doctor/诊断里暴露。
 */
export function readVerdicts(ws, task) {
  const file = verdictFile(ws, task);
  const records = [];
  let invalid = 0;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { records, invalid };
  }
  for (const line of text.split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      invalid += 1;
      continue;
    }
    const okShape = obj && typeof obj === 'object'
      && VERDICT_GATES.has(String(obj.gate ?? ''))
      && (GATE_VALUES[obj.gate] ?? []).includes(obj.verdict)
      && typeof obj.by === 'string' && obj.by.length > 0;
    if (!okShape) {
      invalid += 1;
      continue;
    }
    records.push(obj);
  }
  return { records, invalid };
}

/** 某门禁最后一条记录（没有 → null）。 */
export function lastVerdict(ws, task, gate) {
  const { records } = readVerdicts(ws, task);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].gate === gate) return records[i];
  }
  return null;
}

/** 追加一条记录（校验后写盘），返回落盘记录。 */
export function writeVerdict(ws, task, input) {
  const record = normalizeVerdict(input);
  const file = verdictFile(ws, task);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

/**
 * 门禁判定的唯一入口：记录优先；无记录时把正文的 PASS “采纳一次”并写回（source=legacy），
 * 让老工作区/老文档继续可用。正文之后怎么写都不再参与判定（正文 BLOCK 不采纳，见函数内注释）。
 * 返回 { verdict: 'PASS'|'BLOCK'|null, record, adopted }。
 */
export function resolveVerdict(ws, task, gate, legacyVerdict = null) {
  const existing = lastVerdict(ws, task, gate);
  if (existing) return { verdict: existing.verdict, record: existing, adopted: false };
  const legacy = String(legacyVerdict ?? '').trim().toUpperCase();
  const allowed = GATE_VALUES[gate] ?? [];
  if (!allowed.includes(legacy)) return { verdict: null, record: null, adopted: false };
  // 只采纳“放行”值（PASS / APPROVED）：采纳 BLOCK 会留下一条陈旧记录，文档改好之后反而更难放行
  // （必须再写放行记录）。正文其他值照旧 FAIL，由人/TE 显式写记录或修文档。
  if (!ADOPTABLE.has(legacy)) return { verdict: legacy, record: null, adopted: false };
  const record = writeVerdict(ws, task, {
    gate,
    verdict: legacy,
    by: 'legacy',
    source: 'legacy',
    note: '旧格式：文档正文判定采纳（当时无结构化记录）',
  });
  return { verdict: legacy, record, adopted: true };
}

/**
 * 只读版判定（守卫/引擎热路径用，不写盘）：记录优先，无记录时用调用方给的旧正文判定。
 */
export function gateValue(ws, task, gate, legacyVerdict = null) {
  const record = lastVerdict(ws, task, gate);
  if (record) return record.verdict;
  const legacy = String(legacyVerdict ?? '').trim().toUpperCase();
  return (GATE_VALUES[gate] ?? []).includes(legacy) ? legacy : null;
}

/**
 * 本机审计（不进共享仓库）：谁、在哪个会话、原话说了什么。失败不阻断判定写入。
 */
export function writeLocalAudit(ws, { task, gate, verdict, by, session, quote }) {
  try {
    const file = path.join(localDir(ws), 'verdicts-audit.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry = {
      task,
      gate,
      verdict,
      by: LINE(by, MAX_BY),
      at: new Date().toISOString(),
      session: typeof session === 'string' && session ? session : null,
      quote: LINE(quote, 500) || null,
    };
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch { /* 审计落盘失败不影响门禁 */ }
}
