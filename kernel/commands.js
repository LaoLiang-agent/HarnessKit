// /hk-* command registrations. Commands follow the plan-mode precedent:
// handlers do deterministic file/git work themselves, then steer the
// receiving agent with a compiled orchestration prompt for the LLM part.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wsRoot, readKit, writeKit, defaultKit, harnessDir, packDir, protectedSourcePaths } from './paths.js';
import { runGit, run } from './exec.js';
import { runPython } from './python.js';
import { steer } from './steer.js';
import { resolveRole, listRoles, readCoreRules, readToolDiscipline } from './roles.js';
import { loadFlow, compileFlowPrompt } from './flows.js';
import { activeTasks, taskIsPlanning, planningTasks } from './state.js';
import { assetsLayout, syncAssets, kitProtectionProblem, recoverRepoState, windowsPathProblems } from './sync.js';
import { claimTask } from './panel.js';
import { clearAdvanceMarks } from './advance.js';
import { ensureTaskWorkspaces, releaseTaskWorkspaces, clearTaskWorkspaces, renderWorkspaceNotice, ensureBaselineMirrors, renderAnalysisNotice, ensureTaskAnalysisWorktrees, removeTaskAnalysisWorktrees, parseBaseSpec, describeMainWorktree, recordDecision, readDecisions, clearDecision, readWorkspaces, mergeTaskBranches, pushTaskBranches, resolveIntegration, reconcileArchivedWorktrees } from './worktree.js';
import { readTaskArchiveConflict, setTaskArchiveConflict, clearTaskArchiveConflict, abortArchiveConflict, applyConflictChoice, commitArchiveConflict, buildConflictDecision, buildManualDecision, conflictSummaryLines } from './archive-conflict.js';
import { readArchiveFinalizes, readTaskArchiveFinalize, setTaskArchiveFinalize, updateTaskArchiveFinalize, clearTaskArchiveFinalize } from './archive-finalize.js';
import { acquireTestEnv, releaseTestEnv, describeTestEnv } from './te.js';
import { discoverAll, discoverSource, readLocalFiles, writeLocalFiles, provisionAllSlots } from './local-files.js';
import { recordTaskSession, recordTaskSessionIfUnbound, readTaskSessions } from './bindings.js';
import { ensurePackFiles, packScriptDrift, materializedTemplates, templateOverrides, templateRootsOk, templateDirReady, addSource, runInit, formatInitReport, guessRole, boardTemplate } from './setup.js';
import { dispatchSection, describeWorkerModel } from './models.js';
import { readLocalModels } from './local-models.js';
import { collectTaskMetrics, writeTaskMetrics } from './metrics.js';
import { copyMaterials, cleanupStages } from './materials.js';
import { writeBoardTarget, requireMember, readMember, readBoardSources } from './members.js';
import { latestCompactionAttempt, readCompactionTick, readContextSettings, readContextBudget, autoCompactEnabled } from './compact.js';
import { readDupStats, mergeReadDup, formatReadDup } from './readwatch.js';
import { readMemoryStats } from './memory-stats.js';
import { GATE_VALUES, VERDICT_GATES, verdictFile, writeVerdict, writeLocalAudit, resolveVerdict, lastVerdict, gateValue } from './verdicts.js';
import { splitBoardRow } from './board.js';
import { isEncryptedText, hasNulBytes, hasAnyHeaderLine, ensureBoardHeader, boardProblems, scanEncryptedAssets } from './board-guard.js';
import { legacyApproval1, legacyProposalApproved, qualityGateState } from './gates.js';

const ok = (text) => ({ kind: 'success', text });
const err = (text) => ({ kind: 'error', text });

/** 立项前「升级自愈」的结果行：补齐缺件 / 刷新旧脚本 / 保留本地改动。 */
function packFilesNote(pack) {
  const bits = [];
  if (pack.added.length > 0) {
    bits.push(`补齐 ${pack.added.length} 个缺件`);
  }
  if (pack.updated.length > 0) {
    bits.push(`按插件版本刷新 ${pack.updated.length} 个运行时脚本（旧文件备份在 \`${pack.backupDir}\`）`);
  }
  if (pack.kept.length > 0) {
    bits.push(`${pack.kept.length} 个脚本有本地改动，保留未覆盖（\`/hk-doctor\` 可查看）`);
  }
  return bits.length > 0 ? `运行时文件：${bits.join('；')}` : '';
}
// 结构化决策点（B 方案）：需要人裁决但选项明确的场景（如工作区外来占用）。
//
// 注意：DSH 命令注册表只接受 success / error 两种 CommandResult；返回自定义 kind
// 会在 normalizeResult 里抛 "unknown result kind"，会话里只看到这条 TypeError。
// 因此对外仍是 error（附可执行选项），结构化 options 由 recordDecision 落盘，
// 面板路由读 decisions.json 还原可点按钮。
const decision = (text, code, options) => {
  const choices = (options ?? []).map((o) => `- ${o.label}：\`${o.line}\``).join('\n');
  return {
    kind: 'error',
    text: choices ? `${text}\n\n可选操作：\n${choices}` : text,
    code,
    options,
  };
};

/** 把任务绑定到执行命令的当前会话（覆盖手敲命令等面板路由不在场的入口；取不到 id 则跳过）。 */
function bindCurrentSession(ws, task, agent) {
  const sid = agent?.session?.id ?? agent?.id;
  if (typeof sid !== 'string' || sid.length === 0) return;
  try { recordTaskSession(ws, task, sid); } catch { /* 绑定失败不阻断命令 */ }
}

/** 终端命令（归档）专用：已有主会话不覆盖，只在任务从未绑定时补一条。 */
function bindCurrentSessionIfUnbound(ws, task, agent) {
  const sid = agent?.session?.id ?? agent?.id;
  if (typeof sid !== 'string' || sid.length === 0) return;
  try { recordTaskSessionIfUnbound(ws, task, sid); } catch { /* 绑定失败不阻断命令 */ }
}

/** 会话 id 的短形式（命令结果文案用，避免整段 uuid 刷屏）。 */
function shortSessionId(id) {
  const text = String(id ?? '');
  return text.length > 20 ? `${text.slice(0, 19)}…` : text;
}

/** Record the local operator as task owner. Called at creation, not only at
 *  propose, so fix-only tasks and cards awaiting propose still show an owner. */
async function claimCurrentUser(ws, task) {
  try {
    const who = (await runGit(['config', 'user.name'], { cwd: harnessDir(ws) })).stdout.trim()
      || os.userInfo()?.username || 'unknown';
    claimTask(ws, task, who);
    return who;
  } catch { return null; }
}

/** 归档台账对账失败不阻断命令；下一次命令/doctor 会再试。 */
async function reconcileArchivedQuiet(ws, kit) {
  try {
    // 待 finish 的任务跳过：解绑只由 finish 做，避免收尾记录还挂着时工作树已被切走。
    const pending = new Set(Object.keys(readArchiveFinalizes(ws).tasks));
    return await reconcileArchivedWorktrees(ws, kit, { skipTasks: pending });
  } catch { return null; }
}

/** Only treat a quote as a delimiter at token start and when it is paired. */
function hasClosingQuote(raw, start, quote) {
  for (let i = start + 1; i < raw.length; i += 1) {
    if (quote === '"' && raw[i] === '\\') { i += 1; continue; }
    if (raw[i] === quote) return true;
  }
  return false;
}

/** Quote-aware tokenizer: paths may contain spaces (`--file "docs/my page.png"`).
 *  Quotes inside natural-language words (e.g. `John's`) stay literal. */
function tokenize(raw) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === '\\' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        cur += raw[i + 1];
        i += 1;
      } else cur += ch;
      started = true;
      continue;
    }
    if (!started && (ch === '"' || ch === "'") && hasClosingQuote(raw, i, ch)) {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

function parseArgs(raw) {
  const tokens = tokenize(String(raw ?? ''));
  const flags = {};
  const positional = [];
  const assign = (key, value) => {
    if (flags[key] === undefined) flags[key] = value;
    else if (Array.isArray(flags[key])) flags[key].push(value);
    else flags[key] = [flags[key], value];
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const key = t.slice(2);
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        assign(key, tokens[i + 1]);
        i += 1;
      } else {
        assign(key, true);
      }
    } else {
      positional.push(t);
    }
  }
  return { flags, positional };
}

// ----------------------------------------------------------- M2 shared helpers
const PROFILES = ['standard', 'quick', 'bugfix', 'refactor'];
/** 任务名即活目录名：中英文/数字开头，可含 - 与 _。 */
const TASK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/; // 英文/数字开头，可含 -_（中文名走 --auto 派生 slug）

/** --auto：从描述派生任务名（英文词 kebab；纯中文回退时间戳；撞名自动加序号）。 */
function autoTaskName(ws, desc) {
  const words = (String(desc).match(/[A-Za-z][A-Za-z0-9]*/g) || []).slice(0, 4);
  let base = words.join('-').toLowerCase().replace(/^-+|-+$/g, '');
  if (!base) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    base = `auto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }
  base = base.slice(0, 40);
  let name = base;
  for (let i = 2; fs.existsSync(path.join(harnessDir(ws), 'deliverables', name)); i++) name = `${base}-${i}`;
  return name;
}

/** Extract the declared profile from proposal.md; template option lines ("A | B") are ignored. */
function readProfile(proposal) {
  for (const line of proposal.split('\n')) {
    const m = line.match(/profile[*＊]*[:：][ \t]*`?\**\s*(standard|quick|bugfix|refactor)(?![\w-])/i);
    if (m && !line.slice(line.indexOf(m[1]) + m[1].length).includes('|')) return m[1].toLowerCase();
  }
  return 'standard';
}

/**
 * Verdict of the LAST conclusion section (`## 结论` / `### 结论` / `## 就绪自评`).
 *
 * 解析优先级（2026-12-01 修：RR 结论段首行写「**PASS（R2，0 项）**」、正文又提
 * 「R1 的 BLOCK 项已闭环」，旧实现取段内最后一个 PASS/BLOCK → 误判 BLOCK）：
 *   ① 结论段内的「结论：PASS/BLOCK」显式行；
 *   ② 结论段的**第一行**行首 PASS/BLOCK（允许列表符与加粗，覆盖「PASS（R2，0 项）」写法）；
 *   ②' 结论段第一行只有一种 PASS/BLOCK 标记时取它（覆盖「**人工验收 PASS（2026-12-09）**。」这种
 *      前置说明词、判定不在行首的人工补充段；同行同时出现两种标记则视为歧义，交给④）；
 *   ③ 全文显式「结论：PASS/BLOCK」（兼容没有 `## 结论` 标题、只在开头写一行的报告）；
 *   ④ 结论段内最后一个 PASS/BLOCK 标记（自由行文兜底）。
 * `<details>` 折叠的旧轮次存档先剔除，避免历史 BLOCK 干扰。返回 'PASS' | 'BLOCK' | null。
 *
 * 2026-12-08 修：人工特批常把日期/缘由写进标题（`## 结论（人工特批，2026-12-08）`），
 * 旧版标题正则要求标题行只有「结论」，判定回落到上一条 BLOCK → 人已审批仍无法归档。
 * 现允许标题尾部带一对全/半角括号注解；`## 结论与建议` 这类非注解标题仍不算结论段。
 *
 * 2026-12-09 修：人工验收补充段首行写成「**人工验收 PASS（2026-12-09）**。」（判定前有说明词），
 * 行首规则不命中，落到④「段内最后一个标记」，被下文「原 BLOCK 判定保留为历史」的引用带偏 → 误判
 * BLOCK。现新增②'：首行只出现一种判定标记时直接取它。
 */
export function lastConclusion(text) {
  const cleaned = String(text ?? '').replace(/<details>[\s\S]*?<\/details>/gi, '');
  const explicitIn = (chunk) => {
    const m = [...chunk.matchAll(/结论[*＊]*[:：][ \t]*`?\**\s*(PASS|BLOCK)(?![\w-])/gi)];
    return m.length > 0 ? m[m.length - 1][1].toUpperCase() : null;
  };
  const headings = [...cleaned.matchAll(/^#{2,3}\s*\**\s*(结论|就绪自评)\s*(?:[（(][^）)\n]*[）)])?\s*\**\s*$/gm)];
  if (headings.length === 0) return explicitIn(cleaned);
  const last = headings[headings.length - 1];
  const rest = cleaned.slice(last.index + last[0].length);
  const next = rest.search(/^#{1,4}\s/m);
  const section = next === -1 ? rest : rest.slice(0, next);
  const explicit = explicitIn(section);
  if (explicit) return explicit;
  const firstLine = section.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const head = firstLine.match(/^(?:[-*+]\s+)?(?:\*\*|__)?\s*(PASS|BLOCK)(?![\w-])/);
  if (head) return head[1].toUpperCase();
  // ②'：判定不在行首（如「**人工验收 PASS（2026-12-09）**。」）——首行只有一种标记时以它为准；
  // 首行同时提到 PASS 和 BLOCK（如「上一轮 BLOCK，本轮 PASS」）视为歧义，继续走④。
  const firstTokens = [...new Set([...firstLine.matchAll(/(PASS|BLOCK)(?![\w-])/g)].map((m) => m[1].toUpperCase()))];
  if (firstTokens.length === 1) return firstTokens[0];
  const explicitDoc = explicitIn(cleaned);
  if (explicitDoc) return explicitDoc;
  const tokens = [...section.matchAll(/(PASS|BLOCK)(?![\w-])/g)];
  return tokens.length > 0 ? tokens[tokens.length - 1][1].toUpperCase() : null;
}

/** Unique workers of a flow phase, in stage order: [{ role, stageModel }]. */
function flowWorkers(flow, phase) {
  const seen = new Map();
  for (const s of flow.stages ?? []) {
    if (!s.worker) continue;
    if (phase && s.phase && s.phase !== phase) continue;
    if (!seen.has(s.worker)) seen.set(s.worker, { role: s.worker, stageModel: s.model ?? null });
  }
  return [...seen.values()];
}

/** Build worker file refs + model-routing rows for a flow phase. */
function buildWorkerContext(ws, kit, flow, phase) {
  const refs = [];
  const modelRows = [];
  const localModels = readLocalModels(ws);
  for (const w of flowWorkers(flow, phase)) {
    const r = resolveRole(ws, kit, w.role);
    const logical = w.stageModel ?? r?.meta?.model ?? null;
    refs.push(
      r
        ? `- ${w.role}：派发前用 read 工具读 \`${r.file}\`（${r.origin === 'workspace' ? '工作区覆写' : '内容包默认'}）全文，内嵌进 Worker prompt；模型：${describeWorkerModel(kit, w.role, logical, localModels)}`
        : `- ⚠️ ${w.role}：角色定义缺失，按通用职责派发；模型：${describeWorkerModel(kit, w.role, logical, localModels)}`,
    );
    modelRows.push({ role: w.role, logical });
  }
  return { refs: refs.join('\n'), modelRows, localModels };
}

/**
 * Append/update one board row for the task（7 列契约）。
 * 内核只机械更新 [1]状态 与 [5]上次活动；Profile/Apply进度/分支/续接提示由 PM/Worker 按剧本维护，
 * 更新既有行时保留其余列。
 */
export function updateBoard(ws, task, status, opts = {}) {
  const board = writeBoardTarget(ws);
  fs.mkdirSync(path.dirname(board), { recursive: true });
  let text = '';
  if (fs.existsSync(board)) {
    try {
      text = fs.readFileSync(board, 'utf8');
    } catch (cause) {
      return { ok: false, error: `读不出来（${String(cause?.message ?? cause).split('\n')[0]}）` };
    }
  }
  // 写坏的看板不能再当「新看板」追加：加密密文/二进制说明读到的是坏内容，
  // 追加会覆盖历史（2026-12-11 事故：8 行被写成 1 行）。
  if (isEncryptedText(text) || hasNulBytes(text)) {
    return {
      ok: false,
      error: `看板内容疑似被透明加密或二进制污染（%TSD-Header / NUL 字节），已拒绝写入以免覆盖历史；`
        + `先按 /hk-doctor 提示恢复：\`git -C .harness show HEAD:${path.relative(harnessDir(ws), board).split(path.sep).join('/')} > ${path.relative(harnessDir(ws), board).split(path.sep).join('/')}\``,
    };
  }
  const repairedHeader = text.trim() !== '' && !hasAnyHeaderLine(text);
  if (text.trim() === '') text = boardTemplate();
  else if (repairedHeader) text = ensureBoardHeader(text); // 半截分片：先补 7 列表头，不让它继续裸奔
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const rowRe = new RegExp(`^\\| ${task} \\|.*$`, 'm');
  if (rowRe.test(text)) {
    const updated = text.replace(rowRe, (line) => {
      const cells = splitBoardRow(line);
      cells[1] = status;
      cells[5] = date;
      if (opts.hint !== undefined) cells[6] = opts.hint;
      return `| ${cells.join(' | ')} |`;
    });
    fs.writeFileSync(board, updated, 'utf8');
  } else {
    // 新行：fix 直通三态可直接定档并写初始链（全 … 待做），其余 profile — 待 propose 定档。
    // 必须插到表格末尾（最后一个表格行之后）而非盲 appendFileSync——文件尾部有
    // 「续接提示编写规范」引用块，盲追加会把行落到表格外（2026-11-13 cluster-monitor 踩中）。
    const newRow = `| ${task} | ${status} | ${opts.profile ?? '—'} | ${opts.apply ?? '—'} | — | ${date} | ${opts.hint !== undefined ? opts.hint : '—'} |`;
    const lines = text.split('\n');
    let lastRow = -1;
    for (let i = 0; i < lines.length; i++) if (/^\s*\|/.test(lines[i])) lastRow = i;
    if (lastRow >= 0) {
      lines.splice(lastRow + 1, 0, newRow);
      fs.writeFileSync(board, lines.join('\n'), 'utf8');
    } else {
      fs.appendFileSync(board, `${newRow}\n`, 'utf8');
    }
  }
  return { ok: true, repairedHeader };
}

/** updateBoard 被守卫拒绝时，把原因贴到命令结果里（不能静默丢行）。 */
function boardWriteNote(result) {
  return result && result.ok === false ? `\n- ⚠️ 看板未写入：${result.error}` : '';
}

/** Infer the task name when omitted: exactly one active task wins. */
function inferTask(ws, positional, usage) {
  if (positional[0]) return { task: positional[0] };
  const act = activeTasks(ws);
  if (act.length === 1) return { task: act[0] };
  return { error: `${usage}${act.length ? `（当前活跃任务：${act.join('、')}）` : ''}` };
}

// ---------------------------------------------------------------- /hk-setup
async function hkSetup({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const { flags, positional } = parseArgs(rawInput);
  let kit = readKit(ws) ?? defaultKit();

  if (!flags.add) {
    const lines = ['## Harness Kit 工作区仓库清单', ''];
    if (kit.sources.length === 0) lines.push('（空）使用 `/hk-setup --add <git-url> [--name n] [--path p] [--branch b]` 登记或克隆代码仓库。');
    for (const s of kit.sources) {
      const exists = fs.existsSync(path.join(ws, s.path));
      lines.push(`- **${s.name}** (${s.role ?? 'backend'}) → \`${s.path}\` ${exists ? '✅ 已存在' : '❌ 缺失'}${s.url ? ` — ${s.url}` : ''}${s.branch ? ` [${s.branch}]` : ''}`);
    }
    lines.push('', '路径已存在的仓库直接登记；不存在时会先 `git clone`（普通 clone）。之后运行 `/hk-init`。');
    return ok(lines.join('\n'));
  }

  const r = await addSource(ws, { url: flags.add, name: flags.name, path: flags.path, role: flags.role, branch: flags.branch });
  if (!r.ok) return err(r.error);
  return ok(r.lines.join('\n'));
}

// ----------------------------------------------------------------- /hk-init
async function hkInit({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const { flags } = parseArgs(rawInput);
  const r = await runInit(ws, { assets: flags.assets, branch: flags.branch });
  if (!r.ok) return err(r.error);
  const { kit } = r;

  // 5. steer the init orchestration prompt (original /harness-init Steps 1-7b)
  let steered = false;
  if (kit.sources.length > 0) {
    const loaded = loadFlow(ws, kit, 'init');
    if (loaded) {
      const pm = resolveRole(ws, kit, 'project-manager');
      const prompt = compileFlowPrompt(loaded.flow, {
        task: '工程初始化',
        desc: '探测子工程技术栈与结构，按三档生成文档（minimal: AGENTS+build；standard: +CODE_STANDARDS；full: +模块文档）；未知技术栈走 generic 模板并标注；再与人协作补齐 build.json 命令并实跑编译+启动验证；CodeGraph 可选（默认不自动全局安装）—— 原 /harness-init 流程',
        flowFile: loaded.file,
        artifacts: '各子工程（生成清单见 .harness/.logs/workflow/harness-init-plan.json）',
        roleSections: pm ? `### PM 角色（你立即切换到此身份）\n\n${pm.body}` : undefined,
        workerDiscipline: readToolDiscipline(kit),
        rules: readCoreRules(kit),
      });
      steer(agent, prompt);
      steered = true;
    }
  }

  return ok(formatInitReport(r, { steered }));
}

// ------------------------------------------------------------------ /hk-fix
async function hkFix({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  let packNote = '';
  try { packNote = packFilesNote(ensurePackFiles(ws)); } catch { /* 补齐/刷新失败不阻断立项，doctor --fix 仍可补 */ }
  await reconcileArchivedQuiet(ws, kit);
  const { flags, positional } = parseArgs(rawInput);
  // parseArgs 会把 --auto 后首个词吞为旗标值；先还原完整词序再解构
  const words = typeof flags.auto === 'string' ? [flags.auto, ...positional] : positional;
  let [task, ...descParts] = words;
  if (flags.auto) task = null;
  const desc = (flags.auto ? words : descParts).join(' ') || '（未提供描述，PM 须先向人反问澄清）';
  const autoNamed = !!flags.auto;
  if (autoNamed) task = autoTaskName(ws, desc);
  if (!task || !TASK_NAME_RE.test(task)) return err('用法：/hk-fix [任务名] <一句话描述> [--file <文件或目录>]... [--base <仓:分支,…>] [--full|--light] [--auto]（任务名限英文/数字/-_；留空或 --auto 按描述自动生成；可重复 --file 引用多个文件/原型目录；--base 指定本次开发/分析基线，如 backend:release/1.2）');
  const fileFlags = flags.file === undefined
    ? []
    : (Array.isArray(flags.file) ? flags.file : [flags.file]);
  const materialRefs = fileFlags.filter((v) => typeof v === 'string' && v.trim());
  if (materialRefs.length !== fileFlags.length) {
    return err('--file 需要一个文件或目录路径；引用多个材料时重复写 --file（目录会递归拷入任务 inputs/）。');
  }
  // 先清旧决策，避免本次命令在更早的校验处失败时，面板误用上次的决策点。
  const prevDecision = readDecisions(ws)[task];
  clearDecision(ws, task);

  const membership = requireMember(ws);
  if (membership.error) return err(membership.error);

  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  if (fs.existsSync(taskDir) && fs.readdirSync(taskDir).length > 0) {
    // 上次卡在工作区裁决（没有开工、看板也没登记）：清掉旧脚手架重来，
    // 否则两个选项重跑都会撞「活目录已存在」，变成死胡同（2026-12-07 实测）。
    const retryRefusal = prevDecision?.code === 'workspace-foreign'
      && !readBoardSources(ws).some((src) => {
        try {
          return fs.readFileSync(src.file, 'utf8').split('\n')
            .some((line) => line.startsWith('|') && splitBoardRow(line)[0] === task);
        } catch { return false; }
      });
    if (!retryRefusal) return err(`任务 ${task} 的活目录已存在：换任务名，或先归档/清理。`);
    fs.rmSync(taskDir, { recursive: true, force: true });
  }
  fs.mkdirSync(taskDir, { recursive: true });

  // Reference materials: fix 与需求共用同一套 inputs/ 拷贝与索引逻辑。
  cleanupStages(ws);
  let materials = { files: [], totalBytes: 0, indexRel: null, imageCount: 0 };
  try {
    materials = copyMaterials({ cwd: ws, taskDir, task, refs: materialRefs });
  } catch (cause) {
    fs.rmSync(taskDir, { recursive: true, force: true });
    return err(cause.message);
  }
  const materialSummary = materials.indexRel
    ? `[inputs/INDEX.md](.harness/deliverables/${task}/${materials.indexRel})（${materials.files.length} 个文件${materials.imageCount ? `，图片 ${materials.imageCount} 张` : ''}）`
    : '（无）';

  // scaffold bugfix.md from the pack template
  const tplPath = path.join(packDir(kit), 'templates', 'bugfix.md');
  const tpl = fs.existsSync(tplPath) ? fs.readFileSync(tplPath, 'utf8') : '# Bugfix：{{task}}\n\n## 问题描述\n{{desc}}\n\n## 质量门\n\n## R0\n- 质量门裁决：\n';
  const date = new Date().toISOString().slice(0, 10);
  let doc = tpl.replaceAll('{{task}}', task).replaceAll('{{desc}}', desc).replaceAll('{{date}}', date)
    .replaceAll('{{file}}', materialSummary)
    .replaceAll('{{files}}', materialSummary);
  if (materials.indexRel && !doc.includes(materialSummary)) {
    doc += `\n\n## 参考材料\n\n${materialSummary}\n`;
  }
  const preVerdict = flags.full ? '--full' : flags.light ? '轻量' : null;
  if (preVerdict) doc = doc.replace(/质量门裁决：[^\n]*/, `质量门裁决：${preVerdict}（调用时预声明）`);
  fs.writeFileSync(path.join(taskDir, 'bugfix.md'), doc, 'utf8');
  // 立项预声明的裁决也是人的明确选择：直接落门禁记录（记录优先；正文仅给人看）。
  // 记录写入失败不阻断立项——PM 仍可用 `/hk approve quality-gate` 补。
  if (preVerdict) {
    try {
      const member = (() => { try { return readMember(ws)?.slug ?? null; } catch { return null; } })();
      writeVerdict(ws, task, {
        gate: 'quality-gate',
        verdict: preVerdict === '--full' ? 'FULL' : 'LIGHT',
        by: member ? `human:${member}` : 'human',
        source: 'human',
        note: '立项时预声明（/hk-fix --full|--light）',
      });
    } catch { /* 记录失败不阻断立项 */ }
  }

  // resolve roles: PM embedded; workers referenced by file for just-in-time read
  const pm = resolveRole(ws, kit, 'project-manager');
  const loaded = loadFlow(ws, kit, 'fix');
  if (!loaded) return err('找不到 fix 流程定义（packs/ai-coding/flows/fix.yml 或 .harness/flows/fix.yml）。');
  const wctx = buildWorkerContext(ws, kit, loaded.flow, null);
  const workerRefs = wctx.refs || '- （Worker 角色定义缺失）';

  // 并行开发：fix 也会改源码——清同名残留 + 分配工作区（fix/harness-<task>）
  await clearTaskWorkspaces(ws, kit, task);
  await removeTaskAnalysisWorktrees(ws, kit, task);
  // --base 先落盘任务基线（并建专属分析区），再分配工作区：分配要读 analysis-base.json
  // 决定开发基点，顺序反了本次会按 kit 基线判定主树占用，--base 要到下次重跑才生效（与 /hk-new 对齐）。
  const taskAnalysis = await ensureTaskAnalysisWorktrees(ws, kit, task, parseBaseSpec(flags.base));
  const wt = await ensureTaskWorkspaces(ws, kit, task, { branchPrefix: 'fix', forceSlot: flags.slot === true });
  if (wt.refused.length > 0) {
    const details = [];
    for (const f of wt.refused) {
      const source = (kit.sources ?? []).find((s) => s.name === f.source);
      if (source) details.push(await describeMainWorktree(ws, source, { base: f.base }));
    }
    // 这次没开工：把本命令刚物化的任务目录回滚，否则重跑会撞「活目录已存在」，
    // 两个选项都变成死胡同（2026-12-07 实测）。
    fs.rmSync(taskDir, { recursive: true, force: true });
    const keep = [
      ...materialRefs.map((f) => `--file ${f}`),
      flags.full ? '--full' : '',
      flags.light ? '--light' : '',
      typeof flags.base === 'string' ? `--base ${flags.base}` : '',
    ].filter(Boolean).join(' ');
    const rerun = keep ? ` ${keep}` : '';
    const text = `工作区分配需要人工裁决（不自动开工）：\n${wt.refused.map((f) => `- ${f.source}：${f.reason}`).join('\n')}` +
      (details.length > 0 ? `\n\n主工作树现场：\n${details.join('\n\n')}` : '');
    const options = [
      { label: '在隔离 slot 开发', line: `/hk-fix ${task} --slot${rerun}`, primary: true },
      { label: '已处理主树，按原样重跑', line: `/hk-fix ${task}${rerun}` },
    ];
    recordDecision(ws, task, { code: 'workspace-foreign', text, options });
    return decision(text, 'workspace-foreign', options);
  }
  const wtNotice = renderWorkspaceNotice(wt, task);
  // 质量门评估可能读源码：同样给只读基线镜像（--base 专属分析区已在分配前建好）
  const mirrors = await ensureBaselineMirrors(ws, kit);
  const mirrorNotice = renderAnalysisNotice(mirrors, taskAnalysis);

  const prompt = compileFlowPrompt(loaded.flow, {
    task,
    desc,
    flowFile: loaded.file,
    artifacts: `.harness/deliverables/${task}/`,
    materials: materialSummary,
    roleSections: [
      pm ? `### PM 角色（你立即切换到此身份）\n\n${pm.body}` : '（缺 project-manager 角色定义，按通用 PM 职责执行）',
      '',
      '### Worker 角色（派发时逐个读取并内嵌）',
      workerRefs,
    ].join('\n'),
    rules: [
      readCoreRules(kit),
      materials.indexRel
        ? '参考材料纪律：先读 `inputs/INDEX.md`；文本/代码/原型入口页读全文，图片必须用 `read_image` 逐张查看；把页面结构、交互、字段、状态和验收点写进 bugfix.md，禁止只写“见附件”。'
        : '',
      wtNotice,
      mirrorNotice,
      TE_NOTICE,
    ].filter(Boolean).join('\n\n'),
    workerDiscipline: readToolDiscipline(kit),
    dispatchSection: dispatchSection(kit, wctx.modelRows, wctx.localModels),
  });

  steer(agent, prompt);
  // fix 直通三态定档：--full → fix-full；--light → fix-light（CR/TE 直接标 —）；未声明 → fix（直通·裁决未定，质量门裁决后 PM 改写）
  const fixProfile = flags.full ? 'fix-full' : flags.light ? 'fix-light' : 'fix';
  const initChain = flags.light ? 'R1：质量门▶ Dev… CR— TE— 验证…' : 'R1：质量门▶ Dev… CR… TE… 验证…';
  const boardNote = boardWriteNote(updateBoard(ws, task, 'PENDING', { profile: fixProfile, apply: initChain }));
  clearAdvanceMarks(ws, task);
  bindCurrentSession(ws, task, agent);
  await claimCurrentUser(ws, task);
  const wtSummary = wt.assigned.length > 0 ? `\n- 工作区分配：${wt.assigned.map((w) => `${w.source} → ${w.placement === 'main' ? '主工作树' : w.placement}${w.branch ? `（\`${w.branch}\` ← \`${w.base}\`）` : ''}`).join('；')}` : '';
  const materialNote = materials.indexRel
    ? `\n- 参考材料已拷入：\`inputs/\`（${materials.files.length} 个文件${materials.imageCount ? `，其中图片 ${materials.imageCount} 张` : ''}），索引见 \`inputs/INDEX.md\``
    : '';
  return ok(`fix 任务 **${task}** 已启动：\n- 活目录 \`.harness/deliverables/${task}/bugfix.md\` 已生成${autoNamed ? '\n- 任务名由描述自动生成；如需更名请现在告诉我' : ''}${materialNote}\n- 看板已登记（PENDING，profile=${fixProfile}）\n- 执行剧本已提交给 PM（本会话），从「分支准备」阶段开始${wtSummary}${preVerdict ? `\n- 质量门已预声明：${preVerdict}（已写门禁记录；要改裁用 \`/hk approve quality-gate --task ${task} --light|--full\`）` : '\n- 质量门将由 PM 评估后交你裁决（裁决后运行 `/hk approve quality-gate --task <任务> --light|--full`，并把看板 profile 改写为 fix-full / fix-light）'}${packNote ? `\n- ${packNote}` : ''}${boardNote}`);
}

// ------------------------------------------------------------------ /hk-new
// Bootstrap: scaffold proposal.md + register board + steer clarification flow.
async function hkNew({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  let packNote = '';
  try { packNote = packFilesNote(ensurePackFiles(ws)); } catch { /* 补齐/刷新失败不阻断立项，doctor --fix 仍可补 */ }
  await reconcileArchivedQuiet(ws, kit);
  const membership = requireMember(ws);
  if (membership.error) return err(membership.error);
  const { flags, positional } = parseArgs(rawInput);
  // parseArgs 会把 --auto 后首个词吞为旗标值；先还原完整词序再解构
  const words = typeof flags.auto === 'string' ? [flags.auto, ...positional] : positional;
  let [task, ...descParts] = words;
  if (flags.auto) task = null;
  const desc = (flags.auto ? words : descParts).join(' ') || '（未提供描述，PM 须先向人反问澄清）';
  const autoNamed = !!flags.auto;
  if (autoNamed) task = autoTaskName(ws, desc);
  if (!task || !TASK_NAME_RE.test(task)) {
    return err('用法：/hk-new [任务名] <需求描述> [--file <文件或目录>]... [--auto]（任务名限英文/数字/-_；留空或 --auto 按描述自动生成；可重复 --file 引用多个文件/原型目录）');
  }
  const fileFlags = flags.file === undefined
    ? []
    : (Array.isArray(flags.file) ? flags.file : [flags.file]);
  const materialRefs = fileFlags.filter((v) => typeof v === 'string' && v.trim());
  if (materialRefs.length !== fileFlags.length) {
    return err('--file 需要一个文件或目录路径；引用多个材料时重复写 --file（目录会递归拷入任务 inputs/）。');
  }

  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  const taskDirWasEmpty = !fs.existsSync(taskDir) || fs.readdirSync(taskDir).length === 0;
  if (!taskDirWasEmpty) return err(`任务 ${task} 的活目录已存在：换任务名，或先归档/清理。`);
  fs.mkdirSync(taskDir, { recursive: true });
  // 任务重建：先清上一化身的自动续接标记与同名工作区/分析区残留（须在 --base 建分析区之前，否则刚建的会被当残留回收）
  clearAdvanceMarks(ws, task);
  clearDecision(ws, task);
  await clearTaskWorkspaces(ws, kit, task);
  await removeTaskAnalysisWorktrees(ws, kit, task);

  // Reference materials: many files, images, or whole prototype folders are
  // copied into inputs/ so the task remains self-contained and model-readable.
  cleanupStages(ws);
  let materials = { files: [], totalBytes: 0, indexRel: null, imageCount: 0 };
  try {
    materials = copyMaterials({ cwd: ws, taskDir, task, refs: materialRefs });
  } catch (cause) {
    fs.rmSync(taskDir, { recursive: true, force: true });
    return err(cause.message);
  }
  const materialSummary = materials.indexRel
    ? `[inputs/INDEX.md](.harness/deliverables/${task}/${materials.indexRel})（${materials.files.length} 个文件${materials.imageCount ? `，图片 ${materials.imageCount}` : ''}）`
    : '（无）';

  const tplPath = path.join(packDir(kit), 'templates', 'proposal.md');
  const tpl = fs.existsSync(tplPath)
    ? fs.readFileSync(tplPath, 'utf8')
    : '# 提案：{{task}}\n\n> **状态**：draft\n\n## 输入\n\n- **来源**：{{source}}\n- **参考材料**：{{files}}\n- **描述**：{{desc}}\n';
  const doc = tpl
    .replaceAll('{{task}}', task)
    .replaceAll('{{desc}}', desc)
    .replaceAll('{{source}}', materials.indexRel ? '描述+参考材料' : '描述')
    .replaceAll('{{file}}', materialSummary)
    .replaceAll('{{files}}', materialSummary);
  fs.writeFileSync(path.join(taskDir, 'proposal.md'), doc, 'utf8');
  // 交接摘要模板：PM 在每次派发前更新，Worker 只读 handoff + 清单里的 文件:行范围。
  // handoff 模板 = 内置 + template-overrides 覆写；新任务按覆写解析
  const handoffOverride = path.join(harnessDir(ws), 'template-overrides', 'handoff.md');
  const handoffTplPath = fs.existsSync(handoffOverride)
    ? handoffOverride
    : path.join(packDir(kit), 'assets', 'templates', 'handoff.md');
  if (fs.existsSync(handoffTplPath)) {
    const handoff = fs.readFileSync(handoffTplPath, 'utf8')
      .replaceAll('{{task}}', task)
      .replaceAll('{{desc}}', desc)
      .replaceAll('{{profile}}', '待判定')
      .replaceAll('{{round}}', '1')
      .replaceAll('{{materials}}', materialSummary);
    fs.writeFileSync(path.join(taskDir, 'handoff.md'), handoff, 'utf8');
  }
  // --base 开发基线（同时是分析基点与归档合入目标）：落盘 spec + 立即建任务专属分析工作区（propose 时幂等复用）
  let baseNote = '';
  if (typeof flags.base === 'string') {
    const spec = parseBaseSpec(flags.base);
    if (Object.keys(spec).length > 0) {
      const ta = await ensureTaskAnalysisWorktrees(ws, kit, task, spec);
      const parts = [];
      if (ta.created.length > 0) parts.push(`新建专属分析区：${ta.created.map((w) => `${w.source}@${w.branch}`).join('、')}`);
      if (ta.reused.length + ta.switched.length > 0) parts.push(`复用/切换专属分析区：${[...ta.reused, ...ta.switched].map((w) => w.source).join('、')}`);
      if (ta.worktrees.length > 0) parts.push(`开发基线（分析基点）：${ta.worktrees.map((w) => `${w.source}→${w.branch}(${w.sha})`).join('；')}`);
      parts.push(...ta.notes);
      baseNote = `\n- ${parts.join('\n- ')}`;
    }
  }
  const boardNote = boardWriteNote(updateBoard(ws, task, 'PENDING'));
  bindCurrentSession(ws, task, agent);
  await claimCurrentUser(ws, task);

  const pm = resolveRole(ws, kit, 'project-manager');
  const loaded = loadFlow(ws, kit, 'new');
  if (!loaded) return err('找不到 bootstrap 流程定义（packs/ai-coding/flows/new.yml）。');
  const router = loadFlow(ws, kit, '_router');
  const prompt = compileFlowPrompt(loaded.flow, {
    task,
    desc,
    flowFile: loaded.file,
    artifacts: `.harness/deliverables/${task}/`,
    materials: materialSummary,
    roleSections: [
      pm ? `### PM 角色（你立即切换到此身份）\n\n${pm.body}` : '（缺 project-manager 角色定义，按通用 PM 职责执行）',
      '',
      '### Profile 路由表（逐条对照 when 条件判定）',
      router ? `\`\`\`yaml\n${fs.readFileSync(router.file, 'utf8').trim()}\n\`\`\`` : '（缺 flows/_router.yml：按默认 standard 处理，并在汇报中注明）',
    ].join('\n'),
    workerDiscipline: readToolDiscipline(kit),
    rules: [
      readCoreRules(kit),
      materials.indexRel
        ? '参考材料纪律：先读 `inputs/INDEX.md`；文本/代码/原型入口页读全文，图片必须用 `read_image` 逐张查看；把页面结构、交互、字段、状态和验收点写进 proposal，禁止只写“见附件”。'
        : '',
    ].filter(Boolean).join('\n\n'),
    dispatchSection: dispatchSection(kit, [], readLocalModels(ws)),
  });

  steer(agent, prompt);
  return ok(
    `新任务 **${task}** 已创建：\n- 提案草稿 \`.harness/deliverables/${task}/proposal.md\` 已生成（状态 draft）${autoNamed ? '\n- 任务名由描述自动生成；如需更名请现在告诉我' : ''}${materials.indexRel ? `\n- 参考材料已拷入：\`inputs/\`（${materials.files.length} 个文件${materials.imageCount ? `，其中图片 ${materials.imageCount} 张` : ''}），索引见 \`inputs/INDEX.md\`` : ''}\n- 看板已登记（PENDING）${baseNote}\n- Bootstrap 剧本已提交 PM：解读输入 → 起草 → Profile 判定 → ⛔模糊点反问 → ⛔定稿（\`/hk approve proposal\`）→ 交接${packNote ? `\n- ${packNote}` : ''}\n\n红线生效：定稿+审批 1 前，源码区（${protectedSourcePaths(kit).join('、')}）禁写。${boardNote}`,
  );
}

// -------------------------------------------------------------- /hk-propose
async function hkPropose({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  const { flags, positional } = parseArgs(rawInput);
  const inferred = inferTask(ws, positional, '用法：/hk-propose [任务名] [--base <仓:分支,…>]（省略任务名时要求唯一活跃任务；--base=按仓指定开发基线，同时作为分析基点与归档合入目标，如 backend:release/1.2）');
  if (inferred.error) return err(inferred.error);
  const task = inferred.task;
  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  const proposalPath = path.join(taskDir, 'proposal.md');
  if (!fs.existsSync(proposalPath)) {
    return err(`任务 ${task} 缺少 proposal.md：全流程任务由 /hk-new 创建；简单 bug 修复请用 /hk-fix。`);
  }
  const proposal = fs.readFileSync(proposalPath, 'utf8');
  const proposalGate = resolveVerdict(ws, task, 'proposal', legacyProposalApproved(proposal) ? 'APPROVED' : null);
  if (proposalGate.verdict !== 'APPROVED') {
    return err(`proposal.md 未定稿（状态行需为「> **状态**：approved」）：先完成 Bootstrap 消歧义与人工定稿，再运行 /hk-propose。\n定稿后运行 \`/hk approve proposal --task ${task}\`（会同时把状态行改为 approved 并写门禁记录）。`);
  }

  const profile = readProfile(proposal);
  const loaded = loadFlow(ws, kit, profile);
  if (!loaded) return err(`找不到 ${profile} 流程定义（packs/ai-coding/flows/${profile}.yml）。`);
  const pm = resolveRole(ws, kit, 'project-manager');
  const wctx = buildWorkerContext(ws, kit, loaded.flow, 'propose');
  // 设计期源码分析：常驻只读基线镜像（主树被在途任务占用时 BA/SA/RR 仍有确定的分析基点）
  const mirrors = await ensureBaselineMirrors(ws, kit);
  // --base 按任务指定分析基点 → 任务专属分析工作区（不切换共享镜像，无需锁定）
  const taskAnalysis = await ensureTaskAnalysisWorktrees(ws, kit, task, parseBaseSpec(flags.base));
  const mirrorNotice = renderAnalysisNotice(mirrors, taskAnalysis);
  const prompt = compileFlowPrompt(loaded.flow, {
    task,
    desc: `按已定稿的 proposal.md 执行 **propose 阶段**（profile=${profile}）。先通读 proposal.md 全文，交叉验证 profile 与任务规模是否匹配，不匹配则停下交人裁决`,
    flowFile: loaded.file,
    artifacts: `.harness/deliverables/${task}/`,
    phase: 'propose',
    roleSections: [
      pm ? `### PM 角色（你立即切换到此身份）\n\n${pm.body}` : '（缺 project-manager 角色定义，按通用 PM 职责执行）',
      '',
      '### Worker 角色（派发时逐个读取并内嵌）',
      wctx.refs,
    ].join('\n'),
    rules: [readCoreRules(kit), mirrorNotice].filter(Boolean).join('\n\n'),
    workerDiscipline: readToolDiscipline(kit),
    dispatchSection: dispatchSection(kit, wctx.modelRows, wctx.localModels),
  });

  const boardNote = boardWriteNote(updateBoard(ws, task, 'IN_PROGRESS'));
  bindCurrentSession(ws, task, agent);
  // M4b 自动认领：追加式 claims.json（sync 白名单，随 /hk-sync 全队可见）
  let claimHint = '';
  const who = await claimCurrentUser(ws, task);
  if (who) claimHint = `\n- 已自动认领给 **${who}**（claims.json，随 /hk-sync 共享）`;
  // C：把本轮分析基点摊到人眼前（BA/SA 读的就是这些快照，fetch 失败要当场看见）
  const basisLine = (mirrors.mirrors ?? []).length > 0
    ? `\n- 分析基线：${mirrors.mirrors.map((m) => `${m.source} → \`${m.base}\` @ ${m.sha}${m.fetchedAt ? `（fetch 于 ${m.fetchedAt}）` : ''}`).join('；')}`
    : '';
  const basisWarn = (mirrors.notes ?? []).slice(0, 4).map((n) => `\n- ⚠️ ${n}`).join('');
  steer(agent, prompt);
  return ok(`propose 阶段已启动（任务 **${task}**，profile=${profile}）：${basisLine}${basisWarn}\n- 执行剧本已提交 PM：${flowWorkers(loaded.flow, 'propose').map((w) => w.role).join(' → ') || 'PM 自行执行'} → ⛔审批 1\n- 审批 1 通过后 PM 运行 \`/hk approve approval-1 --task ${task}\`（写入 proposal.md 并解锁红线），随后自动续接引擎会接力执行 \`/hk-apply ${task}\`（无需人再手动运行）${claimHint}${boardNote}`);
}

// ---------------------------------------------------------------- /hk-apply
async function hkApply({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  await reconcileArchivedQuiet(ws, kit);
  const { flags, positional } = parseArgs(rawInput);
  const inferred = inferTask(ws, positional, '用法：/hk-apply [任务名] [反馈] [--slot]（省略任务名时要求唯一活跃任务；--slot=主树有未处理改动时强制隔离到 slot 开发）');
  if (inferred.error) return err(inferred.error);
  const task = inferred.task;
  const feedback = positional.slice(1).join(' ');
  // 先清旧决策：否则本次因其它原因失败时，面板会把上次的决策点当成本次结果。
  clearDecision(ws, task);

  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  const proposalPath = path.join(taskDir, 'proposal.md');
  if (!fs.existsSync(proposalPath)) {
    if (fs.existsSync(path.join(taskDir, 'bugfix.md'))) {
      return err(`任务 ${task} 是 fix 直通任务（无 proposal.md）：review 模式下请人直接在会话里回复“通过”/“继续”续接，不要运行 /hk-apply（该命令只服务全流程任务）。`);
    }
    return err(`任务 ${task} 缺少 proposal.md：/hk-apply 只服务全流程任务；简单 bug 修复请用 /hk-fix。`);
  }
  const proposal = fs.readFileSync(proposalPath, 'utf8');
  const approval1 = resolveVerdict(ws, task, 'approval-1', legacyApproval1(proposal) ? 'APPROVED' : null);
  if (approval1.verdict !== 'APPROVED') {
    return err(`审批 1 未记录：propose 阶段的人审批通过后，运行 \`/hk approve approval-1 --task ${task} --note "审批日期与要点"\`（会写入 proposal.md「审批 1：通过（日期）」并解锁源码区红线）。`);
  }

  const profile = readProfile(proposal);
  // readiness preflight per profile (原 harness-apply 3a+ 规则)
  const readyDoc = { standard: 'readiness-report.md', refactor: 'readiness-report.md', quick: 'design.md', bugfix: 'bugfix.md' }[profile];
  const readyPath = path.join(taskDir, readyDoc);
  if (!fs.existsSync(readyPath)) {
    return err(`就绪预检 FAIL：缺 ${readyDoc}（propose 阶段未产出）。先运行 /hk-propose ${task} 完成方案阶段。`);
  }
  const gate = resolveVerdict(ws, task, 'ready', lastConclusion(fs.readFileSync(readyPath, 'utf8')));
  if (gate.verdict !== 'PASS') {
    const seen = gate.record
      ? `门禁记录为 ${gate.record.verdict}${gate.record.note ? `（${gate.record.note}）` : ''}`
      : `最后结论为 ${gate.verdict ?? '缺失'}`;
    return err(`就绪预检 FAIL：${readyDoc} ${seen}，需 PASS 才能开工（propose 被打回时先回炉重做）。\n记录方式：RR 定稿后运行 \`/hk verdict ready PASS --task ${task} --evidence ${readyDoc}\`；门禁只读记录，正文写法不再影响判定。`);
  }

  const loaded = loadFlow(ws, kit, profile);
  if (!loaded) return err(`找不到 ${profile} 流程定义（packs/ai-coding/flows/${profile}.yml）。`);
  const pm = resolveRole(ws, kit, 'project-manager');
  const wctx = buildWorkerContext(ws, kit, loaded.flow, 'apply');

  // 并行开发：预检全过后分配工作区（主工作树 or 池化 slot）；外来占用 → 结构化决策点（面板渲染可点选项）
  const wt = await ensureTaskWorkspaces(ws, kit, task, { forceSlot: flags.slot === true });
  if (wt.refused.length > 0) {
    const details = [];
    for (const f of wt.refused) {
      const source = (kit.sources ?? []).find((s) => s.name === f.source);
      if (source) details.push(await describeMainWorktree(ws, source, { base: f.base }));
    }
    const text = `工作区分配需要人工裁决（不自动开工）：\n${wt.refused.map((f) => `- ${f.source}：${f.reason}`).join('\n')}` +
      (details.length > 0 ? `\n\n主工作树现场：\n${details.join('\n\n')}` : '');
    const options = [
      { label: '在隔离 slot 开发', line: `/hk-apply ${task}${feedback ? ` ${feedback}` : ''} --slot`, primary: true },
      { label: '已处理主树，按原样重跑', line: `/hk-apply ${task}${feedback ? ` ${feedback}` : ''}` },
    ];
    recordDecision(ws, task, { code: 'workspace-foreign', text, options });
    return decision(text, 'workspace-foreign', options);
  }
  const wtNotice = renderWorkspaceNotice(wt, task);

  const prompt = compileFlowPrompt(loaded.flow, {
    task,
    desc: `按 proposal.md + 方案文档执行 **apply 阶段**（profile=${profile}）。先通读 proposal/design 等既有产物；若 Dev/CR 产物已存在（续接场景），跳过已完成阶段从断点继续${feedback ? `\n\n续接反馈（人）：${feedback}` : ''}`,
    flowFile: loaded.file,
    artifacts: `.harness/deliverables/${task}/`,
    phase: 'apply',
    roleSections: [
      pm ? `### PM 角色（你立即切换到此身份）\n\n${pm.body}` : '（缺 project-manager 角色定义，按通用 PM 职责执行）',
      '',
      '### Worker 角色（派发时逐个读取并内嵌）',
      wctx.refs,
    ].join('\n'),
    rules: [readCoreRules(kit), wtNotice, TE_NOTICE].filter(Boolean).join('\n\n'),
    workerDiscipline: readToolDiscipline(kit),
    dispatchSection: dispatchSection(kit, wctx.modelRows, wctx.localModels),
  });

  steer(agent, prompt);
  bindCurrentSession(ws, task, agent);
  const wtSummary = wt.assigned.length > 0
    ? `\n- 工作区分配：${wt.assigned.map((w) => {
      const basis = w.baseRef && w.baseRef !== w.base ? `${w.baseRef}` : w.base;
      return `${w.source} → ${w.placement === 'main' ? '主工作树' : w.placement}${w.branch ? `（\`${w.branch}\` ← \`${basis}\`）` : ''}`;
    }).join('；')}`
    : '';
  // 基点拉取的告警（fetch 失败降级 / 本地领先 / 分叉）必须让人看见
  const wtWarn = (wt.notes ?? []).filter((n) => /拉取|分叉|失败/.test(n)).slice(0, 3).map((n) => `\n- ⚠️ ${n}`).join('');
  const wtOverlap = wt.overlaps.length > 0
    ? `\n- ⚠️ 与在途任务文件重叠：${wt.overlaps.map((o) => `${o.task}（${o.source}：${o.files.slice(0, 3).join('、')}${o.files.length > 3 ? ' 等' : ''}）`).join('；')}——同文件并发修改必冲突，已写入剧本提示 PM 先向你确认`
    : '';
  return ok(`apply 阶段已启动（任务 **${task}**，profile=${profile}）：\n- 就绪预检 PASS（${readyDoc}${gate.adopted ? '，由正文旧格式采纳' : ''}）${wtSummary}${wtWarn}${wtOverlap}\n- 执行剧本已提交 PM：${flowWorkers(loaded.flow, 'apply').map((w) => w.role).join(' → ')} → ⛔审批 2${feedback ? `\n- 已携带续接反馈` : ''}\n- 审批 2 通过后，PM 把看板置 AWAITING_ARCHIVE 并记录审批 2 ✅，自动续接引擎会接力 \`/hk-archive ${task}\`（无需手动敲；关闭自动续接时由人运行）`);
}

// --------------------------------------------------------------- 归档前的代码集成

/** push 模式的结果行（dry-run 用 planned 前缀）。 */
function pushedLines(pushed) {
  return (pushed?.pushed ?? []).map((x) => (x.planned
    ? `📝 [dry-run] ${x.repo}：将推送 ${x.branch} → origin`
    : `🚀 ${x.repo}：\`${x.branch}\` 已推送${x.url ? `（开 MR：${x.url}）` : '（请到远端开 MR）'}`));
}

/** 已确认推送到远端的仓名集合：释放工作区时跳过"是否已合入"判定。 */
/**
 * 归档/收尾前的代码集成（三种模式）：
 *   push  → 推送任务分支（失败即中止归档）；无 origin 的仓退回本地合入
 *   local → 本地合入目标基线（不推送）
 *   off   → 不动代码
 * 返回 { ok: true, mg, pushed } 或 { ok: false, result }（result 直接返回给调用方）。
 */
async function integrateBeforeArchive(ws, kit, task, { mode, mergeOverrides, mergeOpts }) {
  const out = { mg: null, pushed: null };
  if (mode === 'push') {
    out.pushed = await pushTaskBranches(ws, kit, task, mergeOverrides, { dryRun: mergeOpts?.dryRun === true });
    if (out.pushed.failed.length > 0) {
      return {
        ok: false,
        result: err(`归档未执行：任务分支推送失败，任务 **${task}** 仍保持活跃、文档未归档。\n${out.pushed.failed.map((f) => `- ${f.repo}：${f.reason}`).join('\n')}\n\n修好远端/权限/分支冲突后重跑 \`/hk-archive ${task}\`（不会自动 force push）；确认这次先不共享代码可加 \`--no-merge\`。`),
      };
    }
    if (out.pushed.localOnly.length > 0) {
      out.mg = await mergeTaskBranches(ws, kit, task, mergeOverrides, { ...mergeOpts, onConflict: 'hold', only: new Set(out.pushed.localOnly) });
    }
  } else if (mode === 'local') {
    out.mg = await mergeTaskBranches(ws, kit, task, mergeOverrides, { ...mergeOpts, onConflict: 'hold' });
  }
  const mg = out.mg;
  if (mg?.conflicts?.length > 0) {
    const record = persistHeldConflicts(ws, task, mg);
    if (record) {
      const d = buildConflictDecision(task, record);
      recordDecision(ws, task, d);
      return { ok: false, result: decision(d.text, d.code, d.options) };
    }
    const summary = conflictSummaryLines({ repos: mg.conflicts.map((c) => ({ repo: c.repo, target: c.target, files: c.details ?? [] })) });
    return {
      ok: false,
      result: err(`归档未执行：工作区收尾被阻断，任务 **${task}** 仍保持活跃，文档未归档。\n${summary.join('\n')}\n${mg.conflicts.map((c) => c.reason).filter(Boolean).join('\n')}\n\n修复后重跑 \`/hk-archive ${task}\`；若只想先归档文档，加 \`--no-merge\`。`),
    };
  }
  if (mg?.refused?.length > 0) {
    return {
      ok: false,
      result: err(`归档未执行：工作区收尾被阻断，任务 **${task}** 仍保持活跃，文档未归档。\n${mergeLines(mg).join('\n')}\n\n修复后重跑 \`/hk-archive ${task}\`；若只想先归档文档，加 \`--no-merge\`。`),
    };
  }
  return { ok: true, ...out };
}

// --------------------------------------------------------------- /hk-archive
async function hkArchive({ agent, rawInput, ctx }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  const { flags, positional } = parseArgs(rawInput);
  const task = positional[0];
  if (!task) return err('用法：/hk-archive <任务名> [--merge [仓:分支,…]] [--no-merge] [--dry-run] [--resolve recommended|ours|theirs|manual|--continue|--abort|--finish]');
  // 集成模式：默认按 kit.worktree.integration——push 推任务分支、合入由人开 MR；
  // --merge 只影响本次，强制执行"本地合入目标基线（不推送）"；--no-merge 只归档文档。
  // --merge 可带 repo:branch 覆盖目标（不带则用任务创建时指定的基线）。
  const mergeAsked = flags.merge !== undefined;
  const noMerge = flags['no-merge'] === true;
  const dryRun = flags['dry-run'] === true;
  const resolveMode = typeof flags.resolve === 'string' ? flags.resolve.trim() : null;
  const continueConflict = flags.continue === true;
  const abortConflict = flags.abort === true;
  // --finish（旧名 --finalize）：一次完成资产推送、工作树解绑、spec/memory 门禁。
  const finishTask = flags.finish === true || flags.finalize === true;
  if (mergeAsked && noMerge) return err('`--merge` 与 `--no-merge` 不能同时使用。');
  if ([resolveMode, continueConflict, abortConflict, finishTask].filter(Boolean).length > 1) {
    return err('`--resolve`、`--continue`、`--abort`、`--finish` 一次只能用一个。');
  }
  if ((resolveMode || continueConflict || finishTask) && noMerge) {
    return err('`--resolve` / `--continue` / `--finish` 不能与 `--no-merge` 同时使用。');
  }
  if (finishTask && (mergeAsked || resolveMode || continueConflict || abortConflict || dryRun)) {
    return err('`--finish` 只能单独使用。');
  }
  const mergeOverrides = mergeAsked && typeof flags.merge === 'string' ? parseBaseSpec(flags.merge) : {};
  // 集成模式三选一（kit.worktree.integration，默认 push）。--merge / --no-merge 只影响本次。
  const targetSync = ['off', 'ff-only', 'safe'].includes(kit.worktree?.targetSync) ? kit.worktree.targetSync : 'safe';
  const mode = noMerge ? 'off' : (mergeAsked ? 'local' : resolveIntegration(kit));
  const mergeOpts = { syncTarget: targetSync, dryRun };

  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  if (finishTask) {
    try {
      return await finishArchivedTask(ws, task);
    } catch (e) {
      // 收尾是引擎自动接力的最后一环：任何意外异常都要落成可重试的收尾记录，
      // 而不是把一段栈抛进会话——否则面板/记录都看不出停在哪一步。
      const detail = `收尾异常：${e?.message ?? e}`;
      try { updateTaskArchiveFinalize(ws, task, { waiting: 'error', waitingDetail: detail }); } catch { /* 记录也写不进时至少让调用方看到原文 */ }
      return err(`${detail}\n\n修复后重跑 \`/hk-archive ${task} --finish\`。`);
    }
  }
  // 归档冲突恢复：冲突现场是本机临时工作树，文档尚未归档，任务保持活跃。
  // 选项由 buildConflictDecision 生成，面板读 decisions.json 渲染为按钮。
  let pendingConflict = readTaskArchiveConflict(ws, task);
  if (abortConflict) {
    const aborted = await abortArchiveConflict(ws, task);
    clearDecision(ws, task);
    return aborted.ok ? ok(aborted.text) : err(`中止归档冲突失败：${aborted.error}`);
  }
  if (continueConflict) {
    if (!pendingConflict) return err(`任务 ${task} 没有待继续的归档冲突。`);
    const committed = await commitArchiveConflict(ws, task);
    if (!committed.ok) return err(`归档冲突尚未解决：${committed.error}\n修复后重跑 \`/hk-archive ${task} --continue\`；或 \`/hk-archive ${task} --abort\` 放弃合并。`);
    clearDecision(ws, task);
    return resumeArchiveAfterConflict(agent, ctx, task, committed);
  }
  if (resolveMode) {
    if (!pendingConflict) return err(`任务 ${task} 没有待处理的归档冲突。`);
    if (!['recommended', 'ours', 'theirs', 'manual'].includes(resolveMode)) {
      return err('`--resolve` 只支持 recommended / ours / theirs / manual。');
    }
    if (resolveMode === 'manual') {
      const d = buildManualDecision(task, pendingConflict);
      recordDecision(ws, task, d);
      return decision(d.text, d.code, d.options);
    }
    const applied = await applyConflictChoice(ws, task, resolveMode);
    if (!applied.ok) return err(`保留版本失败：${applied.error}\n可改用 \`/hk-archive ${task} --resolve manual\` 手动处理。`);
    const committed = await commitArchiveConflict(ws, task);
    if (!committed.ok) return err(`提交冲突解决失败：${committed.error}\n修复后重跑 \`/hk-archive ${task} --continue\`；或 \`/hk-archive ${task} --abort\` 放弃合并。`);
    clearDecision(ws, task);
    return resumeArchiveAfterConflict(agent, ctx, task, committed);
  }
  if (pendingConflict) {
    if (noMerge) {
      // 用户明确只要文档：先清理 merge 现场，再走 --no-merge 旧路径，避免留下半合并工作树。
      await abortArchiveConflict(ws, task);
      clearDecision(ws, task);
      pendingConflict = null;
    } else {
      const d = buildConflictDecision(task, pendingConflict);
      recordDecision(ws, task, d);
      return decision(d.text, d.code, d.options);
    }
  }
  // 活跃任务归档前先清理其他已归档残留；残留收尾（taskDir 不存在）不能先清理，
  // 否则 releaseTaskWorkspaces 的 ledger 入口会被提前删掉。
  if (fs.existsSync(taskDir)) await reconcileArchivedQuiet(ws, kit);
  if (!fs.existsSync(taskDir)) {
    // 已归档任务的残留收尾：文档已归档、台账仍绑定（多为旧版本留下）。
    // 释放现在只是解绑、保留本地任务分支，所以不再需要先推分支或先等合入。
    if (readTaskArchiveFinalize(ws, task)) {
      return err(`任务 **${task}** 还有待完成的收尾记录；运行 \`/hk-archive ${task} --finish\` 完成资产推送、工作树解绑与门禁。`);
    }
    const wl = readWorkspaces(ws);
    if (wl.tasks?.[task]) {
      if (dryRun) {
        const repos = Object.keys(wl.tasks[task].repos ?? {});
        return ok(`/hk-archive ${task} 收尾预演（dry-run）：将解绑 ${repos.join('、') || '（无仓）'} 的工作树/台账，本地任务分支保留。`);
      }
      const rel = await releaseTaskWorkspaces(ws, kit, task);
      const ta = await removeTaskAnalysisWorktrees(ws, kit, task);
      clearDecision(ws, task);
      const lines = [
        ...rel.released.map((r) => `${r.placement === 'main' ? '主工作树' : `slot ${r.placement}`}：${r.note}（${r.source}）`),
        ...rel.stale.map((s) => `⚠️ ${s.source}：${s.reason}`),
        ...(ta.removed > 0 ? [`任务分析工作区已回收 ×${ta.removed}`] : []),
        ...ta.notes,
      ];
      if (rel.stale.length > 0) {
        return err(`任务 **${task}** 已归档，但工作树仍未解绑：\n${lines.join('\n')}\n\n按上面的原因处理（提交/暂存或修复切分支），然后重跑：\n\`/hk-archive ${task}\``);
      }
      return ok(`任务 **${task}** 已归档，残留工作树已解绑：\n${lines.join('\n') || '（无残留）'}`);
    }
    return err(`活目录 .harness/deliverables/${task}/ 不存在。`);
  }

  const isFullFlow = fs.existsSync(path.join(taskDir, 'proposal.md'));
  let testReportGate = null;

  // preflight 1: planning gate must be recorded
  if (taskIsPlanning(ws, task)) {
    return err(
      isFullFlow
        ? `归档预检 FAIL：${task} 的 proposal.md 缺少「审批 1：通过」记录（审批 1 通过后运行 \`/hk approve approval-1 --task ${task}\`）。`
        : `归档预检 FAIL：${task} 缺少质量门人裁决记录（运行 \`/hk approve quality-gate --task ${task} --light|--full\`）。`,
    );
  }

  if (isFullFlow) {
    // preflight 2 (full flow): test report must conclude PASS
    const trPath = path.join(taskDir, 'test-report.md');
    if (!fs.existsSync(trPath)) return err(`归档预检 FAIL：缺 test-report.md（apply 阶段未产出测试报告）。`);
    const gate = resolveVerdict(ws, task, 'test-report', lastConclusion(fs.readFileSync(trPath, 'utf8')));
    testReportGate = gate;
    if (gate.verdict !== 'PASS') {
      const member = (() => { try { return readMember(ws)?.slug ?? null; } catch { return null; } })();
      const seen = gate.record
        ? `门禁记录为 ${gate.record.verdict}${gate.record.by ? `（${gate.record.by}）` : ''}${gate.record.note ? `：${gate.record.note}` : ''}`
        : `最后结论为 ${gate.verdict ?? '缺失'}`;
      return err(
        `归档预检 FAIL：test-report ${seen}，需 PASS 才能归档（BUG→回开发，需求级→回 propose，环境阻塞→升级给人）。\n` +
        '如果人工已在对话中明确验收通过，由 PM 运行下面这条命令写门禁记录（门禁只读记录，不再解析正文）：\n' +
        `\`/hk verdict test-report PASS --task ${task} --by human:${member ?? '<成员slug>'} --note "人工验收日期 + 原 BLOCK 原因" --evidence test-report.md\`\n` +
        '再重跑 `/hk close`。test-report.md 里仍建议保留一段「## 结论（人工验收补充）」供归档后阅读；不要手工复制目录到 _archive。',
      );
    }
  } else {
    // preflight 2 (fix flow): FULL verdict requires real CR/TE docs
    const fixText = fs.readFileSync(path.join(taskDir, 'bugfix.md'), 'utf8');
    if (qualityGateState(ws, task, fixText) === 'FULL') {
      const missing = ['code-review.md', 'test-report.md'].filter((f) => !fs.existsSync(path.join(taskDir, f)));
      if (missing.length > 0) {
        return err(`归档预检 FAIL：质量门裁决为 --full，但缺 ${missing.join('、')}（--full 必须真实走 CR → TE）。`);
      }
    }
  }

  const gateNote = testReportGate?.adopted
    ? '\n- 门禁记录：test-report 结论由报告正文旧格式采纳（TE 未运行 `/hk verdict`；下一轮请补）'
    : '';

  // preflight 3 (full flow): spec 编号门禁内核化——合并前的 specs 必须已 PASS（原仅 steer 提示，PM 可能漏跑）。
  // 仅当 specs 已有实质 spec 文件时启用（首个任务尚无 spec 可合，lint 的「无 spec 文件」退出码不视为 FAIL）。
  if (isFullFlow) {
    const specsDir = path.join(harnessDir(ws), 'specs');
    const hasSpecs = fs.existsSync(specsDir) && fs.readdirSync(specsDir).some((f) => f.endsWith('.md') && !f.startsWith('_') && f !== 'spec-template.md');
    const lint = path.join(harnessDir(ws), 'scripts', 'spec_lint.py');
    if (hasSpecs && fs.existsSync(lint)) {
      const r = await runPython([lint], { cwd: ws, timeoutMs: 60_000 });
      if (r.code !== 0) {
        return err(`归档预检 FAIL：spec 编号门禁未通过——\n${(r.stdout || r.stderr).trim()}\n修复后重试（门禁：.harness/scripts/spec_lint.py）。`);
      }
    }
  }

  // 收尾前置：集成失败则任务保持活跃、文档不归档，避免「已归档但代码没出去/工作区没释放」。
  // 默认 push：先推任务分支，合入由人开 MR；local 仍本地合入；off 只归档文档。
  if (dryRun) {
    const pre = await integrateBeforeArchive(ws, kit, task, { mode, mergeOverrides, mergeOpts });
    if (!pre.ok) return pre.result;
    const planLines = [...pushedLines(pre.pushed), ...(pre.mg ? mergeLines(pre.mg) : [])];
    if (planLines.length === 0) planLines.push(mode === 'off' ? '（只归档文档，不动代码）' : '（无改动需要集成）');
    return ok(`/hk-archive ${task} 预演（dry-run，未改动任何文件/ref）：\n${planLines.join('\n')}\n\n门禁已通过；去掉 --dry-run 即执行。`);
  }
  const integrated = await integrateBeforeArchive(ws, kit, task, { mode, mergeOverrides, mergeOpts });
  if (!integrated.ok) return integrated.result;
  const mgBefore = integrated.mg;
  const pushed = integrated.pushed;

  // 归档会话只在「任务从未绑定」时补登（2026-12-09：人在老 PM 会话里补敲归档，
  // 覆盖式绑定把 21 天历史的旧会话抢成主会话，指标整棵树串进本任务）。
  // 已有绑定保持不动，指标仍按任务创建会话采集。
  bindCurrentSessionIfUnbound(ws, task, agent);
  // 归档会话 ≠ 任务主会话（2026-12-09 事故）：结果里说清楚，全流程的 Spec/Memory 收尾
  // 剧本改发到主会话，避免人继续在错窗口做合并、团队路由指向错窗口。
  const execSessionId = agent?.session?.id ?? agent?.id ?? null;
  const boundSessionId = readTaskSessions(ws)[task]?.sessionId ?? null;
  const sessionMismatch = typeof execSessionId === 'string' && execSessionId
    && typeof boundSessionId === 'string' && boundSessionId
    && execSessionId !== boundSessionId ? boundSessionId : null;
  const archiveDir = path.join(harnessDir(ws), 'deliverables', '_archive', task);
  fs.mkdirSync(archiveDir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);

  // round number: existing rounds in archive + 1... count previous archive files' R markers
  let round = 0;
  const marker = path.join(archiveDir, 'rounds.md');
  if (fs.existsSync(marker)) {
    const text = fs.readFileSync(marker, 'utf8');
    const rounds = [...text.matchAll(/^\| R(\d+) /gm)];
    round = rounds.length;
  }
  const tag = `R${round}`;

  // 运行统计快照：与面板 task-insight 共用采集函数；失败不阻塞归档，写 unavailable stub。
  let metricsNote = '';
  try {
    const metrics = await collectTaskMetrics(ws, kit, task, {
      sessionQuery: ctx?.get?.('sessionQuery'),
      tokenMeter: ctx?.get?.('tokenMeter'),
      sessions: ctx?.get?.('sessions'),
      currentSession: agent?.session,
    });
    const written = writeTaskMetrics(ws, task, tag, metrics);
    // 采集不到 usage 时当场讲清楚：空壳快照不该等到事后反推（2026-12-01 Windows 归档实测）。
    const shell = metrics.coverage === 'unavailable'
      ? `\n- ⚠️ 运行统计未采到（unavailable）：${metrics.notes?.find((n) => n.includes('/hk-archive')) ?? metrics.notes?.[0] ?? '本机读不到绑定的会话'}` : '';
    metricsNote = `\n- 运行统计：\`_archive/${task}/metrics/${tag}.json\`（${metrics.coverage}${written.skipped ? '，已存在' : ''}）${shell}`;
  } catch (cause) {
    metricsNote = `\n- ⚠️ 运行统计写入失败：${String(cause?.message || cause).replace(/\s+/g, ' ').slice(0, 160)}`;
  }

  // append each active doc to its archive counterpart under an R<N> section
  const appended = [];
  for (const name of fs.readdirSync(taskDir)) {
    if (!name.endsWith('.md')) continue;
    const body = fs.readFileSync(path.join(taskDir, name), 'utf8');
    const target = path.join(archiveDir, name);
    const section = `\n\n---\n\n## ${tag}（${date} 归档）\n\n${body.trim()}\n`;
    fs.appendFileSync(target, section, 'utf8');
    appended.push(name);
  }

  // rounds.md summary line (append-only)
  const summaryLine = `| ${tag} | ${date} | ${appended.join(', ') || '（无文档）'} |\n`;
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, `# ${task} 归档轮次\n\n| 轮次 | 日期 | 文档 |\n|---|---|---|\n`, 'utf8');
  fs.appendFileSync(marker, summaryLine, 'utf8');

  // clear the active dir
  fs.rmSync(taskDir, { recursive: true, force: true });
  const boardNote = boardWriteNote(updateBoard(ws, task, 'DONE', { hint: `已归档 ${tag}` }));
  clearAdvanceMarks(ws, task);
  clearTaskArchiveConflict(ws, task);
  clearDecision(ws, task);
  bindCurrentSessionIfUnbound(ws, task, agent);
  let assetCommit = null;
  try { assetCommit = await commitArchiveAssets(ws, task, tag); } catch (cause) {
    assetCommit = { error: String(cause?.message || cause).replace(/\s+/g, ' ').slice(0, 160) };
  }
  // 收尾记录只表示「这个任务还没 finish」：资产推送、工作树解绑、spec/memory 门禁
  // 全部由 finish 一次完成。归档阶段不写快照字段，避免面板拿过期快照误判。
  setTaskArchiveFinalize(ws, task, { tag, waiting: null, waitingDetail: null });
  // fix 直通没有后续 Spec/Memory Merge：归档即留收尾信号，引擎随即跑 --finish；
  // 全流程任务由 PM 合并完再留信号（见 mergePrompt）。
  if (!isFullFlow) {
    const readyDir = path.join(harnessDir(ws), 'local', 'finish-ready');
    fs.mkdirSync(readyDir, { recursive: true });
    fs.writeFileSync(path.join(readyDir, task), '', 'utf8');
  }

  // 分析镜像不是任务开发资源，归档即回收；工作树留到 PM 合并完由 finish 统一解绑——
  // 这样归档瞬间不会冒出「已归档但台账仍绑定」，也不会因为 MR 未合入卡住收尾。
  const taCleanup = await removeTaskAnalysisWorktrees(ws, kit, task);
  const archiveNote = [
    ...pushedLines(pushed),
    ...(mgBefore ? mergeLines(mgBefore) : []),
    ...(taCleanup.removed > 0 ? [`任务分析工作区已回收 ×${taCleanup.removed}`] : []),
    ...taCleanup.notes,
  ].join('\n');

  // full flow: steer PM to do Spec Merge + Memory Merge from the archived R<N> docs
  let mergeNote = '提示：Memory/Spec Merge 由 PM 在归档前完成；';
  let sessionNote = '';
  let steerTarget = agent;
  if (sessionMismatch) {
    const short = shortSessionId(sessionMismatch);
    const target = ctx?.get?.('agents')?.get?.(sessionMismatch);
    if (target && typeof target.steer === 'function') {
      steerTarget = target;
      sessionNote = `⚠️ 本窗口不是该任务的主会话：收尾剧本已改发到主会话（${short}）。`;
    } else {
      sessionNote = `⚠️ 本窗口不是该任务的主会话（${short} 当前未打开）：收尾剧本留在本窗口，建议打开主会话继续。`;
    }
  }
  if (isFullFlow) {
    const pm = resolveRole(ws, kit, 'project-manager');
    const mergePrompt = [
      `# Harness Kit 归档收尾（${task} ${tag}）`,
      '',
      `${pm ? `你继续以 PM 身份执行收尾（角色定义见 ${pm.file}，先读全文）。` : '你以 PM 身份执行收尾。'}本轮产物已追加归档到 \`.harness/deliverables/_archive/${task}/\` 的 ${tag} 段。按顺序完成两个合并：`,
      '',
      '## 1. Spec Merge',
      `- 读 \`_archive/${task}/requirements.md\` ${tag} 段的「§7 Spec Delta」，把 ADDED/MODIFIED/REMOVED 条目并入 \`.harness/specs/\` 对应能力文档（id_max 编号不回收）`,
      '- 全新能力建新文档：**格式必须遵循 \`.harness/specs/spec-template.md\`**（frontmatter：domain/summary/entities/api_prefixes/prefix/id_max_r/id_max_s/retired/last_updated；Requirement/Scenario 编号 \`<PREFIX>-R-<NNN>\` / \`<PREFIX>-S-<NNN>\`），并登记 \`specs/_index.md\` 业务域表',
      '- 合并后运行 \`python3 .harness/scripts/spec_lint.py\`（存在时）做门禁校验，FAIL 必须修复',
      '',
      '## 2. Memory Merge',
      `- 从 \`_archive/${task}/\` 本轮各文档（dev-log / test-report / code-review）提取可复用踩坑与经验，并入 \`.harness/memory/\``,
      '- **每条新条目必须遵循 `.harness/memory/templates/entry.md`**：文件名 `YYYY-MM-DD_<scope>_<slug>.md`，frontmatter 含 id/date/scope/tags（建议补 areas/symptoms/pinned），正文含症状/根因/修复/防复发/复发检测；tooling/infra/shared 类必须含「流程优化排除」节',
      '- **新条目一律走写入口**：`python3 .harness/scripts/memory_index.py add --file <草稿> --task <任务>`（校验 frontmatter + 查重 + 默认 `status: cold` + 重建索引）。判「疑似重复」时把新信息合并进现有条目或 `--supersedes <旧 id>`，不要新建；确属新问题才 `--force`',
      '- 不要手写 `memory/index.md` / `views/*.md` / `cold.md`：它们由 `memory_index.py sync` 生成；`index.md` 是「通用法则 + 按域路由」，分域视图在 `memory/views/<scope>.md`',
      '- 本轮实际读取并起作用的 memory：`python3 .harness/scripts/memory_index.py touch --from-reads` 批量保活/升 hot（读过的 entry 已记录在本机 `local/memory-reads.jsonl`）；高风险条目在 frontmatter 标 `pinned: true`',
      '- 归档时执行一次自动降温：`python3 .harness/scripts/memory_index.py cool --apply`，再运行 `check`（配额/视图/重复/编码）；cold 只移出默认上下文，不删除条目',
      '- `check` 报「非 UTF-8 编码 / 无法解码」时，先跑 `python3 .harness/scripts/memory_index.py encode` 转成 UTF-8 再重跑 `check`（Windows 上用 PowerShell 重定向/Add-Content 写的文件默认不是 UTF-8）；不要手工改索引',
      '- 流程优先决策门：若经验属于 tooling/infra/shared 级，应改 harness 资产本身（模板/角色/流程定义），而不是只写记忆',
      '',
      '完成后向人汇报两个合并的结果清单（含 hot/cold 数量）。',
      '- **先把看板续接提示改为实际结果**（必须写在提交之前，否则提交后又留下未提交变更）：`python3 .harness/scripts/update_board.py <任务> --hint "已归档 <R0>；Spec/Memory Merge 完成，待收尾"`（轮次按实际 R 号）。',
      '- **再把本轮资产落成本地提交**（仅 `.harness` 是独立资产仓库时，即存在 `.harness/.git`）：`git -C .harness add -A`，`git -C .harness commit -m "harness: archive <任务> spec/memory"`。提交后不要再写看板/索引/文档。不要手工 push，也不要跑 `/hk-sync`。',
      '- **最后一步：留收尾信号**（必须在资产提交之后）：`mkdir -p .harness/local/finish-ready && touch .harness/local/finish-ready/<任务>`。自动续接引擎看到信号会立即运行 `/hk-archive <任务> --finish`（资产提交/推送、工作树解绑、`spec_lint` 与 memory 门禁）；自动续接被关闭时，面板会出现一条 `--finish` 提醒。',
    ].join('\n');
    const promptText = steerTarget === agent && sessionNote ? `${sessionNote}\n\n${mergePrompt}` : mergePrompt;
    steer(steerTarget, promptText);
    mergeNote = sessionNote && steerTarget !== agent
      ? 'Spec/Memory Merge 收尾剧本已提交主会话 PM（基于归档段执行）；'
      : 'Spec/Memory Merge 收尾剧本已提交 PM（基于归档段执行）；';
  }

  const commitNote = assetCommit?.message
    ? `本地资产提交：\`${assetCommit.message}\``
    : assetCommit?.error
      ? `⚠️ 归档资产本地提交失败：${assetCommit.error}`
      : '';
  const syncHint = !isFullFlow
    ? `收尾：已留收尾信号，自动续接引擎会运行 \`/hk-archive ${task} --finish\`（资产推送、工作树解绑与门禁一次完成；自动续接关闭时面板会提醒一次）`
    : fs.existsSync(path.join(harnessDir(ws), '.git'))
      ? `收尾：PM 合并完 Spec/Memory 会留信号，自动续接引擎随即运行 \`/hk-archive ${task} --finish\`（不再需要 \`/hk-sync\` 和 \`--finalize\`）`
      : `收尾：PM 合并完 Spec/Memory 会留信号，自动续接引擎随即运行 \`/hk-archive ${task} --finish\`（embedded/本地布局不推资产，只解绑工作树与跑门禁）`;
  return ok(`任务 **${task}** 已归档为 ${tag}：\n- 追加归档：${appended.map((f) => `\`_archive/${task}/${f}\``).join('、') || '（无）'}\n- 轮次摘要追加到 \`_archive/${task}/rounds.md\`\n- 活目录已清空${commitNote ? `\n- ${commitNote}` : ''}${archiveNote ? `\n- ${archiveNote}` : ''}${metricsNote}${gateNote}${sessionNote ? `\n- ${sessionNote}` : ''}\n\n${mergeNote}${syncHint}。${boardNote}`);
}

// ---------------------------------------------------------------- /hk-te
// TE 环境串行租约（测试环境全局只有一个；排队细节见 kernel/te.js）。
function hkTe({ agent, rawInput }) {
  const ws = wsRoot(agent);
  if (!readKit(ws)) return err('尚未初始化：请先运行 `/hk-init`。');
  const { positional } = parseArgs(rawInput);
  const sub = positional[0] ?? 'status';
  const task = positional[1];
  if (sub === 'acquire') {
    if (!task) return err('用法：/hk-te acquire <任务名>');
    const r = acquireTestEnv(ws, task);
    return ok(r.text);
  }
  if (sub === 'release') {
    if (!task) return err('用法：/hk-te release <任务名>');
    return ok(releaseTestEnv(ws, task).text);
  }
  if (sub === 'status') return ok(describeTestEnv(ws));
  return err('用法：/hk-te [acquire|release <任务名> | status]');
}

/**
 * 把 Python 脚本的失败输出压成一段可读详情（stdout + stderr 尾部，限行限长）。
 *
 * 这是**报错路径上的辅助函数，自己绝不能抛**：0.3.10 曾在门禁失败分支里调用从未定义的
 * `pythonFailureDetail`，ReferenceError 把 spec_lint / memory_index 的真实失败原因整个吞掉，
 * 收尾记录连 `waiting` 都没写（Windows 用户归档时只看到 `pythonFailureDetail is not defined`）。
 */
function pythonFailureDetail(r, { maxLines = 20, maxChars = 1600 } = {}) {
  const norm = (v) => String(v ?? '').replace(/\r\n/g, '\n').trim();
  const out = norm(r?.stdout);
  const errOut = norm(r?.stderr);
  let text = [out, errOut].filter(Boolean).join('\n');
  if (!text) {
    if (Number(r?.code) === 127) return '未找到可用的 Python 3（退出码 127）；请确认 `python3 --version` 可用后重试。';
    return `脚本无输出（退出码 ${r?.code ?? '未知'}）。`;
  }
  const lines = text.split('\n');
  if (lines.length > maxLines) text = `…（省略前 ${lines.length - maxLines} 行）\n${lines.slice(-maxLines).join('\n')}`;
  if (text.length > maxChars) text = `…${text.slice(-maxChars)}`;
  return text;
}

/**
 * 归档收尾（`--finish`，旧名 `--finalize`）：一次做完
 *   1) spec_lint / memory_index 门禁（先跑，不把没通过的 specs 推给团队）
 *   2) 资产：提交剩余改动 → rebase 远端 → push（与 /hk-sync 共用防误删/编码/Windows 路径门禁）
 *   3) 工作树解绑（**保留本地任务分支**，不做合入判定）
 * 幂等；失败时把停在哪一步写回收尾记录，面板据此提醒重试。
 */
async function finishArchivedTask(ws, task) {
  const rec = readTaskArchiveFinalize(ws, task);
  if (!rec) return err(`任务 ${task} 没有待收尾的归档记录；可能已收尾或未归档。`);
  let kit = null;
  try { kit = readKit(ws); } catch { kit = null; }
  const hd = harnessDir(ws);
  const checks = [];
  const fail = (waiting, waitingDetail, text) => {
    updateTaskArchiveFinalize(ws, task, { waiting, waitingDetail });
    return err(text);
  };

  // 1. 门禁
  const specsDir = path.join(hd, 'specs');
  const hasSpecs = fs.existsSync(specsDir) && fs.readdirSync(specsDir).some((f) => f.endsWith('.md') && !f.startsWith('_') && f !== 'spec-template.md');
  const lint = path.join(hd, 'scripts', 'spec_lint.py');
  if (hasSpecs && fs.existsSync(lint)) {
    const r = await runPython([lint], { cwd: ws, timeoutMs: 120_000 });
    if (r.code !== 0) {
      return fail('gates', 'spec_lint 未通过', `Spec 门禁未通过，收尾未完成：\n${pythonFailureDetail(r)}\n\n修复后重跑 \`/hk-archive ${task} --finish\`。`);
    }
    checks.push('spec_lint PASS');
  }
  const mem = path.join(hd, 'scripts', 'memory_index.py');
  if (fs.existsSync(mem)) {
    // 先重建索引（幂等）：老工作区可能还没有 views/ 或索引落后于条目，
    // 直接 check 会把「没 sync」误报成门禁失败。
    await runPython([mem, 'sync'], { cwd: ws, timeoutMs: 120_000 });
    let r = await runPython([mem, 'check'], { cwd: ws, timeoutMs: 120_000 });
    // hot 超配额不该堵死收尾：并行任务各加一条记忆、合并取并集后必然越过某域配额
    // （2026-12-09 两次：31→30、33→30）。脚本自己的补救办法就是 cool（年龄 + 配额），
    // 这里自动降温再复核，结果写进输出。
    const over = r.code !== 0 && /hot \d+ > quota \d+/.test(`${r.stdout}${r.stderr}`);
    if (over) {
      const cool = await runPython([mem, 'cool', '--apply'], { cwd: ws, timeoutMs: 120_000 });
      const moved = String(cool.stdout ?? '').match(/applied: moved (\d+) entries to cold/);
      const cooled = moved ? Number(moved[1]) : (String(cool.stdout ?? '').match(/^COOL .+$/gm) ?? []).length;
      r = await runPython([mem, 'check'], { cwd: ws, timeoutMs: 120_000 });
      if (r.code !== 0) {
        return fail('gates', 'memory_index check 未通过', `Memory 索引检查未通过（已自动降温 ${cooled} 条仍未达标），收尾未完成：\n${pythonFailureDetail(r)}\n\n修复后重跑 \`/hk-archive ${task} --finish\`。`);
      }
      checks.push(`memory hot 超配额 → 自动降温 ${cooled} 条`);
    }
    if (r.code !== 0) {
      return fail('gates', 'memory_index check 未通过', `Memory 索引检查未通过，收尾未完成：\n${pythonFailureDetail(r)}\n\n修复后重跑 \`/hk-archive ${task} --finish\`。`);
    }
    if (!over) checks.push('memory_index check PASS');
  }

  // 2. 资产（embedded 布局不推，交给根仓库）
  if (fs.existsSync(path.join(hd, '.git'))) {
    const remotes = await runGit(['remote'], { cwd: hd, timeoutMs: 15_000 });
    if (remotes.code !== 0 || !remotes.stdout.trim()) {
      checks.push('资产仓库无远端（本地模式，跳过推送）');
    } else if (kit?.assets?.autoSync === false) {
      // 显式关过自动推送：不替人 push，但已经干净且与远端一致时直接放行。
      const status = await runGit(['status', '--porcelain'], { cwd: hd, timeoutMs: 30_000 });
      if (status.code !== 0) return fail('assets', '读取资产状态失败', `收尾未完成：读取资产状态失败：${(status.stderr || status.stdout).trim().split('\n')[0]}`);
      let ahead = 0;
      let behind = 0;
      const up = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: hd, timeoutMs: 15_000 });
      if (up.code === 0) {
        const counts = (await runGit(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { cwd: hd, timeoutMs: 15_000 })).stdout.trim().split(/\s+/);
        ahead = Number(counts[0]) || 0;
        behind = Number(counts[1]) || 0;
      }
      if (status.stdout.trim() || ahead > 0 || behind > 0) {
        return fail('assets', '资产待同步（assets.autoSync=false）', `收尾未完成：assets.autoSync=false，不替人推送资产。\n当前：未提交 ${status.stdout.trim() ? '有' : '无'}、领先 ${ahead}、落后 ${behind}。\n运行 \`/hk-sync\` 后重跑 \`/hk-archive ${task} --finish\`，或在设置页打开自动推送。`);
      }
      checks.push('资产已同步（autoSync 关闭，跳过自动推送）');
    } else {
      const r = await syncAssets(ws, kit ?? {}, {});
      if (r.kind !== 'success') {
        const line = String(r.text ?? '').split('\n').filter(Boolean)[0] || '资产同步失败';
        return fail('assets', line.slice(0, 120), `收尾未完成：资产同步失败。\n${r.text}\n\n修复后重跑 \`/hk-archive ${task} --finish\`。`);
      }
      checks.push('资产已提交并推送');
    }
  } else {
    checks.push('资产随工作区根仓库管理（无需单独推送）');
  }

  // 3. 工作树解绑（保留本地任务分支；只有工作树脏/切基线失败才会停）
  const rel = await releaseTaskWorkspaces(ws, kit ?? {}, task);
  if (rel.stale.length > 0) {
    const detail = rel.stale.map((s) => `${s.source}：${s.reason}`).join('；');
    return fail('worktree', detail.slice(0, 160), `收尾未完成：工作树没解绑。\n${rel.stale.map((s) => `- ${s.source}：${s.reason}`).join('\n')}\n\n处理后重跑 \`/hk-archive ${task} --finish\`（本地任务分支会保留，不会丢）。`);
  }
  checks.push(...rel.released.map((r) => `${r.source}：${r.note}`));

  clearTaskArchiveFinalize(ws, task);
  fs.rmSync(path.join(harnessDir(ws), 'local', 'finish-ready', task), { force: true });
  clearDecision(ws, task);
  return ok(`归档收尾完成：${task}${rec.tag ? ` ${rec.tag}` : ''}\n- ${checks.join('\n- ')}\n\n本地任务分支已保留（合入后自行清理）。`);
}

/** 归档文档/看板落成本地提交：独立资产仓库才做，消息带任务名与轮次。 */
async function commitArchiveAssets(ws, task, tag) {
  const hd = harnessDir(ws);
  if (!fs.existsSync(path.join(hd, '.git'))) return null;
  const kitProblem = await kitProtectionProblem(hd);
  if (kitProblem) return { error: kitProblem.split('\n')[0] };
  const activePath = `deliverables/${task}`;
  const tracked = (await runGit(['ls-files', '--', activePath], { cwd: hd, timeoutMs: 15_000 })).stdout.trim();
  // 看板目标随成员分片变化（tasks/<成员>/board.md），不能只认遗留 tasks/board.md：
  // 漏掉分片时归档自己写的 DONE 行会一直挂在未提交状态，转由 /hk-sync 顺带提交。
  const boardRel = path.relative(hd, writeBoardTarget(ws)).split(path.sep).join('/');
  const paths = [
    ...(fs.existsSync(path.join(hd, activePath)) || tracked ? [activePath] : []),
    `deliverables/_archive/${task}`,
    boardRel,
  ];
  const st = await runGit(['status', '--porcelain', '--', ...paths], { cwd: hd, timeoutMs: 30_000 });
  if (st.code !== 0 || !st.stdout.trim()) return null;
  // 看板内容被写坏（加密/二进制/丢行）时不提交看板：本地仍可继续，但别把坏内容落进历史。
  const boardAbs = path.join(hd, boardRel);
  if (fs.existsSync(boardAbs)) {
    const headText = await runGit(['show', `HEAD:${boardRel}`], { cwd: hd, timeoutMs: 15_000 });
    const issues = boardProblems(fs.readFileSync(boardAbs, 'utf8'), { headText: headText.code === 0 ? headText.stdout : null });
    if (issues.length > 0) {
      return { error: `看板完整性校验未通过（${issues.join('；')}），本次未提交看板；按 /hk-doctor 提示恢复后重跑 /hk-sync` };
    }
  }
  const add = await runGit(['add', '-A', '--', ...paths], { cwd: hd, timeoutMs: 30_000 });
  if (add.code !== 0) return { error: `暂存失败：${(add.stderr || '').trim().split('\n')[0]}` };
  const message = `archive(${task}): ${tag} 归档文档与看板`;
  const commit = await runGit(['commit', '-m', message], { cwd: hd, timeoutMs: 60_000 });
  if (commit.code !== 0) return { error: `提交失败：${(commit.stderr || commit.stdout || '').trim().split('\n')[0]}` };
  return { message };
}

/** 把 mergeTaskBranches 里 held 的冲突落成本机状态；没有 held 返回 null。 */
function persistHeldConflicts(ws, task, mg) {
  const held = (mg?.conflicts ?? []).filter((c) => c.held);
  if (held.length === 0) return null;
  return setTaskArchiveConflict(ws, task, {
    repos: held.map((c) => ({
      repo: c.repo,
      target: c.target,
      branch: c.branch,
      repoDir: c.repoDir,
      worktree: c.worktree,
      temp: c.temp !== false,
      detached: c.detached === true,
      targetWorktree: c.targetWorktree ?? null,
      baseCommit: c.baseCommit ?? null,
      files: c.details ?? [],
    })),
  });
}

/** 冲突解决后继续原归档流程；合并提交信息放在结果最上方，便于追溯。 */
async function resumeArchiveAfterConflict(agent, ctx, task, committed) {
  const r = await hkArchive({ agent, rawInput: task, ctx });
  const lines = [
    ...(committed.commits ?? []).map((c) => `✅ ${c.repo} → ${c.target} 已本地合入（commit ${c.commit}，未推送）`),
    ...(committed.warnings ?? []).map((w) => `⚠️ ${w}`),
  ];
  if (lines.length === 0) return r;
  return { ...r, text: `${lines.join('\n')}\n${r.text ?? ''}`.trim() };
}

/** 合入结果的行化输出（--merge / autoClose 用）。 */
function mergeLines(mg) {
  const lines = [];
  for (const s of mg.synced ?? []) {
    lines.push(s.merged
      ? `🔄 ${s.repo} → ${s.target} 已并入 origin/${s.target} ${s.from}..${s.to}（本地合并，未推送）`
      : `🔄 ${s.repo} → ${s.target} 已快进 ${s.from}..${s.to}（origin，未推送）`);
  }
  for (const a of mg.alreadyMerged ?? []) lines.push(`✅ ${a.repo} → ${a.target} 已包含任务分支（跳过重复合并）`);
  for (const u of mg.unchanged ?? []) lines.push(`⏭ ${u.repo}：${u.reason}（跳过合入）`);
  for (const m of mg.merged) lines.push(`✅ ${m.repo} → ${m.target} 已本地合入（commit ${m.commit}，未推送）`);
  for (const p of mg.planned ?? []) lines.push(`📝 [dry-run] ${p.repo}：将先快进 ${p.target}，再合入 ${p.branch}`);
  for (const c of mg.conflicts) lines.push(`⛔ ${c.repo} → ${c.target} 合并冲突（已中止回滚）：${c.files.slice(0, 8).join('、') || '见 git status'}`);
  for (const r of mg.refused) lines.push(`⚠️ ${r.repo}：${r.reason}`);
  return lines;
}

/** TE 串行纪律节（注入 apply/fix 剧本；PM 派发 TE Worker 前的门）。 */
const TE_NOTICE = [
  '### TE 环境（串行排队，必须遵守）',
  '- 测试环境（起服务/连 TDengine/jmeter）全局只有一个，TE 阶段按租约串行。',
  '- 派发 TE Worker **之前**必须先获取租约：',
  '  - 人可运行 `/hk-te acquire <任务名>`；',
  '  - PM/自动流程可直接运行 `python3 .harness/scripts/te_lease.py acquire <任务名>`（与 `/hk-te` 共用同一 `local/test-env.json`，不需要人代跑 slash command）。',
  '  - 已获授权 → 正常派发；排队中 → **暂停 TE 阶段**，向人汇报「TE 环境被谁占用、本任务已排队」，**不要派发 TE Worker、不要起服务/连测试库**（内核无法抢占运行中的 Worker，门必须在派发前）。',
  '- 租约只是串行锁，不是人工审批；获取后仍按 TE 门禁执行。',
  '- TE 完成（看板链 TE 标 ✅）后内核自动释放并通知下一个排队任务，无需手工 release。',
].join('\n');

// ---------------------------------------------------------------- /hk-sync
async function hkSync({ agent, rawInput }) {
  const ws = wsRoot(agent);
  let kit = null;
  let kitError = null;
  const recoveredNotes = [];
  try { kit = readKit(ws); } catch (cause) { kitError = cause; }
  if (!kit) {
    const hd = harnessDir(ws);
    if (!fs.existsSync(path.join(hd, '.git'))) return err('尚未初始化：请先运行 `/hk-init`。');
    // 中断的 rebase 会把冲突标记留在 kit.json（readKit 解析失败），sparse checkout 也可能
    // 把它排除在工作区外：先把仓库拉回完整、非中途状态，再重新读一次。
    const rec = await recoverRepoState(hd);
    recoveredNotes.push(...rec.actions);
    try { kit = readKit(ws); kitError = null; } catch (cause) { kitError = cause; }
    if (!kit) {
      if (rec.failures.length > 0) {
        return err(`资产仓库处于中间状态，自动修复失败：\n${rec.failures.map((f) => `- ${f}`).join('\n')}`);
      }
      // 资产仓库里 kit.json 被删（HEAD 或某次提交）时，不能按“未初始化”引导重跑 /hk-init——
      // 那会用默认 kit 覆盖团队配置；先给从 git 恢复的具体命令。
      const hint = await kitProtectionProblem(hd);
      return err(hint ?? (kitError
        ? `${kitError.message}（可能残留冲突标记；可执行 \`cd .harness && git checkout HEAD -- kit.json\` 恢复）`
        : '尚未初始化：请先运行 `/hk-init`。'));
    }
  }
  const { flags } = parseArgs(rawInput ?? '');
  await reconcileArchivedQuiet(ws, kit);
  const r = await syncAssets(ws, kit, {
    allowDeletions: flags['allow-deletions'] === true,
    allowWindowsPaths: flags['allow-windows-paths'] === true,
    allowBoardLoss: flags['allow-board-loss'] === true,
    notes: recoveredNotes,
  });
  if (r.kind === 'success') {
    for (const [task, d] of Object.entries(readDecisions(ws))) {
      if (d?.code === 'asset-sync-failed') clearDecision(ws, task);
    }
  }
  return r;
}

// ---------------------------------------------------------------- /hk-local
// 本地配置（git-ignored）发现/确认/复制：确认一次写本机 manifest，后续 slot 自动补。
function localEntry(manifest, name) {
  const entry = manifest.sources?.[name];
  return entry && typeof entry === 'object' ? entry : {};
}
function localUpdate(ws, name, patch) {
  const manifest = readLocalFiles(ws);
  const prev = localEntry(manifest, name);
  manifest.sources[name] = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  writeLocalFiles(ws, manifest);
  return manifest.sources[name];
}
function localSources(ws, kit, repo) {
  const sources = Array.isArray(kit?.sources) ? kit.sources : [];
  return repo ? sources.filter((s) => s.name === repo) : sources;
}
function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

async function hkLocal({ agent, rawInput }) {
  const ws = wsRoot(agent);
  const kit = readKit(ws);
  if (!kit) return err('尚未初始化：请先运行 `/hk-init`。');
  const { flags, positional } = parseArgs(rawInput);
  const sub = positional[0] ?? 'scan';
  const sources = localSources(ws, kit, flags.repo);
  if (sources.length === 0) return err(`未找到仓库${flags.repo ? `：${flags.repo}` : ''}。`);

  if (sub === 'scan' || sub === 'status') {
    const lines = [`## 本地配置（${sources.map((s) => s.name).join('、')}）`, ''];
    for (const source of sources) {
      const manifest = readLocalFiles(ws);
      const entry = localEntry(manifest, source.name);
      const baseline = Array.isArray(source.localFiles) ? source.localFiles : [];
      const approved = [...new Set([...baseline, ...(Array.isArray(entry.approved) ? entry.approved : [])])];
      const skipped = new Set(Array.isArray(entry.skipped) ? entry.skipped : []);
      const candidates = await discoverSource(ws, source);
      const pending = candidates.filter((c) => !approved.includes(c.path) && !skipped.has(c.path));
      lines.push(`### ${source.name}（${source.path}）`);
      lines.push(`- 模式：${entry.mode === 'symlink' ? 'symlink' : 'copy'}；已确认 ${approved.length} 个；候选 ${pending.length} 个`);
      if (pending.length > 0) {
        lines.push('', '| 置信 | 来源 | 大小 | 路径 |', '|---|---|---:|---|');
        for (const c of pending) lines.push(`| ${c.reason === 'high' ? '高' : '配置'} | ${c.kind} | ${fmtSize(c.size)} | \`${c.path}\` |`);
        lines.push('', `确认：\`/hk-local approve all --repo ${source.name}\`，或按路径：\`/hk-local approve <path> --repo ${source.name}\``);
      } else {
        lines.push('- 没有未确认候选。');
      }
      lines.push('');
    }
    return ok(lines.join('\n'));
  }

  if (sub === 'approve' || sub === 'skip') {
    const target = positional[1];
    if (!target) return err(`用法：/hk-local ${sub} all|path... --repo <仓库>`);
    const out = [];
    for (const source of sources) {
      const candidates = await discoverSource(ws, source);
      const paths = target === 'all' ? candidates.map((c) => c.path) : positional.slice(1);
      if (paths.length === 0) {
        out.push(`${source.name}：没有候选`);
        continue;
      }
      const manifest = readLocalFiles(ws);
      const entry = localEntry(manifest, source.name);
      const approved = new Set([...(Array.isArray(entry.approved) ? entry.approved : []), ...(sub === 'approve' ? paths : [])]);
      const skipped = new Set(Array.isArray(entry.skipped) ? entry.skipped : []);
      for (const p of paths) {
        if (sub === 'approve') { skipped.delete(p); } else { skipped.add(p); approved.delete(p); }
      }
      localUpdate(ws, source.name, { approved: [...approved], skipped: [...skipped] });
      out.push(`${source.name}：${sub === 'approve' ? '确认' : '跳过'} ${paths.length} 个`);
    }
    out.push('', '运行 `/hk-local apply` 补齐当前已绑定的 slot。');
    return ok(out.join('\n'));
  }

  if (sub === 'mode') {
    const mode = flags.mode ?? positional[1];
    if (!['copy', 'symlink'].includes(mode)) return err('用法：/hk-local mode copy|symlink --repo <仓库>');
    for (const source of sources) localUpdate(ws, source.name, { mode });
    return ok(`已设置 ${sources.map((s) => s.name).join('、')} 为 ${mode}。`);
  }

  if (sub === 'apply') {
    const notes = await provisionAllSlots(ws, sources);
    return ok(notes.length ? notes.join('\n') : '没有需要补齐的已绑定 slot。');
  }

  return err('用法：/hk-local [scan|status|approve all|path... | skip path... | mode copy|symlink | apply] [--repo <仓库>]');
}

// ---------------------------------------------------------------- /hk-doctor
/** 大交付文档缺「阅读索引」的清单（>300 行且无 `## 阅读索引`），供 /hk-doctor 提醒。 */
export function docsMissingIndex(ws) {
  const dir = path.join(harnessDir(ws), 'deliverables');
  const missing = [];
  if (!fs.existsSync(dir)) return missing;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    const taskDir = path.join(dir, e.name);
    for (const f of fs.readdirSync(taskDir)) {
      if (!f.endsWith('.md')) continue;
      let text = '';
      try { text = fs.readFileSync(path.join(taskDir, f), 'utf8'); } catch { continue; }
      if (text.split('\n').length > 300 && !/^##\s*阅读索引/m.test(text)) missing.push(`${e.name}/${f}`);
    }
  }
  return missing;
}

async function hkDoctor({ agent, rawInput, ctx }) {
  const ws = wsRoot(agent);
  const { flags } = parseArgs(rawInput ?? '');
  const lines = ['## Harness Kit 体检', ''];
  lines.push(`- 工作区：\`${ws}\``);
  lines.push(`- 内容包目录：\`${packDir(readKit(ws) ?? undefined)}\` ${fs.existsSync(packDir(readKit(ws) ?? undefined)) ? '✅' : '❌ 缺失'}`);

  const kit = readKit(ws);
  if (!kit) {
    lines.push('- kit.json：❌ 不存在 → 运行 `/hk-init`');
    return ok(lines.join('\n'));
  }
  if (flags.fix === true) {
    const fixed = [];
    // 先按插件版本刷新运行时脚本（有差异才动，旧文件先备份；本地改过的保留），
    // 再跑 init 物化——顺序反了会被 init 的 managed 覆盖成无备份版本。
    try {
      const pack = ensurePackFiles(ws, { force: true });
      const bits = [];
      if (pack.added.length > 0) bits.push(`补齐 ${pack.added.length} 个缺件`);
      if (pack.updated.length > 0) bits.push(`刷新 ${pack.updated.length} 个脚本（备份 ${pack.backupDir}）`);
      if (pack.kept.length > 0) bits.push(`${pack.kept.length} 个脚本有本地改动，保留未覆盖`);
      if (bits.length > 0) fixed.push(`运行时文件：${bits.join('；')}`);
    } catch (cause) {
      lines.push(`- 修复：❌ 运行时脚本刷新失败：${cause.message}`);
    }
    try {
      const r = await runInit(ws, {});
      if (!r.ok) {
        lines.push(`- 修复：❌ 初始化物化失败：${r.error}`);
      } else {
        fixed.push(...r.created.map((x) => `物化 \`${x}\``));
        for (const w of r.warnings) fixed.push(`⚠️ ${w}`);
      }
    } catch (cause) {
      lines.push(`- 修复：❌ 初始化物化异常：${cause.message}`);
    }
    // 看板 7 列修复（唯一写入门禁）
    const ub = path.join(harnessDir(ws), 'scripts', 'update_board.py');
    if (fs.existsSync(ub)) {
      const chk = await runPython([ub, '--check'], { cwd: ws, timeoutMs: 15_000 });
      if (chk.code !== 0) {
        const rep = await runPython([ub, '--repair', '--write'], { cwd: ws, timeoutMs: 30_000 });
        fixed.push(rep.code === 0 ? '看板已按 7 列契约修复' : `看板修复失败：${(rep.stdout || rep.stderr).trim()}`);
      }
    }
    // 记忆 hot/cold 索引（存在 entries 但索引缺失时重建）
    const mem = path.join(harnessDir(ws), 'scripts', 'memory_index.py');
    if (fs.existsSync(mem) && (!fs.existsSync(path.join(harnessDir(ws), 'memory', 'index.md')) || !fs.existsSync(path.join(harnessDir(ws), 'memory', 'cold.md')))) {
      const sync = await runPython([mem, 'sync'], { cwd: ws, timeoutMs: 60_000 });
      fixed.push(sync.code === 0 ? '记忆 hot/cold 索引已重建' : `记忆索引重建失败：${(sync.stdout || sync.stderr).trim()}`);
    }
    lines.push(`- 自动修复：${fixed.length ? fixed.join('；') : '无确定性修复项'}`);
  }
  const reconcile = await reconcileArchivedQuiet(ws, kit);
  if (reconcile) {
    const released = reconcile.released.length;
    const stale = reconcile.stale.length;
    lines.push(
      `- 归档工作区台账：${
        released === 0 && stale === 0
          ? '✅ 无残留'
          : `${released > 0 ? `已释放 ${released} 项` : ''}${released > 0 && stale > 0 ? '，' : ''}${stale > 0 ? `保留 ${stale} 项待合入` : ''}`
      }${reconcile.tasks.length > 0 ? `（任务：${reconcile.tasks.map((t) => `\`${t}\``).join('、')}）` : ''}`,
    );
  } else {
    lines.push('- 归档工作区台账：⚠️ 对账失败（下一次命令或重跑 /hk-doctor 再试）');
  }
  // 分析基线新鲜度：镜像 vs 本地基线 / origin 跟踪引用（只读、不联网——fetch 发生在 propose/apply）
  {
    const bits = [];
    for (const source of kit.sources ?? []) {
      const repoDir = path.join(ws, source.path);
      const dir = path.join(ws, '.worktrees', source.name, '_baseline');
      if (!fs.existsSync(dir) || !fs.existsSync(repoDir)) continue;
      const head = (await runGit(['rev-parse', '--short', 'HEAD'], { cwd: dir })).stdout.trim();
      const baseName = source.branch ?? 'dev';
      const local = (await runGit(['rev-parse', '--short', baseName], { cwd: repoDir })).stdout.trim();
      const remote = (await runGit(['rev-parse', '--short', `origin/${baseName}`], { cwd: repoDir })).stdout.trim();
      const behind = head && remote && head !== remote ? `（落后 origin/${baseName}，下次 /hk-propose 自动跟随）` : '';
      bits.push(`${source.name} ${head || '—'}${behind}｜本地 ${baseName} ${local || '—'}｜origin/${baseName} ${remote || '—'}`);
    }
    if (bits.length > 0) lines.push(`- 分析基线：${bits.join('；')}`);
  }
  // 模板内置在插件里（不再物化到工作区）：遗留物化副本提示清理，项目覆写如实列出
  {
    const leftover = materializedTemplates(ws).length;
    if (leftover > 0) {
      lines.push(`- 旧模板副本：⚠️ \`.harness/templates/\` 还有 ${leftover} 个文件（模板已内置在插件里）→ \`/hk-doctor --fix\` 备份到 \`.harness/local/backup/\` 后清理`);
    }
    const overrides = templateOverrides(ws);
    if (overrides.length > 0) {
      lines.push(`- 模板覆写：${overrides.length} 个生效（\`.harness/template-overrides/\`）：${overrides.slice(0, 4).join('、')}${overrides.length > 4 ? ' 等' : ''}`);
    }
    // 模板根记录 / kit 覆盖：缺失会让初始化检测回落 generic（语言仍按代码结构判定）
    if (!templateRootsOk(ws, kit)) {
      lines.push('- 模板根：❌ `.harness/local/template-roots.json` 缺失或指向的插件目录已不存在 → 初始化检测会回落 generic；运行 `/hk-doctor --fix` 重建');
    } else {
      const bad = (kit.sources ?? []).filter((x) => x.template && !templateDirReady(ws, kit, String(x.template).replace(/\\/g, '/')));
      if (bad.length > 0) {
        lines.push(`- 模板覆盖：⚠️ ${bad.length} 个子工程指定了不存在的模板目录（会回落 generic）：${bad.map((x) => `${x.name}→${x.template}`).join('、')} → 定制模板放 \`.harness/template-overrides/<目录>/\``);
      }
    }
  }
  const noIndex = docsMissingIndex(ws);
  if (noIndex.length > 0) {
    lines.push(`- 交付文档缺「阅读索引」（>300 行）：${noIndex.slice(0, 4).join('、')}${noIndex.length > 4 ? ' 等' : ''}（用 \`.harness/scripts/doc_index.py <文件>\` 生成章节表）`);
  }
  lines.push(`- kit.json：✅（pack: ${kit.pack ?? 'ai-coding'}，sources: ${kit.sources.length} 个）`);
  if (kit.worktree?.integration === 'local') {
    lines.push('- 收尾策略：⚠️ `worktree.integration=local` 已移除（只在本机合并不推送），现在按 `push` 处理；把 kit.json 改成 `push`/`off`，或每次归档用 `--merge`');
  }
  for (const s of kit.sources) {
    lines.push(`  - ${s.name} → \`${s.path}\` ${fs.existsSync(path.join(ws, s.path)) ? '✅' : '❌ 路径缺失'}`);
  }
  const a = kit.assets;
  const embedded = !a || a.mode === 'local' ? await assetsLayout(ws) : null;
  lines.push(
    `- 资产仓库：${
      embedded?.layout === 'embedded'
        ? `🔗 随工作区根仓库管理（\`${embedded.repoRoot}\`，embedded：资产随根仓库 commit/push 共享，\`/hk-sync\` 不适用）`
        : !a || a.mode === 'local'
          ? '📁 本地模式（`/hk-init --assets <url|init>` 可绑定）'
          : a.mode === 'clone'
            ? `🔗 clone 自 \`${a.url}\`（分支 \`${a.branch ?? '?'}\`）`
            : `📦 本地 git（分支 \`${a.branch ?? '?'}\`${a.url ? `，远端 \`${a.url}\`` : '，无远端'}）`
    }${a?.autoSync === true ? '，收尾时自动推送（autoSync）' : ''}`,
  );

  // Windows 非法路径：Mac/Linux 上能提交，但 Windows 队友拉取时 git 索引重建会中断，
  // kit.json 等文件会变成“幻影删除”（2026-12-02 事故根因）。只读检查，改名由人决定。
  {
    const hd = harnessDir(ws);
    if (fs.existsSync(path.join(hd, '.git'))) {
      const tree = await runGit(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: hd, timeoutMs: 15_000 });
      const bad = windowsPathProblems(tree.code === 0 ? tree.stdout.split('\0').filter(Boolean) : []);
      lines.push(bad.length === 0
        ? '- 资产路径：✅ 无 Windows 非法路径'
        : `- 资产路径：❌ ${bad.length} 个 Windows 非法路径（Windows 队友拉取时 git 索引会重建中断，kit.json 会显示成删除）：${bad.slice(0, 3).map((b) => `\`${b.path}\`（${b.reason}）`).join('、')}${bad.length > 3 ? ` 等 ${bad.length} 个` : ''} → 用 \`git -C .harness mv\` 改成合法名后提交；团队没有 Windows 机器可忽略`);
    }
  }

  const roles = listRoles(ws, kit);
  lines.push(`- 角色注册表：${roles.length} 个（${roles.map((r) => `${r.role}${r.origin === 'workspace' ? '·覆写' : ''}`).join('、') || '无'}）`);
  for (const r of roles.filter((x) => x.error)) lines.push(`  - ⚠️ ${r.role}：${r.error}`);

  const planning = activeTasks(ws).filter((t) => taskIsPlanning(ws, t));
  const active = activeTasks(ws);
  lines.push(`- 活跃任务：${active.length ? active.map((t) => `\`${t}\``).join('、') : '无'}`);
  // 上下文压缩体检：设置 + 最近一次检查原因。压缩此前是静默的——任务跑完
  // 0 次压缩也没人知道（2026-11-30 实测 PM 峰值 40.6 万 / 预算 20.9 万）。
  {
    const settings = readContextSettings(ws);
    const on = autoCompactEnabled(kit, settings);
    const rawBudget = settings.budget ?? kit.contextBudget;
    const budgetText = typeof rawBudget === 'string' ? rawBudget : readContextBudget(kit, null, settings);
    // 取「全工作区最近一次检查」而不是只认活动任务的键：没有任务绑定的记录
    // （Worker 会话、任务还没登记时）也要看得见，否则又是一片寂静。
    const latest = latestCompactionAttempt(ws);
    const tick = readCompactionTick(ws);
    const reasonText = (a) => {
      switch (a.reason) {
        case 'compacted': return `✅ 已压（折叠 ${a.folded ?? 0} tokens）`;
        case 'below-budget': return '✅ 未超预算';
        case 'hook-fired': return '⚠️ 轮首钩子只写了心跳，检查没走完（看宿主日志）';
        case 'no-session': return '⚠️ 轮首钩子触发但解析不到会话（agents / sessions 都没有）';
        case 'disabled': return '⏸ 工作区关了轮首压缩（local/context.json 的 turnStartCompact）';
        case 'busy': return '⚠️ 会话一直是忙的，没拿到空闲窗口';
        case 'agent-offline': return '⚠️ 会话不在线（Agent 已回收），空闲压缩轮不到';
        case 'no-range': return '⚠️ 没有可折叠的区间';
        case 'no-pressure': return '⚠️ 取不到上下文压力（模型还没报 usage）';
        case 'pressure-error': return '⚠️ 读上下文压力失败';
        case 'service-missing': {
          const svc = a.services;
          const miss = svc && typeof svc === 'object'
            ? Object.entries(svc).filter(([, v]) => !v).map(([k]) => k)
            : [];
          const tried = a.serviceSource && typeof a.serviceSource === 'object'
            ? Object.values(a.serviceSource).filter((v) => typeof v === 'string')
            : [];
          const where = tried.length ? `（已试作用域：${[...new Set(tried)].join(' / ')}）` : '';
          return `⚠️ ${miss.length ? miss.join(' / ') : 'compaction / tokenMeter'} 服务在会话上下文里不可用${where}`;
        }
        default: return '⚠️ 压缩出错（看宿主日志）';
      }
    };
    const num = (n) => (Number.isFinite(n) ? (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(Math.round(n))) : null);
    const ratio = (a) => (num(a.before) === null || num(a.budget) === null ? '' : `（${num(a.before)} / 预算 ${num(a.budget)}）`);
    const tail = latest
      ? `；最近检查${String(latest.key).startsWith('session:') ? '（按会话）' : ` \`${latest.key}\``}：${reasonText(latest.attempt)}${ratio(latest.attempt)}`
      : '；最近检查：无记录';
    const tickText = (() => {
      if (!tick?.at) return '；30s 巡检：❌ 无心跳（定时器没跑或面板未挂载）';
      if (tick.off) return '；30s 巡检：自动压缩已关';
      const at = Date.parse(tick.at);
      const ageMin = Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 60000)) : null;
      const head = `绑定 ${tick.bound ?? 0} / 在线 ${tick.owned ?? 0} / 超预算 ${tick.over ?? 0} / 已压 ${tick.compacted ?? 0}`;
      const svc = tick.services;
      const svcText = (() => {
        if (svc === false) return '；服务 ❌（旧版心跳只记了「不可用」）';
        if (!svc || typeof svc !== 'object') return '';
        const flag = (v) => (v ? '✅' : '❌');
        const ag = tick.agentServices ?? {};
        // 根级看不到但会话级能看到 → 这是「按上下文加载」的正常形态，单独标出来
        const scoped = (n, root) => (root || !n
          ? ''
          : `（${ag.presetCompaction ? `预设作用域 ${ag.presetCompaction}` : `会话级 ${n}`}）`);
        return `；服务 agents${flag(svc.agents)} sessions${flag(svc.sessions)} compaction${flag(svc.compaction)}${scoped(ag.compaction, svc.compaction)} meter${flag(svc.meter)}${scoped(ag.meter, svc.meter)}`;
      })();
      return `；30s 巡检：${ageMin === null ? '刚跑过' : `${ageMin} 分钟前`}（${head}${svcText}）`;
    })();
    lines.push(
      `- 上下文压缩：${on
        ? `自动开（预算 ${budgetText}，轮首压缩${settings.turnStartCompact === true ? '开' : '关'}）`
        : '自动关'}${tail}${tickText}`,
    );
  }
  // 读重复体检（只观测，不拦截）：读的成本占回放 35%，其中重复读在实测里占 27%。
  // 先看数字是否稳定复现，再决定要不要对「同一段反复读」做软拒绝。
  {
    const sessions = ctx?.get?.('sessions');
    const list = typeof sessions?.list === 'function' ? sessions.list() : null;
    if (!list) {
      lines.push('- 读重复：⚠️ sessions 服务不可用，本机无法统计');
    } else {
      let merged = null;
      let live = 0;
      for (const s of list) {
        if (s?.header?.cwd !== ws) continue;
        live += 1;
        try {
          const st = readDupStats(typeof s.ownEvents === 'function' ? s.ownEvents() : []);
          merged = merged ? mergeReadDup(merged, st) : st;
        } catch { /* 单个会话读不到就跳过 */ }
      }
      const line = formatReadDup(merged);
      lines.push(line || (live > 0 ? '- 读重复：暂无读取记录' : '- 读重复：本工作区没有在线会话（只统计在线会话）'));
    }
  }
  {
    const selfMember = (() => { try { return readMember(ws)?.slug ?? null; } catch { return null; } })();
    const mine = planningTasks(ws, { member: selfMember });
    const others = planning.filter((t) => !mine.includes(t));
    const lockText = mine.length
      ? `🔒 锁定中（本成员未裁决：${mine.join('、')}），写禁区 ${protectedSourcePaths(kit).join('、')}`
      : '🔓 未锁定';
    lines.push(`- Bootstrap 红线：${lockText}${others.length ? `；其他成员的规划中任务不锁本机：${others.join('、')}` : ''}`);
  }

  // 归档指标采集服务：取不到 sessionQuery 时，归档只能退回当前会话，历史会话读不到，
  // 结果就是 token 全 0 的 unavailable 空壳（2026-12-01 Windows 归档实测，同类机器
  // 上 6 次归档全是空壳，面板却看不出来）。这里把服务可用性直接摊在体检里。
  {
    const query = ctx?.get?.('sessionQuery');
    const readOk = typeof query?.readSession === 'function';
    const traceOk = typeof query?.traceSession === 'function';
    const meterOk = !!ctx?.get?.('tokenMeter');
    const sessionsOk = typeof ctx?.get?.('sessions')?.get === 'function';
    lines.push(
      `- 归档指标采集：${readOk ? '✅ sessionQuery 可用' : `❌ sessionQuery 不可用（read ${readOk ? '✅' : '❌'} / trace ${traceOk ? '✅' : '❌'}）：归档只能退回当前会话，历史会话会写出 token 全 0 的空壳；升级/重启 DSH 后再试`}`
      + `；tokenMeter ${meterOk ? '✅' : '❌'}；sessions ${sessionsOk ? '✅' : '❌'}`,
    );
  }

  const flowNames = ['fix', 'new', 'standard', 'quick', 'bugfix', 'refactor', '_router', 'init'];
  const flowStatus = flowNames.map((n) => {
    const f = loadFlow(ws, kit, n);
    return `${n} ${f ? '✅' : '❌'}`;
  });
  lines.push(`- 流程定义：${flowStatus.join('、')}`);

  const models = kit.models && typeof kit.models === 'object' ? Object.entries(kit.models) : [];
  lines.push(
    `- 团队模型映射：${models.length === 0 ? '（空 → 全部走会话默认；在 kit.json models 中配置 logical→{provider,model}）' : models.map(([k, v]) => `${k}→${v?.provider ? `${v.provider}/` : ''}${v?.model ?? '?'}`).join('、')}`,
  );
  const localModels = readLocalModels(ws);
  const localEntries = Object.entries(localModels);
  lines.push(
    `- 本机模型覆盖：${localEntries.length === 0 ? '（无；使用团队默认）' : localEntries.map(([k, v]) => `${k}→${v?.provider ? `${v.provider}/` : ''}${v?.model ?? '?'}`).join('、')}（.harness/local/models.json，仅本机、不提交）`,
  );

  // init assets materialization state：与 /hk-init 物化契约逐项对账（缺件 → 重跑 /hk-init create-only 补齐）
  const assetChecks = [
    'scripts/harness_init.py', 'scripts/harness.py', 'scripts/lib.py',
    'scripts/verify.py', 'scripts/spec_lint.py', 'scripts/env_auto.py',
    'scripts/check_codegraph.py', 'scripts/run_field.py', 'scripts/codebase_guide_init.py',
    'scripts/update_board.py', 'scripts/memory_index.py', 'scripts/te_lease.py', 'scripts/template.py',
    'rules/code-standards.md', 'specs/spec-template.md', 'memory/templates/entry.md',
    'memory/README.md', 'memory/cold.md',
  ];
  const missing = assetChecks.filter((rel) => !fs.existsSync(path.join(harnessDir(ws), rel)));
  lines.push(
    `- 初始化资产：${missing.length === 0 ? `✅ ${assetChecks.length} 项脚本/规范/模板齐全（模板内置在插件里）` : `❌ 缺 ${missing.length} 项：${missing.map((m) => `\`${m}\``).join('、')} → 重跑 \`/hk-init\` 补齐`}`,
  );
  // 看板 7 列契约（lib.py _board_rows 硬编码列序；4 列旧简表会使分支列读取落空）
  const member = readMember(ws);
  const boardFiles = [];
  const legacyBoard = path.join(harnessDir(ws), 'tasks', 'board.md');
  if (fs.existsSync(legacyBoard)) boardFiles.push(legacyBoard);
  const tasksDir = path.join(harnessDir(ws), 'tasks');
  if (fs.existsSync(tasksDir)) {
    for (const e of fs.readdirSync(tasksDir, { withFileTypes: true })) {
      if (e.isDirectory() && /^[a-z0-9][a-z0-9-]{0,31}$/.test(e.name)) {
        const shard = path.join(tasksDir, e.name, 'board.md');
        if (fs.existsSync(shard)) boardFiles.push(shard);
      }
    }
  }
  if (boardFiles.length > 0) {
    const badHeader = boardFiles.filter((f) => !fs.readFileSync(f, 'utf8').includes('| 任务名 | 状态 | Profile |'));
    lines.push(`- 看板契约：${badHeader.length === 0 ? `✅ 7 列契约（${boardFiles.length} 个看板）` : `⚠️ 非 7 列格式：${badHeader.map((f) => path.relative(harnessDir(ws), f)).join('、')} → 按 boardTemplate 7 列表头整改`}`);
    // 看板内容体检（列格式契约，唯一写入门禁 update_board.py --check；脚本缺失则跳过，由上方资产检查报缺件）
    const ub = path.join(harnessDir(ws), 'scripts', 'update_board.py');
    if (fs.existsSync(ub)) {
      const chk = await runPython([ub, '--check'], { cwd: ws, timeoutMs: 15_000 });
      lines.push(`- 看板体检：${chk.code === 0 ? '✅ 全行合规' : `❌ 列格式违规 → python3 .harness/scripts/update_board.py --repair --write 修复\n${(chk.stdout || '').trim().split('\n').map((l) => `  ${l}`).join('\n')}`}`);
    }
    // 内容本身被写坏（透明加密/二进制/比 HEAD 少行）→ 恢复命令在这条里给全。
    // 表头单独由上面的「看板契约」报，这里不重复。
    const hdBoard = harnessDir(ws);
    const corrupt = [];
    for (const f of boardFiles) {
      const rel = path.relative(hdBoard, f).split(path.sep).join('/');
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { corrupt.push(`${rel}：读不出来`); continue; }
      const head = await runGit(['show', `HEAD:${rel}`], { cwd: hdBoard, timeoutMs: 15_000 });
      const issues = boardProblems(text, { headText: head.code === 0 ? head.stdout : null, headerCheck: false });
      if (issues.length > 0) corrupt.push(`${rel}：${issues.join('；')}`);
    }
    lines.push(corrupt.length === 0
      ? '- 看板完整性：✅ 无密文/二进制/丢行'
      : `- 看板完整性：❌ ${corrupt.length} 个看板内容不可信\n${corrupt.map((c) => `  - ${c}`).join('\n')}`
        + '\n  → 恢复：`git -C .harness show HEAD:<路径> > <路径>`（或从正常提交取回）；`/hk-sync` 也会拒绝提交这类看板');
    // 企业透明加密（%TSD-Header-###%）：非受信进程（git / node）读到密文 → 提交的就是密文
    {
      const enc = scanEncryptedAssets(ws);
      lines.push(enc.count === 0
        ? '- 透明加密：✅ 未发现 `%TSD-Header-###%` 封装文件'
        : `- 透明加密：❌ 共享资产里有 ${enc.count}${enc.truncated ? '+' : ''} 个文件是密文（如 ${enc.sample.map((x) => `\`${x}\``).join('、')}）`
          + ' → 把这些文件所在工作区（或 `git.exe`、`node.exe`）加入企业加密客户端白名单/排除目录，否则 git 提交的是密文、看板可能被截断');
    }
    // 重复归属：同一任务出现在多个看板分片（认领迁移残留/手工复制），需人工删除多余行。
    const seen = new Map();
    const dup = [];
    for (const f of boardFiles) {
      const rel = path.relative(harnessDir(ws), f);
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const m = line.match(/^\|\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s*\|/);
        const task = m?.[1];
        if (!task || task === '任务名' || !task.trim('-: ')) continue;
        if (seen.has(task)) dup.push(`${task}（${seen.get(task)} / ${rel}）`);
        else seen.set(task, rel);
      }
    }
    lines.push(`- 看板归属：${dup.length === 0 ? '✅ 无重复归属' : `⚠️ 重复归属 ${dup.length} 项：${dup.slice(0, 5).join('、')}${dup.length > 5 ? ' 等' : ''} → \`/hk-doctor --fix\` 自动合并到成员分片并删多余行（同时刷新旧版脚本）`}`);
  }
  lines.push(`- 成员配置：${member ? `✅ ${member.display}（tasks/${member.slug}/board.md）` : '⚠️ 未设置（新建任务会被拦截；到设置页「基础 → 成员」配置）'}`);
  // memory hot/cold 索引体检（脚本存在时；老工作区尚未迁移时给出明确提示）
  const memIndex = path.join(harnessDir(ws), 'scripts', 'memory_index.py');
  if (fs.existsSync(memIndex)) {
    if (fs.existsSync(path.join(harnessDir(ws), 'memory', 'index.md')) && fs.existsSync(path.join(harnessDir(ws), 'memory', 'cold.md'))) {
      const mc = await runPython([memIndex, 'check'], { cwd: ws, timeoutMs: 15_000 });
      lines.push(`- 记忆 hot/cold 索引：${mc.code === 0 ? `✅ ${(mc.stdout || '').trim()}` : `❌ ${(mc.stdout || mc.stderr || '').trim()}`}`);
      // 资产级指标（数字）：配额使用 / 零使用 / 注入成本；只报数，不列条目名。
      try {
        const ms = readMemoryStats(ws);
        const over = Object.entries(ms.quotaUsage ?? {}).filter(([, v]) => v.hot > v.quota);
        const zero = ms.use?.zeroUse30d;
        lines.push(`- 记忆资产：hot ${ms.entries.hot}（配额 ${Object.values(ms.quota).reduce((a, b) => a + b, 0)}）· cold ${ms.entries.cold} · pinned ${ms.entries.pinned}`
          + ` · 零使用 ${zero == null ? '—' : `${Math.round(zero * 100)}%`} · 注入 ${((ms.rules?.chars ?? 0) + (ms.index?.chars ?? 0)).toLocaleString()} 字符`
          + (over.length > 0 ? ` · ⚠️ 超配额：${over.map(([s2, v]) => `${s2} ${v.hot}/${v.quota}`).join('、')}` : ''));
      } catch { /* 指标算不出来不阻断体检 */ }
    } else {
      lines.push('- 记忆 hot/cold 索引：⚠️ 尚未迁移（缺 memory/index.md 或 cold.md），运行 `/hk-init` 后执行 `python3 .harness/scripts/memory_index.py sync`');
    }
  }

  // pack 管理运行时漂移：scripts 与 pack 不一致 = 旧脚本会按旧约定写文件（典型：成员分片之前的
  // update_board.py 把看板行写进遗留 tasks/board.md，与内核写的分片撞成「看板重复归属」）→ --fix 刷新。
  // 用哈希记录区分「插件所有但落后」（可刷新）与「本地改过」（保留，交给人决定）。
  const drift = packScriptDrift(ws);
  if (drift.total > 0) {
    const localNote = drift.local.length > 0
      ? `（${drift.local.length} 个有本地改动、不覆盖：${drift.local.slice(0, 3).join('、')}${drift.local.length > 3 ? ' 等' : ''}）`
      : '';
    lines.push(
      `- 运行时脚本：${drift.stale.length === 0
        ? `✅ 与 pack 一致${localNote}`
        : `⚠️ 与 pack 漂移：${drift.stale.map((f) => `${f}（不一致）`).join('、')} → \`/hk-doctor --fix\` 刷新（旧文件先备份到 .harness/local/backup/）${localNote}`}`,
    );
  }
  const py = await runPython(['--version'], { timeoutMs: 10_000 });
  lines.push(`- Python 3：${py.code === 0 ? `✅ ${py.stdout.trim()}` : '❌ 不可用（init 探测/校验脚本需要）'}`);
  const cg = await run('codegraph', ['--version'], { timeoutMs: 15_000 });
  lines.push(`- codegraph CLI：${cg.code === 0 ? `✅ ${cg.stdout.trim().split('\n')[0]}` : '⚠️ 未安装（init 的 CodeGraph 阶段会自动 npm install -g，需人批准）'}`);
  return ok(lines.join('\n'));
}

// ---------------------------------------------------------------- /hk verdict
/**
 * 写入结构化门禁判定（流程状态，归档时随活目录删除，不进 `_archive`）。
 * 门禁只读记录：`ready`（就绪报告）与 `test-report`（测试报告）。
 * 人工验收放行用 `--by human:<slug> --note "日期 + 原 BLOCK 原因"`；`--quote` 只进本机审计。
 */
/** `/hk verdict` 可写的门禁（PASS/BLOCK 域）：人工门走 `/hk approve`。 */
const VERDICT_COMMAND_GATES = new Set([...VERDICT_GATES].filter((g) => (GATE_VALUES[g] ?? []).includes('PASS')));

/** 解析 --task（省略且只有一个活任务时自动取）；返回 { task, taskDir } 或 { error }。 */
function resolveTaskArg(ws, flags) {
  let task = String(flags.task ?? '').trim();
  if (!task) {
    const tasks = activeTasks(ws);
    if (tasks.length === 1) task = tasks[0];
    else return { error: `请用 --task 指定任务名${tasks.length ? `（当前活任务：${tasks.join('、')}）` : '（当前没有活任务）'}。` };
  }
  if (!TASK_NAME_RE.test(task)) return { error: `任务名非法：${task}。` };
  const taskDir = path.join(harnessDir(ws), 'deliverables', task);
  if (!fs.existsSync(taskDir)) {
    return { error: `任务 ${task} 的活目录不存在：归档后不需要补记录（归档的报告本身就是人读记录）。` };
  }
  return { task, taskDir };
}

function hkVerdict({ agent, rawInput }) {
  const ws = wsRoot(agent);
  if (!readKit(ws)) return err('尚未初始化：请先运行 `/hk init`。');
  const { flags, positional } = parseArgs(rawInput);
  const gate = String(positional[0] ?? '').trim();
  const verdict = String(positional[1] ?? '').trim().toUpperCase();
  if (!gate || !VERDICT_COMMAND_GATES.has(gate)) {
    return err(
      '用法：/hk verdict <gate> PASS|BLOCK --task <任务名> [--evidence a,b] [--note "理由"] [--by TE|PM|human:<slug>] [--quote "人的原话"]\n' +
      `可用 gate：${[...VERDICT_COMMAND_GATES].join(' / ')}（定稿/审批 1 用 /hk approve）。`,
    );
  }
  if (verdict !== 'PASS' && verdict !== 'BLOCK') return err(`判定只能是 PASS 或 BLOCK（收到 ${positional[1] ?? '空'}）。`);
  const resolved = resolveTaskArg(ws, flags);
  if (resolved.error) return err(resolved.error);
  const { task, taskDir } = resolved;

  let by = String(flags.by ?? '').trim();
  if (!by) by = flags.human === true ? 'human' : 'agent';
  if (/^human$/i.test(by)) by = `human:${readMember(ws)?.slug ?? 'unknown'}`;
  const joined = (value) => (Array.isArray(value) ? value.join('；') : String(value ?? ''));
  const evidence = (Array.isArray(flags.evidence) ? flags.evidence : [flags.evidence])
    .flatMap((value) => String(value ?? '').split(','))
    .map((value) => value.trim())
    .filter(Boolean);

  let record;
  try {
    record = writeVerdict(ws, task, { gate, verdict, by, evidence, note: joined(flags.note) });
  } catch (cause) {
    return err(`写入门禁记录失败：${cause.message}`);
  }
  // 会话与人的原话只进本机审计（.harness/local/），共享仓库里只有判定元数据。
  writeLocalAudit(ws, { task, gate, verdict, by, session: agent?.session?.id, quote: joined(flags.quote) });

  // 与正文结论对照：只提示、不改判定；避免「记录改了、正文没改」的漂移。
  const docNames = gate === 'test-report' ? ['test-report.md'] : ['readiness-report.md', 'design.md', 'bugfix.md'];
  const docName = docNames.find((name) => fs.existsSync(path.join(taskDir, name)));
  let drift = '';
  if (docName) {
    const prose = lastConclusion(fs.readFileSync(path.join(taskDir, docName), 'utf8'));
    if (prose && prose !== record.verdict) {
      drift = `⚠️ 与 ${docName} 正文结论（${prose}）不一致：门禁以记录为准，但归档后正文是给人看的权威记录，建议顺手同步。`;
    }
  }

  const lines = [
    `已记录门禁判定：\`${path.relative(ws, verdictFile(ws, task))}\``,
    `- ${record.gate} → ${record.verdict}（${record.by}${record.source === 'human' ? '，人工放行' : ''}，${record.at}）`,
    record.note ? `- 理由：${record.note}` : '',
    record.evidence?.length ? `- 证据：${record.evidence.join('、')}` : '',
    '门禁只读这条记录，正文写法不再影响判定；归档时它随活目录删除，不进 `_archive`。',
  ].filter(Boolean);
  if (drift) lines.push('', drift);
  return ok(lines.join('\n'));
}

/** `/hk approve` 可写的门禁（人工门；值域只有 APPROVED）。 */
const APPROVAL_COMMAND_GATES = new Set([...VERDICT_GATES].filter((g) => !(GATE_VALUES[g] ?? []).includes('PASS')));

// ---------------------------------------------------------------- /hk approve
/**
 * 人工门放行的唯一入口：写门禁记录，并同步文档里的给人看的那一行
 * （proposal 状态行改 approved / proposal.md 追加「审批 1：通过（日期）」/ bugfix.md 质量门裁决）。
 * 记录是流程状态（归档时删除）；文档行留给归档后的人阅读。
 */
function hkApprove({ agent, rawInput }) {
  const ws = wsRoot(agent);
  if (!readKit(ws)) return err('尚未初始化：请先运行 `/hk init`。');
  const { flags, positional } = parseArgs(rawInput);
  const gate = String(positional[0] ?? '').trim();
  if (!APPROVAL_COMMAND_GATES.has(gate)) {
    return err(
      '用法：/hk approve <gate> --task <任务名> [--note "日期与要点"] [--quote "人的原话"]\n'
      + '- `proposal`：Bootstrap 定稿（把状态行改为 approved）\n'
      + '- `approval-1`：审批 1 通过（追加「审批 1：通过（日期）」并解锁源码区红线）\n'
      + '- `quality-gate`：fix 直通质量门裁决，需加 `--light` 或 `--full`（无默认值）\n'
      + `可用 gate：${[...APPROVAL_COMMAND_GATES].join(' / ')}。`,
    );
  }
  const resolved = resolveTaskArg(ws, flags);
  if (resolved.error) return err(resolved.error);
  const { task, taskDir } = resolved;

  const docName = gate === 'quality-gate' ? 'bugfix.md' : 'proposal.md';
  const docPath = path.join(taskDir, docName);
  if (!fs.existsSync(docPath)) {
    return err(gate === 'quality-gate'
      ? `任务 ${task} 没有 bugfix.md：质量门裁决只服务 fix 直通任务。`
      : `任务 ${task} 没有 proposal.md：/hk approve 只服务全流程任务（fix 直通用 quality-gate）。`);
  }
  const text = fs.readFileSync(docPath, 'utf8');
  const date = new Date().toISOString().slice(0, 10);

  const value = gate === 'quality-gate'
    ? (flags.full === true ? 'FULL' : flags.light === true ? 'LIGHT' : null)
    : 'APPROVED';
  if (!value) return err('质量门裁决需要明确二选一：`--full`（走 CR→TE）或 `--light`（只 Dev+验证）；无默认值。');
  if (!(GATE_VALUES[gate] ?? []).includes(value)) return err(`门禁 ${gate} 不支持判定值 ${value}。`);

  let updated = text;
  if (gate === 'proposal') {
    if (!legacyProposalApproved(text)) {
      updated = text.replace(/^([ \t>]*\*\*状态\*\*[:：][ \t]*)(\S.*)$/m, '$1approved');
      if (updated === text) {
        return err('proposal.md 里找不到「> **状态**：…」行：先用 `/hk doctor --fix` 修复模板缺件，或手工把状态行改为 approved 后重跑。');
      }
    }
  } else if (gate === 'approval-1') {
    const prop = resolveVerdict(ws, task, 'proposal', legacyProposalApproved(text) ? 'APPROVED' : null);
    if (prop.verdict !== 'APPROVED') {
      return err(`审批 1 之前先定稿 proposal：运行 \`/hk approve proposal --task ${task}\`。`);
    }
    if (!legacyApproval1(text)) updated = `${text.trimEnd()}\n\n审批 1：通过（${date}）\n`;
  } else {
    const label = value === 'LIGHT' ? '轻量' : '--full';
    const lineRe = /^[ \t>*-]*(?:\*\*)?(?:质量门|人)?裁决(?:\*\*)?[:：].*$/m;
    if (lineRe.test(text)) updated = text.replace(lineRe, `- 质量门裁决：${label}（${date}，人裁决）`);
    else updated = `${text.trimEnd()}\n\n**人裁决**：${label}（${date}）\n`;
  }

  const joined = (v) => (Array.isArray(v) ? v.join('；') : String(v ?? ''));
  const member = (() => { try { return readMember(ws)?.slug ?? null; } catch { return null; } })();
  const by = member ? `human:${member}` : 'human';
  const existing = lastVerdict(ws, task, gate);
  const alreadyRecorded = existing?.verdict === value;

  if (updated !== text) fs.writeFileSync(docPath, updated, 'utf8');
  if (alreadyRecorded) {
    return ok(`任务 **${task}** 的 ${gate} 已批准过（${existing.at}，${existing.by}）`
      + `${updated !== text ? '；文档里的标记已按记录补齐' : ''}，本次未重复写记录。`);
  }
  let record;
  try {
    record = writeVerdict(ws, task, { gate, verdict: value, by, source: 'human', note: joined(flags.note) });
  } catch (cause) {
    return err(`门禁记录写入失败：${cause.message}（${docName} ${updated !== text ? '已更新' : '未改动'}，修好后重跑本命令即可）。`);
  }
  writeLocalAudit(ws, { task, gate, verdict: value, by, session: agent?.session?.id, quote: joined(flags.quote) });

  const next = gate === 'proposal'
    ? `下一步：\`/hk propose ${task}\`（看板 PENDING 时自动续接引擎也会接力）。`
    : gate === 'approval-1'
      ? `源码区红线已解锁；下一步：\`/hk apply ${task}\`（或等自动续接接力）。`
      : `源码区红线已解锁；下一步把看板 profile 改写为 \`${value === 'FULL' ? 'fix-full' : 'fix-light'}\` 再派 Dev。`;
  return ok([
    `已批准 ${gate}（任务 **${task}**）：`,
    `- 文档：\`${path.relative(ws, docPath)}\` ${updated !== text ? `已更新（${gate === 'proposal' ? '状态行 → approved' : gate === 'approval-1' ? '追加审批 1 行' : `裁决 → ${value === 'LIGHT' ? '轻量' : '--full'}`}）` : '本来就是目标状态，未改动'}`,
    `- 记录：\`${path.relative(ws, verdictFile(ws, task))}\` → ${record.gate} = ${record.verdict}（${record.by}，${record.at}）`,
    record.note ? `- 说明：${record.note}` : '',
    next,
  ].filter(Boolean).join('\n'));
}

/**
 * 统一入口（0.3.0 概念收敛）：/hk init|task|close|doctor。
 * 旧 /hk-* 命令继续作为别名，内部转发到同一 handler。
 */
async function hkUmbrella({ agent, rawInput, ctx }) {
  const text = String(rawInput ?? '').trim();
  const [sub, ...restParts] = text.split(/\s+/).filter(Boolean);
  const rest = restParts.join(' ');
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    return ok([
      '## /hk 入口',
      '',
      '- `/hk init [--assets …]`：初始化 / 修复工作区骨架与资产绑定',
      '- `/hk task <描述> [--file …]...`：立项（可重复引用多个文件/目录）；加 `--fix` 走快速修复',
      '- `/hk close <任务> [--merge|--no-merge] [--dry-run]`：归档并收尾',
      '- `/hk doctor [--fix]`：体检；`--fix` 修复确定性缺件',
      '- `/hk verdict <gate> PASS|BLOCK --task <任务名>`：写门禁判定记录（gate=ready / test-report；人工验收放行用 `--by human:<slug> --note "日期 + 原 BLOCK 原因"`）',
      '- `/hk approve <proposal|approval-1|quality-gate> --task <任务名>`：人工门放行（定稿 / 审批 1 / 质量门裁决 `--light|--full`；同时同步文档里给人看的那一行）',
      '',
      '高级命令仍可用：/hk-setup、/hk-propose、/hk-apply、/hk-archive、/hk-fix、/hk-te、/hk-local、/hk-sync。',
    ].join('\n'));
  }
  if (sub === 'init') return hkInit({ agent, rawInput: rest, ctx });
  if (sub === 'close') return hkArchive({ agent, rawInput: rest, ctx });
  if (sub === 'doctor') return hkDoctor({ agent, rawInput: rest, ctx });
  if (sub === 'verdict') return hkVerdict({ agent, rawInput: rest, ctx });
  if (sub === 'approve') return hkApprove({ agent, rawInput: rest, ctx });
  if (sub === 'task') {
    const tokens = restParts.filter((t) => t !== '--fix');
    const line = tokens.join(' ');
    if (restParts.includes('--fix')) return hkFix({ agent, rawInput: line, ctx });
    return hkNew({ agent, rawInput: line, ctx });
  }
  return err(`未知 /hk 子命令：${sub}。可用：init / task / close / doctor / verdict / approve。`);
}

export function registerCommands(ctx) {
  const defs = [
    { name: 'hk', description: 'Harness Kit 统一入口：init / task / close / doctor / verdict / approve', hint: '[init|task|close|doctor|verdict|approve] …', handler: hkUmbrella },
    { name: 'hk-setup', description: '收集代码仓库并登记 kit.json（--add <url> [--name n] [--path p] [--role r] [--branch b]）', hint: '[--add <git-url> …]', handler: hkSetup },
    { name: 'hk-init', description: '初始化 .harness 骨架/资产仓库绑定/脚本模板物化，并编排子工程文档与 CodeGraph 索引生成（幂等）', hint: '[--assets <url|init|local>] [--branch <分支>]', handler: hkInit },
    { name: 'hk-fix', description: '启动轻量 fix 直通任务：脚手架 + PM 编排剧本', hint: '[任务名] <一句话描述> [--file <文件或目录>]... [--base <仓:分支,…>] [--full|--light] [--auto]', handler: hkFix },
    { name: 'hk-new', description: '启动全流程任务（Bootstrap）：proposal 脚手架 + 需求澄清/profile 判定/定稿编排', hint: '[任务名] <需求描述> [--file <文件或目录>]... [--base <仓:分支,…>] [--auto]', handler: hkNew },
    { name: 'hk-propose', description: '执行 propose 方案阶段（BA→SA→RR→审批1，按 proposal profile）', hint: '[任务名] [--base <仓:分支,…>]', handler: hkPropose },
    { name: 'hk-apply', description: '执行 apply 实施阶段（Dev→CR→TE→审批2；含就绪预检与续接）', hint: '[任务名] [反馈]', handler: hkApply },
    { name: 'hk-archive', description: '归档本轮产物并推送任务分支（默认由人开 MR；--merge 本地合入、--no-merge 只归档文档；--finish 完成资产推送/工作树解绑/门禁）', hint: '<任务名> [--finish|--merge|--no-merge]', handler: hkArchive },
    { name: 'hk-te', description: 'TE 环境串行租约（测试环境全局唯一）：acquire 授权/排队、release 释放/退队、status 查看', hint: '[acquire|release <任务名> | status]', handler: hkTe },
    { name: 'hk-local', description: '本机开发配置发现/确认：首次确认后新工作区自动补齐', hint: '[scan|status|approve all|path... | skip path... | mode copy|symlink | apply] [--repo <仓库>]', handler: hkLocal },
    { name: 'hk-sync', description: '资产仓库 git 同步：自动提交 → pull --rebase → 纯追加文件自动三路合并 → push（其余冲突中止回滚转人工；--allow-deletions 放行批量删除）', hint: '[--allow-deletions]', handler: hkSync },
    { name: 'hk-doctor', description: '检查 harness 工作区健康度（kit/角色/红线/流程）；--fix 修复确定性缺件', hint: '[--fix]', handler: hkDoctor },
  ];
  for (const def of defs) {
    ctx.commands.register({
      name: def.name,
      description: def.description,
      ...(def.hint ? { input: { hint: def.hint } } : {}),
      handler: ({ agent, rawInput }) => def.handler({ agent, rawInput, ctx }),
    });
  }
}
