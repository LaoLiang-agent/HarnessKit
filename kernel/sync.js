// /hk-sync：资产仓库 git 同步 —— 自动提交本地变更 → pull --rebase →
// 纯追加文件三路自动合并 → push。非纯追加冲突中止 rebase 回滚、转人工。
// 说明：git 由插件 handler 直接 spawn（不经 bash 工具审批链），/hk-sync 本身是
// 显式用户命令即授权；归档后自动触发需 kit.json assets.autoSync=true 显式开启，
// 且所有 git 操作与结果都写入命令返回文本。
import fs from 'node:fs';
import path from 'node:path';
import { splitBoardRow, isBoardHeaderOrSeparator } from './board.js';
import { boardProblems } from './board-guard.js';
import { runGit } from './exec.js';

const APPEND_ONLY_FILES = new Set(['memory/index.md', 'specs/_index.md', 'tasks/board.md', 'tasks/claims.json']);
const APPEND_ONLY_RE = /^deliverables\/_archive\/[^/]+\/rounds\.md$/;
const MEMBER_BOARD_RE = /^tasks\/[a-z0-9][a-z0-9-]{0,31}\/board\.md$/;
// 成员分片是「单人单文件」：同步时按行三路合并，而不是前缀追加（同一人两台机器会改同一行）。

// --------------------------------------------------------------- 资产冲突的三路合并
// 看板不是“纯追加”：两边各改不同任务行、或同一任务一行先暂停后归档，都会让
// git 的文本冲突无法按前缀合并。这里只做确定性资产合并，仍把语义冲突留给人。

/** 解析看板行；返回 { task, cells }（7 列，解析器唯一实现在 kernel/board.js）。 */
function boardRow(line) {
  if (!line.startsWith('|')) return null;
  const cells = splitBoardRow(line);
  if (isBoardHeaderOrSeparator(cells)) return null;
  return { task: cells[0], cells, status: cells[1], at: cells[5], raw: line };
}

function boardMap(text) {
  const map = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const row = boardRow(line);
    if (row) map.set(row.task, row);
  }
  return map;
}

function chooseBoardRow(ours, theirs) {
  // 先看“上次活动”：远端可能在本机归档后又重开任务，较新的状态应生效。
  if (ours.at && theirs.at && ours.at !== theirs.at) {
    return ours.at > theirs.at ? ours : theirs;
  }
  if (!ours.at && theirs.at) return theirs;
  if (ours.at && !theirs.at) return ours;
  // 时间相同/缺失时，DONE 优先于非 DONE（归档是终态；重开需新时间）。
  if (ours.status !== theirs.status) {
    if (ours.status === 'DONE' && theirs.status !== 'DONE') return ours;
    if (theirs.status === 'DONE' && ours.status !== 'DONE') return theirs;
  }
  return null;
}

/**
 * 看板行级三路合并：
 * - 不同任务取并集；
 * - 同一任务单边改动取改动侧；
 * - 双边改动按状态（DONE 优先）/上次活动时间取较新侧；
 * - 无法判断返回 null，由调用方中止 rebase 转人工。
 */
export function mergeBoardText(baseText, oursText, theirsText) {
  const base = boardMap(baseText);
  const ours = boardMap(oursText);
  const theirs = boardMap(theirsText);
  const merged = new Map();
  for (const task of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
    const b = base.get(task);
    const o = ours.get(task);
    const t = theirs.get(task);
    if (!o && !t) continue; // 两边都删：正常删除
    if (o && !t) {
      if (!b) { merged.set(task, o); continue; } // 我们新增
      if (o.raw === b.raw) continue; // 对方删除、我们未改
      return null; // 删除/修改冲突
    }
    if (!o && t) {
      if (!b) { merged.set(task, t); continue; } // 对方新增
      if (t.raw === b.raw) continue; // 我们删除、对方未改
      return null;
    }
    if (o.raw === t.raw) { merged.set(task, o); continue; }
    if (b && o.raw === b.raw) { merged.set(task, t); continue; }
    if (b && t.raw === b.raw) { merged.set(task, o); continue; }
    const pick = chooseBoardRow(o, t);
    if (!pick) return null;
    merged.set(task, pick);
  }
  const out = [];
  const seen = new Set();
  for (const line of String(oursText ?? '').split('\n')) {
    const row = boardRow(line);
    if (!row) { out.push(line); continue; }
    if (seen.has(row.task)) continue;
    seen.add(row.task);
    if (merged.has(row.task)) out.push(merged.get(row.task).raw);
  }
  const extras = [...theirs.keys()].filter((task) => !ours.has(task) && merged.has(task));
  if (extras.length > 0) {
    let at = -1;
    for (let i = 0; i < out.length; i += 1) if (boardRow(out[i])) at = i;
    out.splice(at + 1, 0, ...extras.map((task) => merged.get(task).raw));
  }
  return out.join('\n');
}

/** 冲突标记行（`<<<<<<<`/`=======`/`>>>>>>>`）与 git 的 `\ No newline` 提示。 */
const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7})/;

/** 一个文件是否真的被写进了完整冲突标记（= 手解没收尾 / autostash pop 崩在这里）。 */
export function hasConflictMarkers(text) {
  return /^<{7}/m.test(String(text ?? '')) && /^={7}/m.test(String(text ?? '')) && /^>{7}/m.test(String(text ?? ''));
}

/**
 * 纯追加文件（claims.json / index 类）的三路合并：保留 base 行，再补双方新增行，按行去重。
 * 要求严格前缀追加会漏掉 EOL 归一/重排序后的同一语义文件；行级并集足够安全。
 *
 * 两个容易踩的坑（0.3.11 之前都在犯）：
 * - `split('\n')` 在每个输入末尾都留一个空串，直接拼进去会在**每条追加行之间插空行**，
 *   反复同步后 claims.json 就变成「一堆空行」；
 * - 空行不该被三路各自重复计入。这里先按文件类型归一：JSONL 一律不留空行，
 *   Markdown 索引最多保留一行空行（保留 base 的段落分隔，不随合并增长）。
 */
export function mergeAppendText(baseText, oursText, theirsText, { dropBlanks = false } = {}) {
  const seen = new Set();
  const out = [];
  const linesOf = (text) => {
    const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop(); // 去掉 split 的尾空串
    return lines;
  };
  // 先按 base 定版面：空行只来自 base，合并不会给文件「长出」新的空行。
  for (const line of linesOf(baseText)) {
    if (!line.trim()) {
      if (!dropBlanks && out.length > 0 && out[out.length - 1].trim()) out.push('');
      continue;
    }
    if (CONFLICT_MARKER_RE.test(line) || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  // 再补双方新增行；追加侧的空行只表示分块，不引入布局。
  for (const text of [oursText, theirsText]) {
    for (const line of linesOf(text)) {
      if (!line.trim() || CONFLICT_MARKER_RE.test(line) || seen.has(line)) continue;
      seen.add(line);
      out.push(line);
    }
  }
  while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
  return out.length ? `${out.join('\n')}\n` : '';
}

// ------------------------------------------------------- kit.json 结构合并与完整性守卫
// kit.json 是团队配置，两边各改不同键很常见（一端登记子工程、另一端调模型映射），
// 文本冲突直接中止 rebase 会逼人手工解冲突——而手工解冲突正是 2026-12-02 那次
// 把 kit.json 解丢、又被 `git add -A` 提交上远端的起点。这里做结构合并：
// 一边未改的键取改动侧；双方改同一键时保留本机；`sources` 按 name 取并集。

function plainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 稳定序列化（对象键排序），用于 JSON 结构等价判断。 */
function canonicalJson(v) {
  if (Array.isArray(v)) return v.map(canonicalJson);
  if (plainObject(v)) {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonicalJson(v[k]);
    return out;
  }
  return v;
}

function jsonEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));
}

/** kit.json 的 sources 列表：本机优先、按 name 并集（远端新增的子工程照常保留）。 */
function mergeSourceList(base, ours, theirs) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const b = list(base);
  const o = list(ours);
  const t = list(theirs);
  if (jsonEqual(o, b)) return t;
  if (jsonEqual(t, b)) return o;
  const out = o.slice();
  const names = new Set(out.filter((s) => plainObject(s) && typeof s.name === 'string').map((s) => s.name));
  for (const item of t) {
    if (plainObject(item) && typeof item.name === 'string') {
      if (names.has(item.name)) continue;
      names.add(item.name);
      out.push(item);
    } else if (!out.some((x) => jsonEqual(x, item))) {
      out.push(item);
    }
  }
  return out;
}

function mergeJsonValue(base, ours, theirs) {
  if (jsonEqual(ours, base)) return theirs;
  if (jsonEqual(theirs, base)) return ours;
  if (jsonEqual(ours, theirs)) return ours;
  if (plainObject(ours) && plainObject(theirs) && (base === undefined || plainObject(base))) {
    const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(ours), ...Object.keys(theirs)]);
    const out = {};
    for (const key of keys) {
      const merged = mergeJsonValue(base?.[key], ours[key], theirs[key]);
      if (merged !== undefined) out[key] = merged;
    }
    return out;
  }
  // 数组/标量双方都改：本机优先（sources 在下面单独按 name 并集）
  return ours;
}

/**
 * kit.json 三路结构合并（本机优先、远端新增键保留）。
 * 参数顺序：base、local（本机）、remote（远端）。
 * 返回合并后的完整 JSON 文本；任一侧解析失败或顶层不是对象时返回 null（交人工）。
 */
export function mergeKitJson(baseText, localText, remoteText) {
  const parse = (text) => {
    try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
  };
  const base = parse(baseText);
  const ours = parse(localText);
  const theirs = parse(remoteText);
  if (!base.ok || !ours.ok || !theirs.ok) return null;
  if (!plainObject(base.value) || !plainObject(ours.value) || !plainObject(theirs.value)) return null;
  const merged = mergeJsonValue(base.value, ours.value, theirs.value);
  if (!plainObject(merged)) return null;
  merged.sources = mergeSourceList(base.value.sources, ours.value.sources, theirs.value.sources);
  return `${JSON.stringify(merged, null, 2)}\n`;
}

/** rebase / autostash-pop 冲突的 stage 语义：:2: 是上游（远端），:3: 是本机提交/stash；
 *  本地优先要把两边的顺序反过来传。
 */
function mergeKitStages(base, ours, theirs) {
  return mergeKitJson(base, theirs, ours);
}

/** 冲突文件的确定性合并结果（不落盘）：kit.json / 看板行 / 纯追加。合不了返回 null。 */
async function conflictMergeText(g, rel) {
  const ours = await g(['show', `:2:${rel}`]);
  const theirs = await g(['show', `:3:${rel}`]);
  if (ours.code !== 0 || theirs.code !== 0) return null;
  const base = await g(['show', `:1:${rel}`]);
  if (rel === 'tasks/board.md' || isMemberBoard(rel)) {
    if (base.code !== 0) return null;
    return mergeBoardText(base.stdout, ours.stdout, theirs.stdout);
  }
  if (rel === 'kit.json') {
    if (base.code !== 0) return null;
    return mergeKitStages(base.stdout, ours.stdout, theirs.stdout);
  }
  if (isAppendOnly(rel)) {
    // 双方各自新建同一文件（无 base）也按并集处理：追加日志不该转人工。
    // JSONL（claims.json）不留空行；Markdown 索引保留 base 的段落分隔。
    return mergeAppendText(base.code === 0 ? base.stdout : '', ours.stdout, theirs.stdout, { dropBlanks: rel.endsWith('.json') });
  }
  return null;
}

/** 单个冲突文件的确定性合并并 `git add`；合不了返回 false。 */
export async function autoMergeConflictedFile(g, hd, rel) {
  const text = await conflictMergeText(g, rel);
  if (text === null) return false;
  fs.writeFileSync(path.join(hd, rel), text, 'utf8');
  const add = await g(['add', '--', rel]);
  return add.code === 0;
}

/**
 * 提交前清掉「冲突标记被当内容」的残留（手解冲突没解完，或 autostash pop 冲突后
 * 又跑了一次同步）：追加日志类文件能按行并集确定性修好；其余文件一律阻止提交。
 *
 * 为什么必须在 `git add` 之后查：`add -A` 会把未解决的文件原样进索引，
 * 随后 commit 就把 `<<<<<<<` 写进历史（2026-12-09 claims.json 实测已发生）。
 */
async function repairStagedConflictMarkers(g, hd) {
  const listed = await g(['grep', '--cached', '-l', '-E', '^<{7}', '--', '.']);
  const staged = listed.code === 0 ? listed.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  const repaired = [];
  const blocked = [];
  for (const rel of staged) {
    const abs = path.join(hd, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (!hasConflictMarkers(text)) continue; // 只是正文里出现 <<<<<<<，不是整段冲突
    if (!isAppendOnly(rel) && !isMemberBoard(rel)) { blocked.push(rel); continue; }
    const fixed = mergeAppendText('', text, '', { dropBlanks: rel.endsWith('.json') });
    if (!fixed) { blocked.push(rel); continue; }
    fs.writeFileSync(abs, fixed, 'utf8');
    await g(['add', '--', rel]);
    repaired.push(rel);
  }
  return { repaired, blocked };
}

/** 收尾 pull --rebase --autostash 留下的 autostash 副本（已重新应用到工作区时）。 */
async function dropAutostash(g) {
  const list = (await g(['stash', 'list'])).stdout.trim().split('\n').filter(Boolean);
  const idx = list.findIndex((l) => /autostash$/.test(l));
  if (idx >= 0) await g(['stash', 'drop', `stash@{${idx}}`]);
}

/**
 * kit.json 完整性守卫：独立资产仓库必须始终带着 kit.json。
 * - 工作区缺失（删除可能已进 HEAD）→ 给出从 git 恢复的具体命令；
 * - 删除已暂存（文件还在）→ 提示先恢复 index。
 * 返回 null 表示正常；否则返回可直接展示的中文说明。
 */
export async function kitProtectionProblem(hd) {
  const g = (args) => runGit(args, { cwd: hd, timeoutMs: 15_000 });
  const abs = path.join(hd, 'kit.json');
  const stagedDelete = (await g(['diff', '--cached', '--name-only', '--diff-filter=D', '--', 'kit.json'])).stdout.trim();
  const inHead = (await g(['ls-tree', '--name-only', 'HEAD', '--', 'kit.json'])).stdout.trim();
  if (fs.existsSync(abs) && !stagedDelete) return null;
  if (fs.existsSync(abs)) {
    // Windows 上的典型假象：HEAD 里有 Windows 非法路径，git 重建索引时在它那里中断，
    // 排在后面的 kit.json 进不了索引 → status 显示“已删除”，文件其实一直在盘上。
    // 这时 checkout/git add 都不可靠，先把真正原因摆出来（2026-12-02 事故）。
    const tree = await g(['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
    const bad = windowsPathProblems(tree.code === 0 ? tree.stdout.split('\0').filter(Boolean) : []);
    if (bad.length > 0) {
      return `\`kit.json\` 显示成「已删除」是假象：资产仓库 HEAD 里有 ${bad.length} 个 Windows 上无法检出的路径，` +
        'git 重建索引时在这些路径处中断，排在后面的 `kit.json` 等条目进不了索引（文件其实还在工作区）。任何 `git add -A` 都会把这个假删除提交上去。\n' +
        bad.map((b) => `- \`${b.path}\`（${b.reason}）`).join('\n') +
        '\n修复：让最近推送的同事（Mac/Linux 机器）用 `git mv` 改成合法名并推送；修复提交到远端后，本机先「拉取」（拉取前会检查远端树，干净才拉），索引会随干净目录树一起恢复。不要对 kit.json 单独 checkout / git add。';
    }
    return '`kit.json` 的删除已暂存（文件还在工作区），已阻止提交/同步：这类删除一旦提交，所有机器都会缺配置。\n' +
      '恢复：`cd .harness && git checkout HEAD -- kit.json`（同时清掉暂存的删除），再重试。';
  }
  if (inHead) {
    return '资产仓库的 `kit.json` 在工作区被删掉了（HEAD 里仍有），已阻止提交/同步：这类删除一旦推上去，所有机器都会变成「未初始化」。\n' +
      '恢复：`cd .harness && git checkout HEAD -- kit.json`（若本来就想去掉本地改动，也用它），再重试。';
  }
  const del = await g(['log', '--diff-filter=D', '--format=%h %s', '-1', '--', 'kit.json']);
  if (del.code === 0 && del.stdout.trim()) {
    const [short, ...rest] = del.stdout.trim().split(' ');
    return `资产仓库的 \`kit.json\` 已被一次提交删掉（最近删除：\`${short} ${rest.join(' ')}\`），已阻止提交/同步：这会让所有机器缺配置。\n` +
      `恢复：\`cd .harness && git checkout ${short}^ -- kit.json\`，再检查内容后提交；若确实要删，先与团队确认。`;
  }
  // 历史里从来没有 kit.json：按「未初始化」处理，不在这里拦。
  return null;
}

/** 本地时间戳（git 提交信息用本地时间，避免 UTC 与看板时间差 8 小时）。 */
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function isAppendOnly(rel) {
  return APPEND_ONLY_FILES.has(rel) || APPEND_ONLY_RE.test(rel);
}

/** 成员看板分片：冲突时按看板行三路合并（不是纯追加）。 */
export function isMemberBoard(rel) {
  return MEMBER_BOARD_RE.test(rel);
}

/**
 * 提交前的看板完整性预检：加密密文/二进制/比 HEAD 少行，都在 `git add` 之前拦住。
 * 2026-12-11：Windows 机器上的透明加密让看板被读成空文件，`add -A` 把「8 行 → 1 行」
 * 的截断直接提交推送；这里让同步失败并给出恢复命令，而不是把坏内容推给全队。
 */
export async function boardIntegrityProblems(g, hd, rels = null) {
  const scoped = Array.isArray(rels) ? new Set(rels) : null;
  const changed = (await g(['status', '--porcelain']))
    .stdout.split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  const boards = changed.filter((rel) => (rel === 'tasks/board.md' || isMemberBoard(rel)) && (!scoped || scoped.has(rel)));
  const problems = [];
  for (const rel of boards) {
    const abs = path.join(hd, rel);
    if (!fs.existsSync(abs)) continue; // 删除看板不在这里拦（doctor 会提示）
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (cause) {
      problems.push(`${rel}：读不出来（${String(cause?.message ?? cause).split('\n')[0]}）`);
      continue;
    }
    const head = await g(['show', `HEAD:${rel}`]);
    const issues = boardProblems(text, { headText: head.code === 0 ? head.stdout : null });
    if (issues.length > 0) problems.push(`${rel}：${issues.join('；')}`);
  }
  return problems;
}

const ok = (text, extra) => ({ kind: 'success', text, ...(extra ?? {}) });
const fail = (text) => ({ kind: 'error', text });

// 资产同步防误删：一次同步删除太多已跟踪文件，通常不是正常业务变更，而是本地 clone
// 不完整/工作区被误删/打开了错误目录。宁可挡住让人确认，也不要自动 commit+push。
const MASS_DELETE_MIN = 10;
const MASS_DELETE_RATIO = 0.05;
const CORE_ASSET_DIRS = ['specs/', 'memory/', 'tasks/', 'codebase-guide/'];

const SUSPICIOUS_RE = /(^|\/)(?:\.env(?:\..*)?|\.DS_Store|id_rsa.*|.*\.(?:log|tmp|draft\.md|key|pem|p12|pfx))$/i;
const LARGE_FILE_BYTES = 5 * 1024 * 1024;

/** 把 git status 的 -z 输出拆成 已跟踪/未跟踪/删除 三类（preview 与 apply 共用）。 */
export function parseAssetStatus(raw, hd) {
  const tracked = [];
  const untracked = [];
  const deleted = [];
  const parts = String(raw ?? '').split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i];
    if (!rec) continue;
    const code = rec.slice(0, 2);
    const rel = rec.slice(3);
    if (!rel) continue;
    if (code[0] === 'R' || code[0] === 'C') i += 1; // 下一段是旧路径
    const item = { path: rel, status: code };
    if (code === '??') {
      item.suspicious = SUSPICIOUS_RE.test(rel);
      try {
        const st = fs.statSync(path.join(hd, rel));
        item.bytes = st.size;
        item.large = st.isFile() && st.size > LARGE_FILE_BYTES;
      } catch { /* ignore */ }
      untracked.push(item);
    } else if (code.includes('D')) deleted.push(item);
    else tracked.push(item);
  }
  return { tracked, untracked, deleted };
}

function safePaths(hd, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return { error: '未选择要提交的文件' };
  const out = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) return { error: '提交路径为空' };
    const rel = raw.replaceAll('\\', '/').replace(/^\.\//, '');
    if (rel.startsWith('/') || rel.split('/').includes('..')) return { error: `非法路径：${raw}` };
    const abs = path.resolve(hd, rel);
    if (abs !== hd && !abs.startsWith(hd + path.sep)) return { error: `路径越界：${raw}` };
    out.push(rel);
  }
  return { paths: [...new Set(out)] };
}

/* ---------------------------------------------- Windows 非法路径预检
 * 半角冒号、<>"|?* 等字符与 CON/NUL 等设备名在 macOS/Linux 上合法，但 Windows 上
 * `git read-tree`/checkout 会 `fatal: make_cache_entry failed` 中断，索引停在出错
 * 路径之前——kit.json 等后续条目进不了索引，`git status` 显示 `D kit.json`（幻影
 * 删除），任何 `git add -A` 都会把它当真删提交（2026-12-02 事故根因）。
 */
const WINDOWS_BAD_CHAR_RE = /[<>:"|?*\u0000-\u001f]/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** 单个仓库相对路径在 Windows 上是否非法；非法返回原因，合法返回 null。 */
export function windowsPathProblem(rel) {
  for (const part of String(rel ?? '').split('/')) {
    if (!part) continue;
    const bad = part.match(WINDOWS_BAD_CHAR_RE);
    if (bad) return `含 Windows 保留字符 \`${bad[0]}\``;
    if (/[ .]$/.test(part)) return '以空格或点结尾';
    if (WINDOWS_RESERVED_RE.test(part)) return '是 Windows 保留设备名';
  }
  return null;
}

/** 从路径列表里挑出 Windows 非法项：[{ path, reason }]。 */
export function windowsPathProblems(paths) {
  const out = [];
  for (const p of paths ?? []) {
    const reason = windowsPathProblem(p);
    if (reason) out.push({ path: String(p), reason });
  }
  return out;
}

/** 读取某个 ref 的完整路径列表；ref 不存在（首次同步）返回 []。 */
async function treePaths(g, ref) {
  const r = await g(['ls-tree', '-r', '-z', '--name-only', ref]);
  return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}

/** 本机待推送的最终目录树里、远端还没有的 Windows 非法路径（已共享出去的不算本次责任）。 */
async function introducedWindowsPaths(g, remote, branch) {
  const [head, base] = await Promise.all([treePaths(g, 'HEAD'), treePaths(g, `${remote}/${branch}`)]);
  const shared = new Set(base);
  return windowsPathProblems(head.filter((p) => !shared.has(p)));
}

/**
 * sparse checkout 是否真的让工作区不完整：有 skip-worktree 条目才算部分检出。
 *  只配了 core.sparseCheckout=true 但工作区完整（外部工具留下的空壳配置）不应阻止同步。 */
export async function sparseCheckoutPartial(g) {
  const enabled = await g(['config', '--bool', 'core.sparseCheckout']);
  if (enabled.code !== 0 || enabled.stdout.trim() !== 'true') return { enabled: false, skipped: 0 };
  const ls = await g(['ls-files', '-v']);
  const skipped = ls.code === 0 ? ls.stdout.split('\n').filter((l) => l.startsWith('S ')).length : 0;
  return { enabled: true, skipped };
}

/** 工作区里仍未解决的冲突文件（相对路径）。 */
async function unmergedPaths(g) {
  const r = await g(['diff', '--name-only', '--diff-filter=U']);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

/**
 * 资产仓库中间状态自愈：脚本被关掉/外部 git 工具打断后，`.harness` 可能停在
 * rebase 中途或部分检出（sparse checkout）——这两种状态下任何同步都会失败，
 * 面板按钮点了也“没反应”。同步/拉取是人的显式动作，先回到完整、非中途状态：
 * - rebase 中途 → `git rebase --abort` 回到拉取前（手工冲突改动不再保留，已提交历史不变）；
 * - rebase 状态不完整（head-name 丢失等，--abort 还原不了）→ `git rebase --quit`
 *   只清状态、不动工作区，再切回原分支；有未解决冲突文件时给逐文件命令，不自动提交；
 * - sparse checkout（真有 skip-worktree 文件）→ 关闭并恢复完整工作区。
 * 返回 { actions, failures }，由调用方写进结果；失败时给出可复制命令。
 */
export async function recoverRepoState(hd, { branch = null } = {}) {
  const g = (args, timeoutMs = 300_000) => runGit(args, { cwd: hd, timeoutMs });
  const actions = [];
  const failures = [];
  const rebaseDir = ['rebase-merge', 'rebase-apply']
    .find((d) => fs.existsSync(path.join(hd, '.git', d)));
  if (rebaseDir) {
    const r = await g(['rebase', '--abort']);
    if (r.code === 0) {
      actions.push('已中止上次中断的 rebase，回到拉取前状态');
    } else {
      // 状态不完整（2026-12-02：索引被非法路径搞坏后，rebase-merge 里只剩空壳，
      // 缺 head-name 会让 --abort 永远失败）→ --quit 只清理状态，不动工作区文件。
      const quit = await g(['rebase', '--quit']);
      if (quit.code !== 0) {
        failures.push(`rebase 状态不完整，\`git rebase --abort\` 与 \`--quit\` 都失败（${(quit.stderr || quit.stdout).trim().split('\n')[0] || '未知原因'}）：在 .harness 手工执行 \`git rebase --quit\`；仍失败时只删除 \`.git/rebase-merge\`（状态目录，不动工作区文件）后再试`);
      } else {
        actions.push('上次 rebase 状态不完整（无法自动还原），已用 `git rebase --quit` 清理中间状态，工作区文件未改动');
        const target = branch ?? '<原分支>';
        if (!(await g(['branch', '--show-current'])).stdout.trim() && branch) {
          const sw = await g(['switch', branch]);
          if (sw.code === 0) actions.push(`已切回分支 \`${branch}\``);
        }
        const left = await unmergedPaths(g);
        const branchNow = (await g(['branch', '--show-current'])).stdout.trim();
        if (left.length > 0) {
          failures.push(
            `rebase 状态已清理，但工作区还有 ${left.length} 个未解决的冲突文件，先把它们处理掉再同步：\n` +
              left.map((f) => `- \`${f}\`：保留本机版本 \`git checkout ${target} -- ${f}\`；保留远端版本 \`git checkout --ours -- ${f}\`；处理完 \`git add ${f}\``).join('\n') +
              `\n全部处理完后执行 \`git switch ${target}\`（若当前已是该分支可跳过），再重试同步。`,
          );
        } else if (!branchNow) {
          failures.push(`rebase 状态已清理，但当前不在任何分支：执行 \`git switch ${target}\` 后重试同步`);
        }
      }
    }
  }
  const sparse = await sparseCheckoutPartial(g);
  if (sparse.enabled && sparse.skipped > 0) {
    let r = await g(['sparse-checkout', 'disable']);
    if (r.code !== 0) {
      await g(['config', 'core.sparseCheckout', 'false']);
      r = await g(['read-tree', '-mu', 'HEAD']);
    }
    if (r.code === 0) actions.push(`已关闭 sparse checkout，恢复完整工作区（${sparse.skipped} 个文件被排除过）`);
    else failures.push(`关闭 sparse checkout 失败（${(r.stderr || r.stdout).trim().split('\n')[0] || '未知原因'}），请手工执行：cd .harness && git sparse-checkout disable`);
  }
  return { actions, failures };
}

/**
 * 同步前安全检查（导出供测试）。
 * @returns {Promise<{ok:true, tracked:number, deleted:string[]}|{ok:false, text:string}>}
 */
export async function checkSyncSafety(hd, { allowDeletions = false, paths = null } = {}) {
  const g = (args) => runGit(args, { cwd: hd, timeoutMs: 30_000 });
  const shallow = await g(['rev-parse', '--is-shallow-repository']);
  if (shallow.code === 0 && shallow.stdout.trim() === 'true') {
    return { ok: false, text: '资产仓库是浅克隆（shallow clone），可能缺少历史资产，已阻止同步。请重新完整 clone `.harness` 后再试。' };
  }
  const sparse = await sparseCheckoutPartial(g);
  if (sparse.enabled && sparse.skipped > 0) {
    return {
      ok: false,
      text: `资产仓库是部分检出（sparse checkout 排除了 ${sparse.skipped} 个已跟踪文件），同步会误删/误推，已阻止。\n` +
        '修复：`cd .harness && git sparse-checkout disable`（老 git：`git config core.sparseCheckout false && git read-tree -mu HEAD`），再重试 `/hk-sync`。',
    };
  }
  const trackedOut = await g(['ls-files']);
  const tracked = trackedOut.code === 0 ? trackedOut.stdout.split('\n').filter(Boolean).length : 0;
  const delOut = await Promise.all([
    g(['diff', '--name-only', '--diff-filter=D']),
    g(['diff', '--cached', '--name-only', '--diff-filter=D']),
  ]);
  const allDeleted = [...new Set(delOut.flatMap((r) => (r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [])))];
  const deleted = Array.isArray(paths) ? allDeleted.filter((f) => paths.includes(f)) : allDeleted;
  if (allowDeletions || deleted.length === 0) return { ok: true, tracked, deleted };
  // 只对核心资产做“批量删除”硬拦截：deliverables 的任务目录归档删除是正常操作，
  // 不应因为一次移动 10+ 个交付物文件而误伤。clone 不完整通常会同时丢掉 specs/memory/tasks。
  const coreDeletes = deleted.filter((f) => CORE_ASSET_DIRS.some((d) => f.startsWith(d)));
  const ratio = tracked > 0 ? coreDeletes.length / tracked : 0;
  const mass = coreDeletes.length >= MASS_DELETE_MIN || (coreDeletes.length >= 3 && ratio >= MASS_DELETE_RATIO);
  if (!mass) return { ok: true, tracked, deleted };
  const sample = coreDeletes.slice(0, 8).map((f) => `- \`${f}\``).join('\n');
  return {
    ok: false,
    text: `检测到 ${coreDeletes.length} 个核心资产文件被删除（specs/memory/tasks/codebase-guide，占仓库 ${Math.round(ratio * 100)}%），已阻止同步。\n` +
      `deliverables 的归档移动不在此拦截范围；这通常意味着资产仓库 clone 不完整、工作区文件被误删，或打开了错误的目录。\n${sample}${coreDeletes.length > 8 ? '\n- …' : ''}\n\n` +
      `请先检查 \`git status\`；确认是正常批量删除后，运行 \`/hk-sync --allow-deletions\`。`,
  };
}

/**
 * 资产布局探测（.harness 的 git 归属）：
 * - 'repo'     ：.harness 自带 .git（独立资产仓库，/hk-sync 作用对象）
 * - 'embedded' ：.harness 无独立 .git，但被工作区某级父 git 仓库跟踪（随根仓库共享，
 *               同步走根仓库的 commit/push，/hk-sync 不适用）
 * - 'plain'    ：纯本地，无任何 git 管理
 * @returns {Promise<{layout:'repo'|'embedded'|'plain', repoRoot?:string, rel?:string}>}
 *   repoRoot = 跟踪 .harness 的仓库根；rel = .harness 相对该根的路径（多为 '.harness'）
 */
export async function assetsLayout(ws) {
  const hd = path.join(ws, '.harness');
  if (fs.existsSync(path.join(hd, '.git'))) return { layout: 'repo' };
  if (!fs.existsSync(hd)) return { layout: 'plain' };
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: hd, timeoutMs: 15_000 });
  if (top.code !== 0 || !top.stdout.trim()) return { layout: 'plain' };
  // macOS /var→/private/var 等符号链接：git 返回 realpath，两侧统一后再求相对路径
  const repoRoot = fs.realpathSync(top.stdout.trim());
  const rel = path.relative(repoRoot, fs.realpathSync(hd));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { layout: 'plain' };
  // 物理嵌套不等于被跟踪：父仓库必须真的管理 .harness 下的文件
  const tracked = await runGit(['ls-files', '--', rel], { cwd: repoRoot, timeoutMs: 15_000 });
  if (tracked.code !== 0 || !tracked.stdout.trim()) return { layout: 'plain' };
  return { layout: 'embedded', repoRoot, rel };
}

/** 同步预览：只读 git status，供 UI 让用户勾选要提交的文件。
 *
 * 同时返回本地领先/落后远端的提交数：改动已经 commit 但还没 push 时，
 * `git status` 是干净的（三个列表都为空），只报「待提交 0 个文件」会让面板
 * 弹出空白对话框、按钮还不可点（2026-12-04 实测）。前端据此提供「直接推送」。 */
export async function previewSync(ws) {
  const hd = path.join(ws, '.harness');
  if (!fs.existsSync(path.join(hd, '.git'))) {
    return fail('资产目录 `.harness/` 没有独立 git（embedded/本地模式），面板同步不适用。');
  }
  const g = (args) => runGit(args, { cwd: hd, timeoutMs: 30_000 });
  const branch = (await g(['branch', '--show-current'])).stdout.trim() || 'unknown';
  const raw = await g(['status', '--porcelain=v1', '-z']);
  if (raw.code !== 0) return fail(`读取 git status 失败：${raw.stderr || raw.stdout}`);
  const files = parseAssetStatus(raw.stdout, hd);
  // 只读本地远端引用（不做 fetch，避免预览等待网络）；面板健康检查会定时 fetch。
  const upstream = await g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const hasUpstream = upstream.code === 0 && !!upstream.stdout.trim();
  let ahead = 0;
  let behind = 0;
  if (hasUpstream) {
    const counts = (await g(['rev-list', '--left-right', '--count', 'HEAD...@{u}'])).stdout.trim().split(/\s+/);
    ahead = Number(counts[0]) || 0;
    behind = Number(counts[1]) || 0;
  }
  const pending = files.tracked.length + files.untracked.length + files.deleted.length;
  const text = pending > 0
    ? `待提交 ${pending} 个文件${ahead > 0 ? `；本地另有 ${ahead} 个提交待推送` : ''}`
    : ahead > 0
      ? `没有待提交文件；本地领先 ${ahead} 个提交，可直接推送`
      : '没有待提交文件，也没有待推送提交';
  return ok(text, {
    preview: { branch, ...files, ahead, behind, hasUpstream, upstream: hasUpstream ? upstream.stdout.trim() : null },
  });
}

/**
 * 仅拉取远端：不提交、不 push。
 *
 * 工作区常有未提交的资产改动（看板/交付物正在编辑），原先“脏就拒绝”会让面板的
 * 「拉取」按钮必然失败。这里用 `--autostash` 把本地改动暂存，rebase 完再恢复：
 * - 双方改动不重叠（常见：各自改看板不同行）→ 自动合并，工作区仍保持未提交；
 * - 重叠冲突 → 远端更新已落地、原改动保留在 stash，返回可执行的冲突指引。
 */
export async function pullAssets(ws, kit, { platform = process.platform } = {}) {
  const hd = path.join(ws, '.harness');
  if (!fs.existsSync(path.join(hd, '.git'))) {
    return fail('资产目录 `.harness/` 没有独立 git，面板拉取不适用；请在根仓库 git pull。');
  }
  const g = (args) => runGit(args, { cwd: hd, timeoutMs: 120_000 });
  // 上次同步被关闭/外部工具打断留下的中间状态（rebase 中途、部分检出）会让拉取必然失败，
  // 表现为“点了拉取没反应”。这是显式动作，先自愈再继续，动作写进结果。
  const repaired = await recoverRepoState(hd, { branch: kit?.assets?.branch ?? null });
  if (repaired.failures.length > 0) {
    return fail(`资产仓库处于中间状态，自动修复失败：\n${repaired.failures.map((f) => `- ${f}`).join('\n')}\n修复后重试「拉取远端」或 \`/hk-sync\`。`);
  }
  if (!(await g(['branch', '--show-current'])).stdout.trim()) {
    return fail(`资产仓库当前不在任何分支（detached HEAD），已停止拉取。先执行 \`cd .harness && git switch ${kit?.assets?.branch || '<原分支>'}\` 再重试。`);
  }
  const repairNote = repaired.actions.length > 0 ? `\n- ${repaired.actions.join('\n- ')}` : '';
  const remotes = (await g(['remote'])).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (remotes.length === 0) return fail('资产仓库尚无远端，无法拉取。');
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  const currentBranch = (await g(['branch', '--show-current'])).stdout.trim();
  const branch = kit?.assets?.branch || currentBranch || 'master';
  if (currentBranch && currentBranch !== branch) {
    return fail(`当前分支 ${currentBranch} 与 kit.json 要求的 ${branch} 不一致；请先切换分支再拉取。`);
  }
  const dirty = !!(await g(['status', '--porcelain'])).stdout.trim();
  const fetched = await g(['fetch', remote, branch]);
  if (fetched.code !== 0) {
    const out = fetched.stderr || fetched.stdout;
    if (/couldn't find remote ref|does not appear to be/i.test(out)) return ok(`远端暂无 ${branch} 分支，无需拉取。`);
    return fail(`fetch 失败（未提交任何本地文件）：\n${out}`);
  }
  // Windows 上拉取含非法路径的目录树会把索引直接搞坏（2026-12-02）：先看远端树再决定拉不拉。
  if (platform === 'win32') {
    const incoming = windowsPathProblems(await treePaths(g, `${remote}/${branch}`));
    if (incoming.length > 0) {
      return fail(
        `已停止拉取：远端 \`${remote}/${branch}\` 里有 ${incoming.length} 个 Windows 上无法检出的路径，拉下来会让本机 git 索引中断（kit.json 等文件会显示成「已删除」）。\n` +
          incoming.map((b) => `- \`${b.path}\`（${b.reason}）`).join('\n') +
          '\n请让最近推送的同事（Mac/Linux 机器）用 `git mv` 改成合法名并推送后再拉取；本机不用先做任何 git 操作。',
      );
    }
  }
  const pull = await g(['pull', '--rebase', '--autostash', remote, branch]);
  const out = pull.stderr || pull.stdout;
  const conflicts = (await g(['diff', '--name-only', '--diff-filter=U'])).stdout
    .trim()
    .split('\n')
    .filter(Boolean);
  if (pull.code !== 0 || conflicts.length > 0) {
    if (/couldn't find remote ref|does not appear to be/i.test(out)) {
      return ok(`远端暂无 ${branch} 分支，无需拉取。`);
    }
    if (conflicts.length > 0) {
      const rebasing = fs.existsSync(path.join(hd, '.git', 'rebase-merge'))
        || fs.existsSync(path.join(hd, '.git', 'rebase-apply'));
      // 配置/纯追加/看板分片冲突都可确定性合并（kit.json 结构合并、claims.json 行并集、
      // 看板行三路），不该逼人手工解——手工解冲突正是 2026-12-02 把 kit.json 解丢的入口。
      {
        // 逐文件确定性合并：能解的先解掉（claims.json / 看板 / kit.json 这些常见冲突
        // 不该被别的文件连累成“整批转人工”），只有解不了的文件留给人工。
        const merged = [];
        const blocked = [];
        for (const f of conflicts) {
          const text = await conflictMergeText(g, f);
          if (text === null) { blocked.push(f); continue; }
          fs.writeFileSync(path.join(hd, f), text, 'utf8');
          await g(['add', '--', f]);
          merged.push(f);
        }
        if (blocked.length === 0) {
          if (rebasing) {
            const cont = await g(['-c', 'core.editor=true', 'rebase', '--continue']);
            if (cont.code !== 0) {
              if (merged.length > 0) {
                return fail(`以下文件已自动合并：${merged.map((f) => `\`${f}\``).join('、')}；但 \`rebase --continue\` 失败（本地改动未丢）：\n${(cont.stderr || cont.stdout).trim()}\n\n解决后执行 \`git add <文件> && git rebase --continue\`。`);
              }
              return fail(`冲突已自动合并，但 \`rebase --continue\` 失败（本地改动未丢）：\n${(cont.stderr || cont.stdout).trim()}`);
            }
          } else {
            await dropAutostash(g);
          }
          return ok(`已拉取；冲突已自动合并（${merged.map((f) => `\`${f}\``).join('、')}），本地改动未丢。${repairNote}`);
        }
        if (merged.length > 0) {
          // 有文件解不了：先把已解掉的写回并暂存，剩下的按原样留给人工——
          // 下次解决时 claims 之类的常见冲突不会再来一遍。
          return fail(
            `以下文件可自动合并、已就地解冲突并暂存：${merged.map((f) => `\`${f}\``).join('、')}\n` +
              `仍需人工处理：${blocked.map((f) => `\`${f}\``).join('、')}\n\n` +
              (rebasing
                ? '解决剩余文件后执行 `git add <文件> && git rebase --continue`；放弃本次 rebase：`git rebase --abort`。'
                : '冲突标记只写在剩余文件里；解决并 `git add` 后，再 `git stash drop` 丢弃 autostash 副本。'),
          );
        }
      }
      return fail(
        `已拉取远端提交，但本地未提交改动与远端冲突（未覆盖你的任何改动）：\n${conflicts.map((f) => `- \`${f}\``).join('\n')}\n\n` +
          (rebasing
            ? `rebase 仍在进行中。解决冲突后执行 \`git add <文件> && git rebase --continue\`；如需放弃本次 rebase 回到拉取前状态：\`git rebase --abort\`（本地改动仍在 stash）。`
            : '冲突标记已写入上述文件；解决后执行 `git add <文件>`，确认无误再 `git stash drop` 丢弃 autostash 副本。') +
          '\n原改动完整保存在 `git stash` 中（标记 `autostash`），不会丢失。',
      );
    }
    if (/untracked working tree files would be overwritten/i.test(out)) {
      return fail(
        `远端新增的文件与本地未跟踪文件同名，已停止拉取（未覆盖本地文件）。请先移动/改名或提交这些本地文件后重试：\n${out}`,
      );
    }
    return fail(`拉取失败（未提交任何本地文件）：\n${out}`);
  }
  if (/already up[ -]to[ -]date/i.test(pull.stdout + pull.stderr)) {
    return ok(`远端无新提交。${repairNote}`);
  }
  return ok((dirty
    ? '已拉取并 rebase 远端提交；本地未提交变更已自动暂存并恢复。'
    : '已拉取并 rebase 远端提交。') + repairNote);
}

function looksArchived(text) {
  return /##\s*R\d+（/.test(String(text ?? '')) || /状态\*\*：approved/.test(String(text ?? ''));
}

/** 归档侧（含 R<N> 段或 approved）优先；两边都是归档内容则交人工。 */
function pickArchivedText(a2, a3) {
  const list = [a2, a3].filter((r) => r && r.code === 0 && r.stdout.trim());
  if (list.length === 0) return null;
  if (list.length === 1) return list[0].stdout;
  if (a2.stdout === a3.stdout) return a2.stdout;
  const archived = list.filter((r) => /##\s*R\d+（/.test(r.stdout) || /状态\*\*：approved/.test(r.stdout));
  return archived.length === 1 ? archived[0].stdout : null;
}

/** 处理“本地已归档 / 远端暂停”的 rename/rename：保留归档，删除 paused 与源 proposal。 */
async function resolveArchivedProposal(g, hd, conflicts, unresolved, merged) {
  const tasks = new Set();
  for (const p of conflicts) {
    const archive = p.match(/^deliverables\/_archive\/([^/]+)\/proposal\.md$/);
    const paused = p.match(/^deliverables\/([^/]+)\/proposal\.paused\.md$/);
    if (archive) tasks.add(archive[1]);
    if (paused) tasks.add(paused[1]);
  }
  for (const task of tasks) {
    const archive = `deliverables/_archive/${task}/proposal.md`;
    const paused = `deliverables/${task}/proposal.paused.md`;
    const source = `deliverables/${task}/proposal.md`;
    const archiveAbs = path.join(hd, archive);
    const p2 = await g(['show', `:2:${paused}`]);
    const p3 = await g(['show', `:3:${paused}`]);
    if (p2.code !== 0 && p3.code !== 0) continue; // 对方没有暂停态，交给普通规则

    let text = null;
    if (conflicts.includes(archive)) {
      const a2 = await g(['show', `:2:${archive}`]);
      const a3 = await g(['show', `:3:${archive}`]);
      text = pickArchivedText(a2, a3);
    }
    // rename/rename 在部分 git 版本只把 paused 报成冲突，归档文件已落工作区：
    // 只要工作区里的归档 proposal 确实是 R<N>/approved 内容，也允许收掉 paused。
    if (!text && fs.existsSync(archiveAbs)) {
      const localText = fs.readFileSync(archiveAbs, 'utf8');
      if (looksArchived(localText)) text = localText;
    }
    if (!text || !looksArchived(text)) continue;
    fs.writeFileSync(archiveAbs, text, 'utf8');
    await g(['add', '--', archive]);
    for (const p of [paused, source]) {
      const abs = path.join(hd, p);
      const tracked = (await g(['ls-files', '--', p])).stdout.trim();
      if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
      if (tracked) await g(['rm', '-f', '--ignore-unmatch', '--', p]);
    }
    unresolved.delete(archive);
    unresolved.delete(paused);
    unresolved.delete(source);
    merged.push(archive);
  }
}

export async function syncAssets(ws, kit, { allowDeletions = false, paths = null, notes = [], allowWindowsPaths = false, allowBoardLoss = false } = {}) {
  const hd = path.join(ws, '.harness');
  const g = (args) => runGit(args, { cwd: hd, timeoutMs: 300_000 });

  if (!fs.existsSync(path.join(hd, '.git'))) {
    const lay = await assetsLayout(ws);
    if (lay.layout === 'embedded') {
      return fail(
        `资产目录 \`.harness/\` 无独立 git，已随工作区根仓库（\`${lay.repoRoot}\`）管理：资产变更直接在根仓库 commit/push 即共享，\`/hk-sync\` 不适用。` +
          '如需拆分为独立资产仓库：建空远端后 `cd .harness && git init && git remote add origin <url>`，重跑 `/hk-init` 自动接管首推，再把根仓库里的 `.harness/` 移出跟踪（`git rm -r --cached .harness` + .gitignore）。',
      );
    }
    return fail(
      '资产目录 `.harness/` 未绑定 git（当前为本地模式）。绑定方式：新工作区用 `/hk-init --assets <url|init>`；' +
        '既有目录可手工 `cd .harness && git init && git remote add origin <url>` 后重跑 `/hk-init` 自动回填 kit.json，再执行 `/hk-sync`。',
    );
  }
  // 上次同步被关闭/外部工具打断留下的中间状态（rebase 中途、部分检出）会让同步必然失败；
  // 这是显式同步动作，先自愈再继续，并把修复动作写进结果。
  const repaired = await recoverRepoState(hd, { branch: kit?.assets?.branch ?? null });
  if (repaired.failures.length > 0) {
    return fail(`资产仓库处于中间状态，自动修复失败：\n${repaired.failures.map((f) => `- ${f}`).join('\n')}\n修复后重跑 \`/hk-sync\`。`);
  }
  if (!(await g(['branch', '--show-current'])).stdout.trim()) {
    return fail(`资产仓库当前不在任何分支（detached HEAD），已停止同步（避免把分离的提交推到远端）。先执行 \`cd .harness && git switch ${kit?.assets?.branch || '<原分支>'}\` 再重试。`);
  }
  const remotes = (await g(['remote'])).stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (remotes.length === 0) {
    return fail('资产仓库尚无远端：`cd .harness && git remote add origin <团队资产仓库 URL>` 后重试 `/hk-sync`。');
  }
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  const currentBranch = (await g(['branch', '--show-current'])).stdout.trim();
  const branch = kit?.assets?.branch || currentBranch || 'master';
  if (currentBranch && currentBranch !== branch) {
    return fail(
      `资产仓库当前在 \`${currentBranch}\` 分支，但 kit.json 要求同步到 \`${branch}\`；` +
        `为避免把 \`${currentBranch}\` 的提交误推到 \`${branch}\`，已阻止同步。` +
        `请先执行 \`cd .harness && git switch ${branch}\`（或修正 kit.json 的 assets.branch）后重试。`,
    );
  }

  // kit.json 完整性：工作区缺失（或删除已暂存）时绝不提交/推送——提交一次，
  // 所有机器下一次拉取都会变成「未初始化」（2026-12-02 事故）。
  const kitProblem = await kitProtectionProblem(hd);
  if (kitProblem) return fail(kitProblem);

  const safety = await checkSyncSafety(hd, { allowDeletions, paths });
  if (!safety.ok) return fail(safety.text);

  const steps = [...(Array.isArray(notes) ? notes : []), ...repaired.actions];

  // 1. 提交本地变更（显式选择时只提交所选路径；旧调用仍可 commit-all）。
  //    显式传空数组 = 只推送：改动已经在本地提交里，不勾选任何文件时绝不 `add -A`，
  //    否则会把用户没勾的脏文件一并提交（面板「提交并同步」的空勾选场景）。
  let stageArgs;
  if (Array.isArray(paths) && paths.length === 0) {
    const dirty = (await g(['status', '--porcelain'])).stdout.trim();
    if (dirty) {
      return fail(
        `还有未提交的改动，但本次没有勾选任何文件；为避免误提交已停止。\n` +
          dirty.split('\n').slice(0, 8).map((l) => `- \`${l.slice(3)}\``).join('\n') +
          (dirty.split('\n').length > 8 ? '\n- …' : '') +
          '\n请重新预览并勾选要提交的文件，或先手工提交后再同步。',
      );
    }
    stageArgs = null; // 无可提交内容，直接走 pull + push
  } else if (Array.isArray(paths)) {
    const safe = safePaths(hd, paths);
    if (safe.error) return fail(safe.error);
    const scoped = await g(['status', '--porcelain', '--', ...safe.paths]);
    if (!scoped.stdout.trim()) return fail('所选文件已无未提交变更，请重新预览。');
    stageArgs = ['add', '-A', '--', ...safe.paths];
  } else {
    stageArgs = ['add', '-A'];
  }
  if (stageArgs && (await g(['status', '--porcelain'])).stdout.trim()) {
    const scopedPaths = Array.isArray(paths) && paths.length > 0 ? safePaths(hd, paths).paths : null;
    const boardIssues = allowBoardLoss ? [] : await boardIntegrityProblems(g, hd, scopedPaths);
    if (boardIssues.length > 0) {
      return fail(
        '看板完整性预检未通过，已停止同步（避免把被截断/加密的看板推给全队）：\n' +
          boardIssues.map((item) => `- ${item}`).join('\n') +
          '\n\n恢复：`git -C .harness show HEAD:<路径> > <路径>`，或从正常提交取回后再重跑 `/hk-sync`；' +
          '确认要删除历史行时加 `--allow-board-loss`。',
      );
    }
    await g(stageArgs);
    // 冲突标记绝不能进历史：追加日志类文件就地修，其余停止提交并撤销暂存。
    const markerFix = await repairStagedConflictMarkers(g, hd);
    if (markerFix.repaired.length > 0) steps.push(`清理冲突标记并重排：${markerFix.repaired.map((f) => `\`${f}\``).join('、')}`);
    if (markerFix.blocked.length > 0) {
      await g(['reset', '-q', '--', ...markerFix.blocked]);
      return fail(
        `以下文件里还留着冲突标记（\`<<<<<<<\`/\`=======\`/\`>>>>>>>\`），已停止提交，避免把标记写进资产历史：\n` +
          markerFix.blocked.map((f) => `- \`${f}\``).join('\n') +
          '\n\n请在文件里选好保留的内容、删掉三行标记后再重跑 `/hk-sync`（`tasks/claims.json` 这类追加文件可直接重跑，会自动按行并集修）。',
      );
    }
    const msg = `harness: sync ${localStamp()}`;
    const c = await g(['commit', '-m', msg]);
    if (c.code !== 0) return fail(`自动提交失败：\n${c.stderr || c.stdout}`);
    steps.push(`自动提交本地变更（\`${msg}\`）`);
  }

  // 2. pull --rebase（选中路径提交时可能仍有未选中的脏文件；用 autostash 避免拉取被它阻断）
  const pull = await g(['pull', '--rebase', '--autostash', remote, branch]);
  if (pull.code !== 0) {
    const out = pull.stderr || pull.stdout;
    if (/couldn't find remote ref|does not appear to be/i.test(out)) {
      steps.push(`远端暂无 \`${branch}\` 分支（首次同步）`);
    } else {
      const conflicts = (await g(['diff', '--name-only', '--diff-filter=U'])).stdout
        .trim()
        .split('\n')
        .filter(Boolean);
      if (conflicts.length > 0) {
        const unresolved = new Set(conflicts);
        const merged = [];
        await resolveArchivedProposal(g, hd, conflicts, unresolved, merged);
        for (const f of conflicts) {
          if (!unresolved.has(f)) continue;
          // 确定性合并：kit.json 结构合并 / 看板行三路 / 纯追加并集；都不适用就交人工。
          if (await autoMergeConflictedFile(g, hd, f)) {
            unresolved.delete(f);
            merged.push(f);
          }
        }
        if (unresolved.size > 0) {
          await g(['rebase', '--abort']);
          return fail(
            `以下文件冲突，超出可自动合并范围，已中止 rebase 回滚到同步前状态，转人工处理：\n${[...unresolved].map((f) => `- \`${f}\``).join('\n')}\n\n手工步骤：\`cd .harness && git pull --rebase ${remote} ${branch}\`，解冲突后 \`git rebase --continue && git push ${remote} ${branch}\`，或修复后重跑 \`/hk-sync\`。`,
          );
        }
        const cont = await g(['-c', 'core.editor=true', 'rebase', '--continue']);
        if (cont.code !== 0) {
          await g(['rebase', '--abort']);
          return fail(`自动合并后 \`rebase --continue\` 失败，已回滚到同步前状态：\n${cont.stderr || cont.stdout}`);
        }
        steps.push(`资产冲突自动合并：${merged.map((f) => `\`${f}\``).join('、')}`);
      } else if (/untracked working tree files would be overwritten/i.test(out)) {
        return fail(`远端新增文件与本地未跟踪文件同名，已停止同步（未覆盖本地文件）：\n${out}\n请先移动/改名或提交这些文件后重试。`);
      } else {
        return fail(`git pull --rebase 失败（无冲突标记，疑似网络/认证问题）：\n${out}`);
      }
    }
  } else {
    const leftovers = (await g(['diff', '--name-only', '--diff-filter=U'])).stdout
      .trim()
      .split('\n')
      .filter(Boolean);
    if (leftovers.length > 0) {
      // 只勾选部分文件时仍可能有脏文件：autostash 回了盘但 pop 冲突。
      // 能确定性合并的逐文件合并（claims.json 这类追加文件不再连累整次同步），剩下的交人工。
      const resolved = [];
      const stuck = [];
      for (const f of leftovers) {
        if (await autoMergeConflictedFile(g, hd, f)) resolved.push(f);
        else stuck.push(f);
      }
      if (stuck.length === 0) {
        const stashList = (await g(['stash', 'list'])).stdout.trim().split('\n').filter(Boolean);
        const auto = stashList.findIndex((l) => /autostash$/.test(l));
        if (auto >= 0) await g(['stash', 'drop', `stash@{${auto}}`]);
        steps.push(`冲突自动合并：${resolved.map((f) => `\`${f}\``).join('、')}`);
      } else if (resolved.length > 0) {
        return fail(
          `已拉取远端并 rebase；以下冲突已自动合并并暂存：${resolved.map((f) => `\`${f}\``).join('、')}\n` +
            `仍需人工处理：${stuck.map((f) => `- \`${f}\``).join('\n')}\n\n` +
            '原改动已保存在 autostash 中，不会丢失。解决剩余文件并 `git add` 后，执行 `git stash drop` 丢弃 autostash 副本，再重跑 `/hk-sync`。',
        );
      } else {
        return fail(
          `已拉取远端并 rebase 本地提交，但未选中的本地改动与远端冲突：\n${leftovers.map((f) => `- \`${f}\``).join('\n')}\n\n` +
            '原改动已保存在 autostash 中，不会丢失。解决上述文件的冲突并 `git add` 后，执行 `git stash drop` 丢弃 autostash 副本，再重跑 `/hk-sync`。',
        );
      }
    }
    steps.push(/already up[ -]to[ -]date/i.test(pull.stdout + pull.stderr) ? '远端无新提交' : '已 rebase 远端新提交');
  }

  // 3. 推送前预检：最终目录树里不能出现远端还没有的 Windows 非法路径
  // （Mac/Linux 能提交，但 Windows 队友一拉就索引中断；已共享出去的不归本次推送负责）。
  if (!allowWindowsPaths) {
    const bad = await introducedWindowsPaths(g, remote, branch);
    if (bad.length > 0) {
      return fail(
        `推送已中止：本次要同步的目录树里有 ${bad.length} 个 Windows 上无法检出的路径。\n` +
          'Windows 队友拉取时 git 索引重建会中断，kit.json 等文件会显示成「已删除」，随后任何 `add -A` 都会误删它。\n' +
          bad.map((b) => `- \`${b.path}\`（${b.reason}）`).join('\n') +
          '\n\n改名后再同步（保留历史）：`git -C .harness mv \'<旧路径>\' \'<新路径>\'`，提交后重跑 `/hk-sync`。\n' +
          '确认团队不需要 Windows 兼容时，可加 `--allow-windows-paths` 跳过本检查。',
      );
    }
  }

  // 4. push
  const push = await g(['push', remote, `HEAD:${branch}`]);
  if (push.code !== 0) {
    return fail(
      `push 失败（本地 rebase 结果已保留，未丢失；请检查权限/远端后重试 \`/hk-sync\`）：\n${push.stderr || push.stdout}`,
    );
  }
  steps.push('已 push 到远端');

  return ok(`资产同步完成（\`${remote}/${branch}\`）：\n${steps.map((s) => `- ${s}`).join('\n')}`);
}
