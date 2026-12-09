// 记忆资产指标（只读文件，不依赖会话）：面板、/hk-doctor 与归档快照共用。
// 与 memory_index.py 的 stats 口径保持一致；这里只做「够用且便宜」的子集，
// 查重（需要两两比较）仍交给 memory_index.py check/stats。
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir } from './paths.js';

// 分域配额：与 packs/ai-coding/assets/scripts/memory_index.py 的 QUOTA 保持同源。
export const MEMORY_QUOTA = { backend: 12, frontend: 8, mobile: 6, tooling: 10, infra: 8, shared: 5 };

function frontmatterOf(text) {
  if (!text.startsWith('---')) return {};
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) return {};
  const fm = {};
  for (const line of m[1].split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    const at = line.indexOf(':');
    if (at <= 0) continue;
    fm[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return fm;
}

function listOf(value) {
  const v = String(value ?? '').trim();
  const inner = v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
  return inner.split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

function daysAgo(iso) {
  const t = Date.parse(String(iso ?? '').slice(0, 10));
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86_400_000);
}

function textSize(file) {
  try { return fs.readFileSync(file, 'utf8').length; } catch { return 0; }
}

/** 读一个工作区的记忆资产快照（不做 I/O 以外的副作用）。 */
export function readMemoryStats(ws) {
  const hd = harnessDir(ws);
  const memory = path.join(hd, 'memory');
  const entriesDir = path.join(memory, 'entries');
  const entries = [];
  let files = [];
  try {
    files = fs.readdirSync(entriesDir).filter((f) => f.endsWith('.md'));
  } catch { files = []; }
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(entriesDir, file), 'utf8'); } catch { continue; }
    const fm = frontmatterOf(text);
    const status = ['hot', 'cold', 'retired'].includes((fm.status ?? 'hot').trim().toLowerCase())
      ? (fm.status ?? 'hot').trim().toLowerCase()
      : 'hot';
    const scope = Object.hasOwn(MEMORY_QUOTA, (fm.scope ?? '').trim().toLowerCase())
      ? fm.scope.trim().toLowerCase()
      : 'shared';
    entries.push({
      file,
      scope,
      status,
      pinned: String(fm.pinned ?? '').toLowerCase() === 'true',
      symptoms: listOf(fm.symptoms),
      areas: listOf(fm.areas),
      useCount: Number(fm.use_count) || 0,
      lastUsedDays: daysAgo(fm.last_used),
      hasStatus: Object.hasOwn(fm, 'status'),
    });
  }
  const hot = entries.filter((e) => e.status === 'hot');
  const hotByScope = Object.fromEntries(Object.keys(MEMORY_QUOTA).map((s) => [s, hot.filter((e) => e.scope === s).length]));
  const quotaUsage = Object.fromEntries(Object.keys(MEMORY_QUOTA).map((s) => [s, {
    hot: hotByScope[s],
    quota: MEMORY_QUOTA[s],
    pct: MEMORY_QUOTA[s] > 0 ? Math.round((hotByScope[s] / MEMORY_QUOTA[s]) * 100) / 100 : null,
  }]));
  const views = {};
  for (const scope of Object.keys(MEMORY_QUOTA)) views[scope] = { chars: textSize(path.join(memory, 'views', `${scope}.md`)) };
  const rulesFile = path.join(hd, 'rules', 'engineering.md');
  const zeroUse = entries.filter((e) => e.useCount === 0 && (e.lastUsedDays == null || e.lastUsedDays > 30)).length;
  return {
    entries: {
      total: entries.length,
      hot: hot.length,
      cold: entries.filter((e) => e.status === 'cold').length,
      retired: entries.filter((e) => e.status === 'retired').length,
      pinned: hot.filter((e) => e.pinned).length,
    },
    hotByScope,
    quota: { ...MEMORY_QUOTA },
    quotaUsage,
    index: { chars: textSize(path.join(memory, 'index.md')) },
    views,
    rules: { exists: fs.existsSync(rulesFile), chars: textSize(rulesFile) },
    contractGaps: {
      missingStatus: entries.filter((e) => !e.hasStatus).length,
      missingAreas: entries.filter((e) => e.areas.length === 0).length,
      missingSymptoms: entries.filter((e) => e.symptoms.length === 0).length,
    },
    use: {
      zeroUse30d: entries.length > 0 ? Math.round((zeroUse / entries.length) * 100) / 100 : null,
      touchedDistinct30d: entries.filter((e) => e.lastUsedDays != null && e.lastUsedDays <= 30).length,
    },
  };
}

/** 从一段会话事件里挑出「读了哪条记忆」：只认 .harness/memory/entries/<file>.md 的 read。 */
export function memoryReadsIn(events, ws) {
  const root = path.join(harnessDir(ws), 'memory', 'entries') + path.sep;
  const seen = new Map();
  for (const e of events ?? []) {
    if (e?.type !== 'tool/call') continue;
    const d = e.data ?? {};
    if (d.name !== 'read') continue;
    let args = null;
    try { args = JSON.parse(d.arguments || '{}'); } catch { continue; }
    const raw = String(args.path ?? args.file_path ?? args.file ?? '');
    if (!raw) continue;
    const abs = path.resolve(raw);
    if (!abs.startsWith(root)) continue;
    const file = path.basename(abs);
    if (!seen.has(file)) seen.set(file, { file, at: Number.isFinite(Number(e.time)) ? new Date(Number(e.time)).toISOString() : new Date().toISOString() });
  }
  return [...seen.values()];
}

/** 某任务产出的条目（frontmatter source_task === task）。 */
export function entriesWithSourceTask(ws, task) {
  const dir = path.join(harnessDir(ws), 'memory', 'entries');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return []; }
  const out = [];
  for (const file of files) {
    try {
      const fm = frontmatterOf(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (String(fm.source_task ?? '').trim() === task) out.push(file);
    } catch { /* 读不了就跳过 */ }
  }
  return out;
}

/** 把「本任务读了哪些记忆」追加到本机日志（.harness/local/memory-reads.jsonl，gitignore）。 */
export function logMemoryReads(ws, reads) {
  if (!Array.isArray(reads) || reads.length === 0) return 0;
  const file = path.join(harnessDir(ws), 'local', 'memory-reads.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seen = new Set();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const j = JSON.parse(t);
        seen.add(`${j.file}|${String(j.at ?? '').slice(0, 10)}`);
      } catch { /* 坏行忽略 */ }
    }
  } catch { /* 首次写入 */ }
  const day = new Date().toISOString().slice(0, 10);
  const fresh = reads.filter((r) => !seen.has(`${r.file}|${day}`));
  if (fresh.length === 0) return 0;
  const lines = fresh.map((r) => JSON.stringify({ file: r.file, at: r.at ?? new Date().toISOString() })).join('\n');
  fs.appendFileSync(file, `${lines}\n`, 'utf8');
  return fresh.length;
}
