// 工作区初始化/子工程登记的确定性内核：/hk-setup 与 /hk-init 的文件与 git 操作层。
// 供 commands.js（CLI）与 panel.js（面板 HTTP 端点）共用；steer 编排留在 commands.js。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runGit } from './exec.js';
import { readKit, writeKit, defaultKit, harnessDir, packDir, kitPath, migrateLegacyLocalState } from './paths.js';
import { currentPluginVersion } from './update.js';

export function guessRole(name) {
  if (/front|web|ui|next|react|vue|angular|svelte/i.test(name)) return 'frontend';
  if (/app|android|ios|mobile/i.test(name)) return 'mobile';
  return 'backend';
}

export function boardTemplate() {
  return [
    '# 任务看板',
    '',
    '> **状态机**：PENDING → IN_PROGRESS → AWAITING_ARCHIVE → DONE →（重开轮次）→ PENDING',
    '> **Apply 子步骤**：Dev → CR → TE（记录在「Apply进度」列）',
    '> **重开轮次**：已归档（DONE）任务因 bugfix/新需求重开时，`/hk-apply` 将状态 `DONE → PENDING` 并标注 `R<N+1>`；归档为增量',
    '> **续接机制**：任何人读看板 + deliverables 即可接手继续',
    '',
    '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |',
    '|--------|------|---------|-----------|------|---------|----------|',
    '',
    '> **写入纪律**：禁止直接编辑看板文件，一律 `python3 .harness/scripts/update_board.py <任务> [--status …] [--apply …] [--branch …] [--hint …]`；已设置成员名时写入 `tasks/<成员>/board.md`，未设置时写本遗留看板。',
    '> 列格式契约（脚本强校验）：状态=枚举；Profile=`standard/quick/bugfix/fix/fix-full/fix-light/refactor`（bugfix=全流程；fix 直通三态：',
    '> full 走 CR→TE、light 跳过 CR/TE 标 `—`、裸 `fix`=裁决未定过渡态（裁决后 PM 改写为 fix-full/fix-light）；未定档 `—`）；',
    '> Apply进度=`—｜已归档｜R<n>：阶段链`——链必须完整等于该 profile 固定流程（standard/quick/bugfix：`propose 审批1 Dev CR TE 审批2 验证`；',
    '> refactor 前置 `影响面`；fix 直通：`质量门 Dev CR TE 验证`），每阶段后缀 `✅完成 ▶当前(至多一个) …待做 ⛔阻塞 —跳过`，缺省阶段不许省略；',
    '> **顺序约束**：`▶` 之前必须全部 `✅` 或 `—`（面板会检测越序并在「需要你」提醒），⛔ 阻塞需人工裁决后改写；',
    '> 续接提示 ≤300 字符一句话「卡在X，下一步Y」，依赖前缀 `[等 任务名]`，禁 `|`/换行；上次活动由写入方自动打分钟级时间戳。',
    '',
  ].join('\n');
}

// ------------------------------------------------- 运行时脚本对齐（按插件版本，升级后一次）
// `.harness/scripts` 是「插件管理」的运行时（契约：勿手改、勿提交，`/hk-init` 每次刷新覆盖）。
// 不刷新时旧脚本会按旧约定写文件：`update_board.py` 还是成员分片之前的版本时，PM 写看板会落进
// 遗留 `tasks/board.md`，与内核写的成员分片撞成「看板重复归属」。
// 但每次入口都做全量比对没必要——脚本只因「插件版本变化」或「文件缺失/被手改」漂移。所以：
//   `.harness/local/packfiles.json` 记下最近一次对齐的插件版本与写入内容的哈希：
//   版本一致  → 只补缺失文件（几次 existsSync），不做内容比对；
//   版本变化 / 无记录 / --force → 全量对齐一次：有差异先把旧文件备份到 `local/backup/` 再覆盖，
//   哈希对不上（本地改过）的保留、交给人决定。
const PACK_INDEX = 'packfiles.json';

let cachedPackVersion;
/** 当前插件版本（读一次 package.json 并缓存）；null = 读不到，退回每次都对齐。 */
function packVersion() {
  if (cachedPackVersion === undefined) {
    try { cachedPackVersion = currentPluginVersion(); } catch { cachedPackVersion = null; }
  }
  return cachedPackVersion;
}

function packIndexPath(hd) {
  return path.join(hd, 'local', PACK_INDEX);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 上次对齐记录 `{ version, files }`；无记录返回 null（视为老工作区/首次）。 */
function readPackIndex(hd) {
  try {
    const raw = JSON.parse(fs.readFileSync(packIndexPath(hd), 'utf8'));
    if (raw && typeof raw === 'object' && raw.files && typeof raw.files === 'object') return raw;
  } catch { /* 缺失或损坏都按首次处理 */ }
  return null;
}

function writePackIndex(hd, files, version, templatesSig = null) {
  const file = packIndexPath(hd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = { version: version ?? null, templates: { sig: templatesSig ?? null }, files };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/** 递归列出目录下文件（相对路径，排序稳定）。 */
const GITIGNORE_LINES = {
  'scripts/': '# pack 管理运行时（/hk-init 每次刷新，勿手改、勿提交）',
  'templates/': '# 旧模板副本（模板已内置在插件里，勿提交；定制放 template-overrides/）',
};

/** 资产仓库 .gitignore 补齐生成物排除（scripts/ 运行时、templates/ 视图）；返回新增的条目。 */
export function ensureHarnessGitignore(hd) {
  const giPath = path.join(hd, '.gitignore');
  if (!fs.existsSync(giPath)) return [];
  const lines = fs.readFileSync(giPath, 'utf8').split('\n').map((l) => l.trim());
  const added = [];
  for (const [entry, comment] of Object.entries(GITIGNORE_LINES)) {
    if (lines.includes(entry)) continue;
    try {
      fs.appendFileSync(giPath, `${comment}\n${entry}\n`, 'utf8');
      added.push(entry);
    } catch { /* 只读盘等：不阻断，doctor 会提示 */ }
  }
  return added;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(abs, base));
    else out.push(path.relative(base, abs));
  }
  return out.sort();
}

function backupStamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

/** 全量对齐 pack 管理的运行时脚本；返回 {added, updated, kept, backupDir}（路径相对工作区）。 */
export function syncPackScripts(ws, kit = readKit(ws), { version = packVersion() } = {}) {
  const out = { added: [], updated: [], kept: [], backupDir: null };
  if (!kit) return out;
  const hd = harnessDir(ws);
  const src = path.join(packDir(kit), 'assets', 'scripts');
  if (!fs.existsSync(src)) return out;
  const index = readPackIndex(hd);
  const next = { ...(index?.files ?? {}) };
  let backup = null;
  for (const rel of listFiles(src)) {
    const key = `scripts/${rel}`;
    const packText = fs.readFileSync(path.join(src, rel), 'utf8');
    const packHash = sha256(packText);
    const dst = path.join(hd, 'scripts', rel);
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, packText, 'utf8');
      out.added.push(key);
      next[key] = packHash;
      continue;
    }
    const text = fs.readFileSync(dst, 'utf8');
    if (text === packText) { next[key] = packHash; continue; }
    // 有差异：只覆盖「确定是我们写的」文件；本地改过的保留并上报，交给人决定
    const ours = index === null || index.files[key] === sha256(text);
    if (!ours) { out.kept.push(key); continue; }
    if (!backup) {
      backup = path.join(hd, 'local', 'backup', `scripts-${backupStamp()}`);
      out.backupDir = path.relative(ws, backup);
    }
    const copy = path.join(backup, rel);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text, 'utf8');
    fs.writeFileSync(dst, packText, 'utf8');
    out.updated.push(key);
    next[key] = packHash;
  }
  // 记录版本：下次同版本入口只补缺失，不再全量比对
  writePackIndex(hd, next, version, index?.templates?.sig ?? null);
  return out;
}

/** 同版本快路径：只补缺失的脚本文件（不比对内容、不写备份）。 */
function fillMissingScripts(ws, kit, index) {
  const out = { added: [], updated: [], kept: [], backupDir: null };
  const hd = harnessDir(ws);
  const src = path.join(packDir(kit), 'assets', 'scripts');
  if (!fs.existsSync(src)) return out;
  const next = { ...(index?.files ?? {}) };
  let dirty = false;
  for (const rel of listFiles(src)) {
    const key = `scripts/${rel}`;
    const dst = path.join(hd, 'scripts', rel);
    if (fs.existsSync(dst)) continue;
    const text = fs.readFileSync(path.join(src, rel), 'utf8');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, text, 'utf8');
    out.added.push(key);
    next[key] = sha256(text);
    dirty = true;
  }
  if (dirty) writePackIndex(hd, next, index?.version ?? packVersion(), index?.templates?.sig ?? null);
  return out;
}

/** 只读体检：脚本是否落后于插件（doctor/面板用）。缺件与「插件所有但内容旧」都算落后。 */
export function packScriptDrift(ws) {
  const out = { total: 0, stale: [], local: [] };
  const kit = readKit(ws);
  if (!kit) return out;
  const hd = harnessDir(ws);
  const src = path.join(packDir(kit), 'assets', 'scripts');
  if (!fs.existsSync(src)) return out;
  const index = readPackIndex(hd);
  for (const rel of listFiles(src)) {
    out.total += 1;
    const key = `scripts/${rel}`;
    const packText = fs.readFileSync(path.join(src, rel), 'utf8');
    const dst = path.join(hd, 'scripts', rel);
    if (!fs.existsSync(dst)) { out.stale.push(rel); continue; }
    const text = fs.readFileSync(dst, 'utf8');
    if (text === packText) continue;
    if (index === null || index.files[key] === sha256(text)) out.stale.push(rel);
    else out.local.push(rel);
  }
  return out;
}

// --------------------------------------------------------- 模板：内置为准 + 可选覆写
// 模板是插件的发布物，**不进工作区**（不再物化 `.harness/templates/`）。
//   - 默认根：`<pack>/assets/templates`（随插件升级自动更新）
//   - 覆写根：`.harness/template-overrides/`（默认不存在；用户明确要改模板、方案确认后才创建，同名文件优先）
// 取数统一走 `.harness/scripts/template.py <rel>`（读同一份根记录）；agent 不拼路径、不拷贝模板。
// 旧工作区遗留的物化副本只在 `/hk-init`、`/hk-doctor --fix` 时备份到 local/backup/ 后清理。
export const TEMPLATE_OVERRIDES = 'template-overrides';

export function overridesDir(ws) {
  return path.join(harnessDir(ws), TEMPLATE_OVERRIDES);
}

/** 模板根：内置（插件）+ 覆写（工作区，可能不存在）。 */
export function templateRoots(ws, kit = readKit(ws)) {
  if (!kit) return { templates: null, overrides: overridesDir(ws) };
  return { templates: path.join(packDir(kit), 'assets', 'templates'), overrides: overridesDir(ws) };
}

/** 写根记录 `.harness/local/template-roots.json`（`template.py` / `harness_init.py` 读它找模板）。 */
export function syncTemplateRoots(ws, kit = readKit(ws)) {
  if (!kit) return null;
  const roots = templateRoots(ws, kit);
  const file = path.join(harnessDir(ws), 'local', 'template-roots.json');
  const payload = `${JSON.stringify(roots, null, 2)}\n`;
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== payload) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, payload, 'utf8');
    }
  } catch { /* 只读盘等：不阻断，doctor 会提示 */ }
  return roots;
}

/** 遗留的物化模板（`.harness/templates/` 下的文件，相对路径）。 */
export function materializedTemplates(ws) {
  const dir = path.join(harnessDir(ws), 'templates');
  if (!fs.existsSync(dir)) return [];
  try { return listFiles(dir); } catch { return []; }
}

/** 清理遗留物化副本：备份到 `local/backup/templates-<ts>/` 后删除（/hk-init、/hk-doctor --fix 调用）。 */
export function cleanupMaterializedTemplates(ws) {
  const dir = path.join(harnessDir(ws), 'templates');
  const files = materializedTemplates(ws);
  if (files.length === 0) {
    if (fs.existsSync(dir)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    return { removed: 0, backupDir: null };
  }
  const backup = path.join(harnessDir(ws), 'local', 'backup', `templates-${backupStamp()}`);
  for (const rel of files) {
    const dst = path.join(backup, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(dir, rel), dst);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { removed: files.length, backupDir: path.relative(ws, backup) };
}

/** 模板目录是否有根模板（内置或覆写）——kit.sources[].template 覆盖是否有效。 */
export function templateDirReady(ws, kit, dir) {
  if (!kit) return false;
  const roots = [overridesDir(ws), path.join(packDir(kit), 'assets', 'templates')];
  const names = ['root-AGENTS.tmpl', 'root-CLAUDE.tmpl'];
  return roots.some((root) => names.some((name) => fs.existsSync(path.join(root, dir, name))));
}

/** 模板根记录是否可用（缺失/指向失效 = 检测会回落 generic）。 */
export function templateRootsOk(ws, kit = readKit(ws)) {
  if (!kit) return false;
  let recorded = null;
  try {
    recorded = JSON.parse(fs.readFileSync(path.join(harnessDir(ws), 'local', 'template-roots.json'), 'utf8'));
  } catch { return false; }
  const roots = templateRoots(ws, kit);
  return !!recorded?.templates && recorded.templates === roots.templates && fs.existsSync(roots.templates);
}

/** 生效中的项目覆写（`template-overrides/` 下的文件）。 */
export function templateOverrides(ws) {
  const dir = overridesDir(ws);
  if (!fs.existsSync(dir)) return [];
  return listFiles(dir).filter((rel) => rel !== 'README.md');
}

/** 升级兼容（唯一入口）：按插件版本对齐 `.harness/scripts`（模板不物化，只写根记录）。
 *  同版本 → 只补缺失文件（快路径）；版本变化 / 无记录 / force → 全量对齐一次。 */
export function ensurePackFiles(ws, { force = false } = {}) {
  const kit = readKit(ws);
  if (!kit) return { added: [], updated: [], kept: [], backupDir: null, aligned: false };
  const hd = harnessDir(ws);
  const version = packVersion();
  const index = readPackIndex(hd);
  const aligned = force || !version || !index || index.version !== version;
  const synced = aligned ? syncPackScripts(ws, kit, { version }) : fillMissingScripts(ws, kit, index);
  syncTemplateRoots(ws, kit); // template.py / harness_init.py 靠它找内置模板
  ensureHarnessGitignore(hd);
  return { ...synced, aligned };
}

/** Recursively copy pack files. Default never overwrites; managed=true refreshes differing files (pack 管理运行时). */
export function copyNew(srcDir, dstDir, managed = false) {
  let added = 0;
  let existed = 0;
  let updated = 0;
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, e.name);
    const dst = path.join(dstDir, e.name);
    if (e.isDirectory()) {
      const r = copyNew(src, dst, managed);
      added += r.added;
      existed += r.existed;
      updated += r.updated;
    } else if (fs.existsSync(dst)) {
      if (managed && fs.readFileSync(src, 'utf8') !== fs.readFileSync(dst, 'utf8')) {
        fs.copyFileSync(src, dst);
        updated += 1;
      } else existed += 1;
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      added += 1;
    }
  }
  return { added, existed, updated };
}

const SOURCES_BEGIN = '<!-- hk:sources:begin -->';
const SOURCES_END = '<!-- hk:sources:end -->';

function mdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** 根 AGENTS.md 的子工程表：唯一由 kit.sources 生成，禁止手写行。 */
function sourcesBlock(kit) {
  const rows = (kit?.sources ?? [])
    .map((s) => `| ${mdCell(s.name)} | \`${mdCell(s.path)}\` | ${mdCell(s.role)} | ${mdCell(s.branch)} |`)
    .join('\n');
  return [
    SOURCES_BEGIN,
    '| 名称 | 路径 | 角色 | 分支 |',
    '|---|---|---|---|',
    rows || '| （待 /hk-setup 登记） | | | |',
    SOURCES_END,
  ].join('\n');
}

function migrateLegacySourceMap(text) {
  // 只迁移 Harness Kit 旧版生成的根文件：首行精确匹配 + 有「子工程地图」表。
  // 手工维护的 AGENTS（首行不同）绝不猜测、不改写。
  if (!text.startsWith('# 项目指南（Harness Kit 生成）')) return null;
  const lines = text.split('\n');
  const heading = lines.findIndex((l) => l.trim() === '## 子工程地图');
  if (heading < 0) return null;
  let start = -1;
  let end = -1;
  for (let i = heading + 1; i < lines.length; i++) {
    if (lines[i].startsWith('|')) {
      if (start < 0) start = i;
      end = i;
    } else if (start >= 0) {
      break;
    }
  }
  if (start < 0 || end < start) return null;
  lines.splice(end + 1, 0, SOURCES_END);
  lines.splice(start, 0, SOURCES_BEGIN);
  return lines.join('\n');
}

/** 新工作区的完整根 AGENTS.md（只有 runInit 创建；syncRootAgents 不创建半成品）。 */
function rootAgentsTemplate(kit) {
  return [
    '# 项目指南（Harness Kit 生成）',
    '',
    '本工作区由 Harness Kit 管理：多子工程协作、需求/设计/交付物与经验记忆全部沉淀在 `.harness/`。深入任何子工程前先查下表资源，不要凭猜测行动。',
    '',
    '## 子工程地图',
    '',
    sourcesBlock(kit),
    '',
    '## 工作区资源（.harness/）',
    '',
    '| 资源 | 位置 | 说明 |',
    '|---|---|---|',
    '| 协作契约 | `.harness/kit.json` | pack、资产仓库绑定、子工程清单 |',
    '| 系统能力索引 | `.harness/specs/_index.md` | 已有需求能力（Source of Truth） |',
    '| 架构总览 | `.harness/codebase-guide/overview.md` | 技术栈、目录结构、子工程关系 |',
    '| 知识路由 | `.harness/codebase-guide/index.md` | L1/L2/L3 三层知识模型与角色路由 |',
    '| 任务看板 | `.harness/tasks/board.md` + `.harness/tasks/<成员>/board.md` | 当前任务与质量门状态（成员分片，面板聚合展示） |',
    '| 经验记忆 | `.harness/memory/index.md` | 历史坑与流程优化条目 |',
    '| 编码底线 | `.harness/rules/code-standards.md` | 跨端编码红线 |',
    '| 交付物 | `.harness/deliverables/<任务>/` | 提案、需求、设计、测试报告 |',
    '',
    '## 构建与运行',
    '',
    '各子工程的编译/启动/测试命令以其自身 `<子工程>/.harness/build.json` 为唯一权威来源，本文件不重复登记。',
    '统一执行入口（自动解析运行时环境）：`python3 .harness/scripts/harness.py run-field <子工程> compile|start|stop|test`。',
    'Windows 本机若没有 `python3`，改用 `python` 或 `py -3`。',
    '',
    '## 红线',
    '',
    '- 规划阶段（质量门未裁决）禁止修改 services/ 下子工程与 e2e/ 源码。',
    '- 范围/口径/验收模糊时必须向人反问，禁止 AI 自行补全。',
    '',
  ].join('\n');
}

/**
 * 同步根 AGENTS.md 的子工程地图标记块。
 * - 只改 `<!-- hk:sources:begin/end -->` 之间；块外内容（人工补充）原样保留；
 * - 老文件没有标记 → 不改写，返回 unmarked，由调用方 warning；
 * - 有 CLAUDE.md 无 AGENTS.md → 不创建，返回 legacy；
 * - create 仅 runInit 使用；addSource 等只更新已有文件，避免生成半成品。
 */
export function syncRootAgents(ws, kit = null, { create = false } = {}) {
  const k = kit ?? readKit(ws) ?? defaultKit();
  const agents = path.join(ws, 'AGENTS.md');
  const claude = path.join(ws, 'CLAUDE.md');
  if (!fs.existsSync(agents)) {
    if (fs.existsSync(claude)) return { updated: false, reason: 'legacy' };
    if (!create) return { updated: false, reason: 'missing' };
    fs.writeFileSync(agents, rootAgentsTemplate(k), 'utf8');
    return { updated: true, created: true, reason: 'created' };
  }
  const text = fs.readFileSync(agents, 'utf8');
  const begin = text.indexOf(SOURCES_BEGIN);
  const end = text.indexOf(SOURCES_END);
  if (begin < 0 || end < 0 || end < begin) {
    const migrated = migrateLegacySourceMap(text);
    if (migrated) {
      fs.writeFileSync(agents, migrated, 'utf8');
      const again = syncRootAgents(ws, k, { create: false });
      return { ...again, updated: true, migrated: true, reason: 'migrated' };
    }
    return { updated: false, reason: 'unmarked' };
  }
  const next = text.slice(0, begin) + sourcesBlock(k) + text.slice(end + SOURCES_END.length);
  if (next === text) return { updated: false, reason: 'unchanged' };
  fs.writeFileSync(agents, next, 'utf8');
  return { updated: true, created: false, reason: 'updated' };
}

/**
 * 登记/克隆一个代码仓库（/hk-setup --add 的确定性层）。
 * @returns {Promise<{ok:true, lines:string[], source:object}|{ok:false, error:string}>}
 */
export async function addSource(ws, { url, name, path: relPath, role, branch } = {}, { strictPath = false } = {}) {
  const kit = readKit(ws) ?? defaultKit();
  name = name ?? path.basename(url).replace(/\.git$/, '');
  const explicitRole = role; // 只有显式指定的 role 才触发语义目录名；自动推断保持仓名目录（CLI 行为不变）
  role = role ?? guessRole(name);
  // path 派生（2026-11-17 定）：显式 role 在已登记 sources 中唯一 → services/<role>（语义布局，
  // 与 iot-harness 手工约定一致）；role 空/重名/跨端 → 回落 services/<仓名>。
  // 显式传入的 path 永远优先；path 与 name 一样是"克隆后难改"字段，默认值在登记时定好。
  relPath = relPath ?? (explicitRole && !kit.sources.some((s) => s.role === explicitRole)
    ? `services/${explicitRole}`
    : `services/${name}`);
  const lines = [];

  // 已登记判定（2026-11-17 修复）：只看 kit.json 不够——团队资产仓库的 kit.json 自带
  // sources 登记（如 services/sie-iiot），克隆 .harness 后本地目录并不存在；此时必须补 clone，
  // 否则"初始化完成"但 services/ 空的假象。判定 = 登记 && 目录实际存在。
  const existing = kit.sources.find((s) => s.name === name || s.path === relPath);
  if (existing) {
    const existingAbs = path.join(ws, existing.path);
    const okExisting = fs.existsSync(existingAbs)
      && (await runGit(['rev-parse', '--git-dir'], { cwd: existingAbs })).code === 0;
    if (okExisting) {
      return { ok: false, code: 'already-present', error: `仓库 ${name}（${existing.path}）已登记且目录存在，无需重复添加。` };
    }
    if (fs.existsSync(existingAbs)) {
      // 目录存在但不是 git 仓库：既不能 clone（目标已被占用），也不该再 push 一条重复登记。
      // 明确要求先清理，避免 kit.sources 出现同名同路径的两条记录。
      return { ok: false, code: 'already-present', error: `路径 ${existing.path} 已登记但不是 git 仓库；如需重新登记请先清理该目录，当前未重复写入。` };
    }
    // 已登记但本地无代码（资产仓库带来的登记）→ 沿用其登记坐标补 clone
    relPath = existing.path;
    name = existing.name;
    role = existing.role ?? role;
    lines.push(`登记已在资产仓库存在（${existing.path}），本地无代码 → 补 clone。`);
  }

  // 补 clone 时优先沿用资产仓库已登记的分支；显式传入的分支永远优先。
  // 修复：分支为空时之前不带 --branch，克隆默认分支后又按 existing.branch 登记，导致登记分支与实际 checkout 不一致。
  const requestedBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : null;
  const cloneBranch = requestedBranch ?? existing?.branch ?? null;

  const abs = path.join(ws, relPath);
  let targetExisted = fs.existsSync(abs);
  const cloneOpts = {
    cwd: ws,
    timeoutMs: 600_000,
    // Windows 的 Git Credential Manager 可能弹出一个被 DSH 挡住的窗口，让 clone 悬挂十几分钟。
    // 这里禁用交互式凭据提示，凭据缺失时快速失败并返回可读错误。
    env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  };
  const cleanupFailedClone = () => {
    if (targetExisted) return;
    try { fs.rmSync(abs, { recursive: true, force: true }); } catch { /* 进程可能仍占用，留给人工处理 */ }
  };
  if (fs.existsSync(abs)) {
    const isRepo = (await runGit(['rev-parse', '--git-dir'], { cwd: abs })).code === 0;
    if (isRepo) {
      lines.push(`路径 \`${relPath}\` 已存在且是 git 仓库，跳过 clone，直接登记。`);
    } else if (fs.readdirSync(abs).length === 0) {
      // 空目录（上次中断残留）→ 清掉重 clone
      fs.rmdirSync(abs);
      targetExisted = false;
      lines.push(`路径 \`${relPath}\` 是空目录（中断残留），已清理并重新 clone。`);
      const r = await runGit(['clone', ...(cloneBranch ? ['--branch', cloneBranch] : []), url, relPath], cloneOpts);
      if (r.code !== 0) {
        cleanupFailedClone();
        return { ok: false, error: `git clone 失败（exit ${r.code}）：\n${r.stderr || r.stdout}` };
      }
    } else if (strictPath) {
      return {
        ok: false,
        error: `路径 \`${relPath}\` 已存在但不是 git 仓库，可能是上次 clone 中断的残留。请先删除或移走该目录后重试；不要在这种目录上继续登记。`,
      };
    } else {
      // 非 git 的已有目录：按既有约定直接登记（不 clone），但要提示（可能是本地代码/中断残留）
      lines.push(`路径 \`${relPath}\` 已存在但不是 git 仓库，跳过 clone 直接登记（如需克隆请先清理该目录）。`);
    }
  } else {
    lines.push(`执行：git clone ${cloneBranch ? `--branch ${cloneBranch} ` : ''}${url} ${relPath}`);
    const r = await runGit(['clone', ...(cloneBranch ? ['--branch', cloneBranch] : []), url, relPath], cloneOpts);
    if (r.code !== 0) {
      cleanupFailedClone();
      return { ok: false, error: `git clone 失败（exit ${r.code}）：\n${r.stderr || r.stdout}` };
    }
    lines.push('clone 完成。');
  }

  let resolvedBranch = cloneBranch;
  if (!resolvedBranch) {
    const b = await runGit(['branch', '--show-current'], { cwd: abs });
    resolvedBranch = b.code === 0 && b.stdout.trim() ? b.stdout.trim() : 'master';
  }
  if (existing) {
    // 补 clone 场景：刷新登记（url/role/branch 以本次为准，path/name 沿用资产登记）
    existing.url = url;
    existing.role = role;
    existing.roleSource = explicitRole ? 'explicit' : 'guess';
    existing.branch = resolvedBranch;
  } else {
    kit.sources.push({ name, url, path: relPath, role, roleSource: explicitRole ? 'explicit' : 'guess', branch: resolvedBranch });
  }
  writeKit(ws, kit);
  const agentsSync = syncRootAgents(ws, kit);
  if (agentsSync.updated) lines.push('根 AGENTS.md 子工程地图已更新。');
  else if (agentsSync.reason === 'unmarked') lines.push('根 AGENTS.md 无子工程地图标记，未自动更新（保留人工内容）。');
  lines.push(`已登记 **${name}** → \`${relPath}\`（role: ${role}, branch: ${resolvedBranch}），写入 .harness/kit.json。`);
  return { ok: true, lines, source: { name, path: relPath, role, branch: resolvedBranch } };
}

function normalizeGitUrl(value) {
  let s = String(value ?? '').trim().replace(/\/+$/, '');
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  s = s.replace(/^[^@/]+@/, '');
  s = s.replace(/^([^/:]+):(?![0-9])/, '$1/');
  return s.replace(/\/+/g, '/').replace(/\.git$/i, '').replace(/\/+$/, '');
}

function redactGitUrl(value) {
  return String(value ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/ig, '$1***@');
}

function sameGitUrl(a, b) {
  return normalizeGitUrl(a) === normalizeGitUrl(b);
}

async function readRepoState(abs) {
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: abs, timeoutMs: 10_000 });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { ok: false, error: (inside.stderr || inside.stdout || '不是 git 仓库').trim() };
  }
  const [branch, remote, status, top] = await Promise.all([
    runGit(['branch', '--show-current'], { cwd: abs, timeoutMs: 10_000 }),
    runGit(['remote', 'get-url', 'origin'], { cwd: abs, timeoutMs: 10_000 }),
    runGit(['status', '--porcelain'], { cwd: abs, timeoutMs: 15_000 }),
    runGit(['rev-parse', '--show-toplevel'], { cwd: abs, timeoutMs: 10_000 }),
  ]);
  return {
    ok: true,
    branch: branch.code === 0 ? branch.stdout.trim() : '',
    remote: remote.code === 0 ? remote.stdout.trim() : '',
    remoteError: remote.code === 0 ? '' : (remote.stderr || remote.stdout || '').trim(),
    dirty: status.code === 0 ? status.stdout.split('\n').filter(Boolean) : [],
    statusError: status.code === 0 ? '' : (status.stderr || status.stdout || '').trim(),
    top: top.code === 0 ? top.stdout.trim() : '',
  };
}

function addBranchCheck(add, scope, state, expected) {
  if (!state.branch) {
    add('fail', scope, '当前是 detached HEAD，没有可用分支');
    return;
  }
  if (expected && state.branch !== expected) {
    add('fail', scope, `当前分支 ${state.branch}，登记基线 ${expected}`);
    return;
  }
  add('ok', scope, `分支 ${state.branch}`);
}

function addRemoteCheck(add, scope, state, expected) {
  if (!expected) {
    add('ok', scope, '未登记远端（本地目录）');
    return;
  }
  if (!state.remote) {
    add('fail', scope, `未配置 origin（期望 ${redactGitUrl(expected)}）${state.remoteError ? `：${state.remoteError}` : ''}`);
    return;
  }
  if (!sameGitUrl(state.remote, expected)) {
    add('fail', scope, `origin 与登记不一致：实际 ${redactGitUrl(state.remote)}，登记 ${redactGitUrl(expected)}`);
    return;
  }
  add('ok', scope, `origin ${redactGitUrl(state.remote)}`);
}

function addDirtyCheck(add, scope, state) {
  if (state.statusError) {
    add('warn', scope, `无法读取 git 状态：${state.statusError}`);
    return;
  }
  if (state.dirty.length === 0) {
    add('ok', scope, '工作区干净');
    return;
  }
  const sample = state.dirty.slice(0, 3).map((line) => line.trim()).join('、');
  add('warn', scope, `有 ${state.dirty.length} 个未提交变更（${sample}${state.dirty.length > 3 ? ' 等' : ''}）`);
}

/**
 * 初始化后的自动验收：直接核对资产仓库和子工程的实际 git 远端、分支、脏状态。
 * 只读，不改任何 ref；不要求用户手工执行 git 命令。
 * @returns {Promise<{ok:boolean, checks:Array<{level:'ok'|'warn'|'fail', scope:string, text:string}>, failures:number, warnings:number, summary:string}>}
 */
export async function verifyWorkspace(ws, { kit: providedKit } = {}) {
  const checks = [];
  const add = (level, scope, text) => checks.push({ level, scope, text });
  const finish = () => {
    const failures = checks.filter((c) => c.level === 'fail').length;
    const warnings = checks.filter((c) => c.level === 'warn').length;
    const summary = failures > 0
      ? `❌ ${failures} 项未通过${warnings > 0 ? `，${warnings} 项提醒` : ''}`
      : warnings > 0
        ? `⚠️ 通过，${warnings} 项提醒`
        : '✅ 通过';
    return { ok: failures === 0, checks, failures, warnings, summary };
  };

  let kit = providedKit;
  if (kit === undefined) {
    try {
      kit = readKit(ws);
    } catch (cause) {
      add('fail', '工作区', `.harness/kit.json 解析失败：${cause.message}`);
      return finish();
    }
  }
  if (!kit) {
    add('fail', '工作区', '.harness/kit.json 不存在或不可解析');
    return finish();
  }

  const hd = harnessDir(ws);
  const hdGit = path.join(hd, '.git');
  const assets = kit.assets ?? {};
  if (fs.existsSync(hdGit)) {
    add('ok', '资产仓库', `独立 git 仓库：\`${path.relative(ws, hd) || '.harness'}\``);
    const state = await readRepoState(hd);
    if (!state.ok) {
      add('fail', '资产仓库', `无法读取 git 状态：${state.error}`);
    } else {
      addBranchCheck(add, '资产仓库', state, assets.branch);
      addRemoteCheck(add, '资产仓库', state, assets.url);
      addDirtyCheck(add, '资产仓库', state);
    }
    if (assets.mode === 'local') {
      add('warn', '资产仓库', 'kit.json 记录为本地模式，但 .harness 已是 git 仓库；请确认是否应改为 clone/init');
    }
  } else {
    const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: ws, timeoutMs: 10_000 });
    const root = top.code === 0 ? top.stdout.trim() : '';
    if (root) {
      add('ok', '资产仓库', `embedded：随工作区根仓库 \`${root}\` 管理（/hk-sync 不适用）`);
      const state = await readRepoState(root);
      if (!state.ok) {
        add('fail', '资产仓库', `无法读取根仓库状态：${state.error}`);
      } else {
        addBranchCheck(add, '资产仓库', state, null);
        addDirtyCheck(add, '资产仓库', state);
      }
      if (assets.mode === 'clone' || assets.mode === 'init') {
        add('fail', '资产仓库', `kit.json 记录为 ${assets.mode}，但 .harness 没有独立 .git`);
      }
    } else {
      add('ok', '资产仓库', '本地模式（未绑 git；资产不会自动共享）');
      if (assets.mode === 'clone' || assets.mode === 'init') {
        add('fail', '资产仓库', `kit.json 记录为 ${assets.mode}，但 .harness 不是 git 仓库`);
      }
    }
  }

  const sources = Array.isArray(kit.sources) ? kit.sources : [];
  if (sources.length === 0) {
    add('warn', '子工程', '尚未登记任何代码仓库');
  }
  for (const s of sources) {
    const scope = `子工程 ${s.name || s.path || '?'}`;
    if (!s.path) {
      add('fail', scope, 'kit.json 缺少 path');
      continue;
    }
    const abs = path.join(ws, s.path);
    if (!fs.existsSync(abs)) {
      add('fail', scope, `路径不存在：${s.path}`);
      continue;
    }
    const state = await readRepoState(abs);
    if (!state.ok) {
      add('fail', scope, `${s.path} 不是可用的 git 仓库：${state.error}`);
      continue;
    }
    add('ok', scope, `路径 ${s.path}`);
    addBranchCheck(add, scope, state, s.branch);
    addRemoteCheck(add, scope, state, s.url);
    if (state.top && path.resolve(state.top) !== path.resolve(abs)) {
      add('warn', scope, `路径是仓库子目录（仓库根 ${state.top}），任务 worktree 可能不在预期位置`);
    }
    addDirtyCheck(add, scope, state);
  }

  return finish();
}

/**
 * 初始化 .harness 骨架/资产仓库绑定/脚本模板物化（/hk-init 的确定性层，幂等）。
 * @param {string} ws 工作区绝对路径
 * @param {{assets?: string, branch?: string, sources?: Array<object>}} opts
 *   assets 取值与 CLI 一致：'<git-url>' | 'init' | 'local' | undefined（省略=保持现状探测）；
 *   sources 为面板初始化向导登记的代码仓库（等价于逐个 /hk-setup --add，骨架物化后执行）。
 * @returns {Promise<{ok:true, created, kept, scanned, warnings, assetsBinding, attachPending, attachPushed, kit, sourceReports, verification}|{ok:false, error:string}>}
 */
export async function runInit(ws, { assets, branch, sources = [], onProgress } = {}) {
  const hd = harnessDir(ws);
  const created = [];
  const kept = [];
  // 进度上报（面板初始化向导的"当前动作"动态提示；错误容忍，不影响初始化本身）
  const progress = (stage, detail = '') => {
    try { onProgress?.({ stage, detail }); } catch { /* 忽略 */ }
  };
  progress('骨架物化', '准备 .harness 资产与脚本');

  // 0. assets repo binding — clone must happen BEFORE the skeleton exists
  // (git clone requires an empty/missing target dir). Three cases (§7.2):
  //   --assets <url>  → clone the team assets repo as .harness/
  //   --assets init   → git init + first commit (after skeleton)
  //   --assets local / omitted → local mode, no git binding
  let assetsBinding = null;
  let attachPending = false; // 已有资产接管空远端：待骨架/物化完成后统一 commit+push
  if (assets && assets !== 'init' && assets !== 'local') {
    const url = assets;
    progress('资产仓库', `检查/克隆 ${url}`);
    if (fs.existsSync(hd) && fs.readdirSync(hd).length > 0) {
      // 已绑定同一远端 → 幂等跳过（重跑初始化/向导重复提交的常见场景，2026-11-17 事故：
      // 之前这里直接报"远端已有内容需人工合并"，导致已绑定工作区无法补齐子工程 clone）
      let bound = null;
      if (fs.existsSync(path.join(hd, '.git'))) {
        const curRemote = await runGit(['remote', 'get-url', 'origin'], { cwd: hd });
        if (curRemote.code === 0 && curRemote.stdout.trim() === url) {
          const cb = await runGit(['branch', '--show-current'], { cwd: hd });
          bound = { mode: 'clone', url, branch: cb.stdout.trim() || branch || 'master' };
        }
      }
      if (bound) {
        assetsBinding = bound;
        progress('资产仓库', `已绑定 ${url}（跳过克隆）`);
      } else {
        // 本地已有资产 + 想挂远端：仅当远端是空仓库（ls-remote 无任何 ref）才可自动接管——
        // git init + 绑定 origin，待骨架物化完成后整体首次提交并 push -u（见 step 5）。
        // 远端非空时存在同名文件取舍，必须人工合并，保持拒绝。
        const probe = await runGit(['ls-remote', url], { cwd: ws, timeoutMs: 60_000 });
        if (probe.code !== 0) {
          return { ok: false, error: `无法访问远端 \`${url}\`（exit ${probe.code}），无法确认其为空仓库：\n${(probe.stderr || probe.stdout).trim()}\n请确认 URL/凭据后重试，或按人工流程绑定。` };
        }
        if (probe.stdout.trim()) {
          return {
            ok: false,
            error:
              `远端 \`${url}\` 已有内容，与本地已有资产可能存在同名文件，需人工取舍，插件不自动合并（仅空仓库可自动接管）。\n` +
              '手工执行：\n' +
              '  cd .harness && git init && git remote add origin <url> && git fetch\n' +
              '  取舍合并后 push，再重跑 /hk-init（会自动探测回填绑定）。',
          };
        }
        // 空远端 → 自动接管
        if (!fs.existsSync(path.join(hd, '.git'))) {
          const gi = await runGit(['init', ...(branch ? ['-b', branch] : [])], { cwd: hd });
          if (gi.code !== 0) return { ok: false, error: `git init 失败（exit ${gi.code}）：\n${(gi.stderr || gi.stdout).trim()}` };
        }
        const ro = await runGit(['remote', 'get-url', 'origin'], { cwd: hd });
        if (ro.code !== 0) {
          const ra = await runGit(['remote', 'add', 'origin', url], { cwd: hd });
          if (ra.code !== 0) return { ok: false, error: `git remote add 失败（exit ${ra.code}）：\n${(ra.stderr || ra.stdout).trim()}` };
        } else if (ro.stdout.trim() !== url) {
          return { ok: false, error: `.harness 已绑定另一远端 \`${ro.stdout.trim()}\`，与参数 \`${url}\` 不一致，转人工处理。` };
        }
        const b = await runGit(['branch', '--show-current'], { cwd: hd });
        assetsBinding = { mode: 'clone', url, branch: b.stdout.trim() || branch || 'master' };
        attachPending = true;
        created.push('.harness/（已有资产接管空远端，待推送）');
      }
    } else {
      const r = await runGit(['clone', ...(branch ? ['--branch', branch] : []), url, '.harness'], {
        cwd: ws,
        timeoutMs: 600_000,
        env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      });
      if (r.code !== 0) return { ok: false, error: `git clone 资产仓库失败（exit ${r.code}）：\n${r.stderr || r.stdout}` };
      const b = await runGit(['branch', '--show-current'], { cwd: hd });
      assetsBinding = { mode: 'clone', url, branch: b.stdout.trim() || branch || 'master' };
      created.push('.harness/（clone 自团队资产仓库）');
    }
  }

  // 1. .harness skeleton (idempotent)
  for (const dir of ['deliverables/_archive', 'specs', 'memory/entries', 'memory/views', 'tasks', 'codebase-guide', 'agents', 'flows', 'rules']) {
    const abs = path.join(hd, dir);
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(abs, { recursive: true });
      created.push(`.harness/${dir}/`);
    }
  }
  // memory/views/<scope>.md：分域视图骨架（memory_index.py sync 会重建；这里保证
  // 刚 init、还没 sync 的工作区也能通过 memory_index.py check 的视图完整性校验）。
  for (const scope of ['backend', 'frontend', 'mobile', 'tooling', 'infra', 'shared']) {
    const rel = `memory/views/${scope}.md`;
    const abs = path.join(hd, rel);
    if (fs.existsSync(abs)) continue;
    fs.writeFileSync(abs, `# 记忆视图 — ${scope}\n\n> 由 memory_index.py sync 生成；只在本任务涉及该域时读本文件。\n\n本域暂无 hot 条目。\n`, 'utf8');
    created.push(`.harness/${rel}`);
  }
  for (const [file, content] of [
    ['tasks/board.md', boardTemplate()],
    // memory/index.md 是路由表（通用法则 + 按域入口）；分域视图在 memory/views/，cold 默认不读。
    ['memory/index.md', [
      '# 工程记忆索引（hot 路由表）',
      '',
      '> 默认只读本文件：先看「通用法则」，再按任务涉及的域打开 `views/<scope>.md`；',
      '> cold 用 `memory_index.py search --terms …` 按需查。',
      '> 写入纪律、配额与命令见 `README.md`；条目全文在 `entries/`。',
      '',
      '## 通用法则（每次必读）',
      '',
      '（`.harness/rules/engineering.md` 尚未填写：跨模块必守的工程经验写在那里）',
      '',
      '## 按域查看（只读与任务相关的域）',
      '',
      '| scope | hot | 配额 | areas 摘要 | 视图 |',
      '|---|---|---|---|---|',
      '| backend | 0 | 12 | — | [views/backend.md](views/backend.md) |',
      '| frontend | 0 | 8 | — | [views/frontend.md](views/frontend.md) |',
      '| mobile | 0 | 6 | — | [views/mobile.md](views/mobile.md) |',
      '| tooling | 0 | 10 | — | [views/tooling.md](views/tooling.md) |',
      '| infra | 0 | 8 | — | [views/infra.md](views/infra.md) |',
      '| shared | 0 | 5 | — | [views/shared.md](views/shared.md) |',
      '<!-- 由 memory_index.py sync 生成/更新，勿手写 -->',
      '',
    ].join('\n')],
    ['memory/cold.md', [
      '# 工程记忆冷索引（cold）',
      '',
      '> 默认不读。用 `memory_index.py search` 按 scope/areas/症状关键词检索后再读命中的 entry。',
      '> 条目文件仍在 `entries/`，不删除；读过并起作用的条目用 `touch` 提升回 hot。',
      '',
      '## cold 条目',
      '',
      '| scope | tags | 症状 / 触发 | entry |',
      '|---|---|---|---|',
      '<!-- 由 memory_index.py sync 生成/更新，勿手写 -->',
      '',
    ].join('\n')],
    ['codebase-guide/index.md', [
      '# Codebase Guide 入口索引',
      '',
      '> **路由表**：不存代码细节，只告诉 Agent 去哪找。代码知识三层都在子工程自己维护。',
      '',
      '## 知识分布三层模型',
      '',
      '| 层 | 位置 | 性质 | 用途 |',
      '|---|---|---|---|---|',
      '| L1 入口 | `services/<子工程>/AGENTS.md`（优先）或 `CLAUDE.md`（兼容） | 人工编写 | 技术栈、框架模式、模块发现索引 |',
      '| L2 规范 | `services/<子工程>/docs/CODE_STANDARDS.md` | 人工编写 | 编码规范，团队持续打磨 |',
      '| L3 索引 | `services/<子工程>/.codegraph/` | CodeGraph 生成 | 类/方法/调用链，AI 通过 `codegraph explore` 查询 |',
      '',
      '## 按角色路由',
      '',
      '| 角色 | 必读 | 按需 |',
      '|---|---|---|',
      '| PM | overview.md、specs/_index.md、tasks/board.md | memory/index.md |',
      '| BA | overview.md、specs/_index.md、对应子工程 L1 AGENTS.md/CLAUDE.md | 相关模块 L1 AGENTS.md/CLAUDE.md |',
      '| SA | 对应子工程 L1 + L2、codegraph explore（L3） | 相关模块 L1 AGENTS.md/CLAUDE.md |',
      '| Dev | 对应子工程 L1 + L2、对应模块 L1 AGENTS.md/CLAUDE.md | codegraph explore（调用链） |',
      '| CR | .harness/rules/code-standards.md、子工程 L2 | codegraph explore（影响范围） |',
      '| TE | 任务 deliverables（proposal/requirements/design） | 对应子工程 L1 |',
      '',
      '## 本目录文件清单',
      '',
      '| 文件 | 内容 |',
      '|---|---|',
      '| `index.md` | 本文件 — 路由表 |',
      '| `overview.md` | 项目架构总览（子工程地图由 `/hk-init` 自动维护，架构散文由人/AI 补全） |',
      '',
    ].join('\n')],
    // overview.md 预置骨架：对应旧框架「框架模板预置 + 人/AI 逐步补全」约定，
    // codebase_guide_init.py 不生成此文件；BA/SA/RR 角色均引用它，缺失会导致悬空引用。
    ['codebase-guide/overview.md', [
      '# 项目架构总览',
      '',
      '> 预置骨架：`/hk-init` 物化，内容由人/AI 随任务逐步补全（技术栈、目录结构属工程事实，不得编造）。',
      '',
      '## 技术栈',
      '',
      '| 端 | 技术 | 说明 |',
      '|---|---|---|',
      '<!-- TODO: 按各子工程 AGENTS.md 或 CLAUDE.md / build.json 据实补全 -->',
      '',
      '## 目录结构',
      '',
      '<!-- TODO: 据实补全 -->',
      '',
      '## 核心开发流程',
      '',
      '1. 初始化：`/hk-setup` → `/hk-init`（探测子工程、生成三层文档 + CodeGraph 索引）',
      '2. 提案：`/hk-propose` → PM 调度 BA→SA→RR → 人工审批 1',
      '3. 执行：`/hk-apply` → PM 调度 Dev→CR→TE → 人工审批 2',
      '4. 归档：`/hk-archive` → Spec Merge + Memory Merge + 归档',
      '',
      '## 知识定位',
      '',
      '| 想知道什么 | 去哪看 |',
      '|---|---|---|',
      '| 子工程技术细节、框架模式 | `services/<子工程>/AGENTS.md`（优先）或 `CLAUDE.md`（兼容） |',
      '| 编码规范 | `services/<子工程>/docs/CODE_STANDARDS.md` |',
      '| 构建/启动/测试命令 | `services/<子工程>/.harness/build.json` |',
      '| 已有系统能力 | `.harness/specs/_index.md` |',
      '| 代码调用关系 | `codegraph explore <符号名>`（L3） |',
      '',
    ].join('\n')],
    // specs/_index.md 预置骨架：归档时 Spec Merge 更新；缺失时 BA/RR 的 specs 引用悬空。
    ['specs/_index.md', [
      '# 系统能力索引',
      '',
      '> **Source of Truth**。按业务域分组。每次 `/hk-archive` 时由 PM 执行 Spec Merge 更新。',
      '',
      '## 业务域',
      '',
      '| 域 | Prefix | 能力 | 对应 spec | 实体 | API 前缀 | 最后更新 |',
      '|----|--------|------|-----------|------|----------|---------|',
      '<!-- 首个任务归档时由 Spec Merge 填入 -->',
      '',
      '## 跨域约束登记表',
      '',
      '> 每条 CSTR 指向已登记域码的 Requirement——此处只做指针编排，不复制行为。',
      '',
      '| CSTR | 约束描述 | 锚定 Requirement | 注册时间 |',
      '|------|---------|-----------------|---------|',
      '<!-- 按需登记 -->',
      '',
      '## 跨域流程',
      '',
      '> 跨域时序/状态机沉淀到 `_flows.md`（首个跨域流程归档时创建并在此登记指针）。',
      '',
      '<!-- 按需登记 -->',
      '',
      '（spec 文档格式见 [`spec-template.md`](spec-template.md)：frontmatter + Requirement/Scenario 编号，id_max 不回收。）',
      '',
    ].join('\n')],
    // transient logs + pack 管理运行时 stay out of the assets repo (independent-repo layout)
    ['.gitignore', '.logs/**/*\n!.logs/**/\n!.logs/**/.gitkeep\n# pack 管理运行时（/hk-init 每次刷新，勿手改、勿提交）\nscripts/\n# 旧模板副本（模板已内置在插件里，勿提交；定制放 template-overrides/）\ntemplates/\n# 本机状态（机器本地，不共享、勿提交）\nlocal/\n'],
  ]) {
    const abs = path.join(hd, file);
    if (!fs.existsSync(abs)) {
      fs.writeFileSync(abs, content, 'utf8');
      created.push(`.harness/${file}`);
    } else kept.push(`.harness/${file}`);
  }
  // 存量 .gitignore 补 scripts/ 排除（scripts 是 pack 管理运行时，不入资产仓库，§7 资产分层）
  {
    const added = ensureHarnessGitignore(hd);
    if (added.length > 0) created.push(`.harness/.gitignore（追加 ${added.join('、')} 排除）`);
  }
  // 存量迁移：旧 .harness/config.json（apply-mode / mainline-branch）并入 kit.json 并删除
  // （2026-11-18：流程配置统一收进 kit.json，由面板设置页管理；旧文件只做一次性迁移）
  {
    const legacyPath = path.join(hd, 'config.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
        const applyMode = legacy['apply-mode'];
        const k = readKit(ws) ?? defaultKit();
        let changed = false;
        if ((applyMode === 'auto' || applyMode === 'review') && k.applyMode === undefined) { k.applyMode = applyMode; changed = true; }
        if (changed) writeKit(ws, k);
        fs.rmSync(legacyPath, { force: true });
        created.push('.harness/config.json 已迁入 kit.json（applyMode；主线分支改用 sources[].branch）并删除旧文件');
      } catch (cause) {
        warnings.push(`旧 config.json 迁移失败（${cause.message}），文件保留：请手工把 apply-mode/mainline-branch 填入 kit.json 后删除`);
      }
    }
  }

  // 存量迁移：本机状态统一到 .harness/local/（旧 tasks/*.json 自动搬移），整目录不进资产库
  migrateLegacyLocalState(ws);
  const LOCAL_STATE = ['local/'];
  const giPath = path.join(hd, '.gitignore');
  if (fs.existsSync(giPath)) {
    const cur = fs.readFileSync(giPath, 'utf8');
    const missing = LOCAL_STATE.filter((e) => !cur.split('\n').some((l) => l.trim() === e));
    if (missing.length > 0) {
      fs.appendFileSync(giPath, `# 本机状态（各机独立，勿提交）\n${missing.join('\n')}\n`, 'utf8');
      created.push('.harness/.gitignore（追加本机状态排除）');
    }
  }

  // 1b. 内容包模板/规则物化（spec/memory 格式契约 + 跨端编码底线；create-only）
  for (const [file, tpl] of [
    ['memory/templates/entry.md', 'memory-entry.md'],
    ['memory/README.md', 'memory-README.md'],
    ['specs/spec-template.md', 'spec-template.md'],
  ]) {
    const abs = path.join(hd, file);
    if (fs.existsSync(abs)) {
      kept.push(`.harness/${file}`);
      continue;
    }
    const src = path.join(packDir(readKit(ws) ?? undefined), 'templates', tpl);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(src, abs);
    created.push(`.harness/${file}`);
  }
  // .harness/rules/code-standards.md：CR/Dev 契约引用的跨端底线；
  // .harness/rules/engineering.md：跨模块「每次必读」的工程法则（memory/index.md 会内联它）。
  // 两者都随包分发（create-only，工程可自行加严）。
  for (const ruleFile of ['code-standards.md', 'engineering.md']) {
    const rel = `rules/${ruleFile}`;
    const abs = path.join(hd, rel);
    if (fs.existsSync(abs)) kept.push(`.harness/${rel}`);
    else {
      const src = path.join(packDir(readKit(ws) ?? undefined), 'rules', ruleFile);
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.copyFileSync(src, abs);
        created.push(`.harness/${rel}`);
      }
    }
  }

  // 2. kit.json + sources auto-scan fallback (services/*/)
  let kit = readKit(ws);
  if (!kit) {
    kit = defaultKit();
    created.push('.harness/kit.json');
  }
  const scanned = [];
  const servicesDir = path.join(ws, 'services');
  const requestedPaths = new Set((sources || []).map((s) => s?.path || (s?.name ? `services/${s.name}` : '')).filter(Boolean));
  if (fs.existsSync(servicesDir)) {
    for (const e of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const rel = `services/${e.name}`;
      const existing = kit.sources.find((s) => s.path === rel);
      if (existing) {
        // 旧版本猜出来的 role（如 app）随 guessRole 规则升级；显式 role 不动。
        if (existing.roleSource === 'guess') existing.role = guessRole(e.name);
        continue;
      }
      // 显式 sources 声明的路径交给 addSource 的 strictPath 校验；
      // 预扫描先登记会让“非 git 残留目录”被误认为已登记成功。
      if (requestedPaths.has(rel)) continue;
      const abs = path.join(ws, rel);
      // 本地目录/压缩包解压的源码也应有登记与根地图；不强制 .git。
      // 分支能读就读，读不到回落 master（只作展示，不用于 git 操作）。
      const b = await runGit(['branch', '--show-current'], { cwd: abs });
      kit.sources.push({ name: e.name, path: rel, role: guessRole(e.name), roleSource: 'guess', branch: b.code === 0 && b.stdout.trim() ? b.stdout.trim() : 'master' });
      scanned.push(rel);
    }
  }

  // 2b. resolve assets binding (--assets init runs here, after the skeleton exists)
  const gitDir = path.join(hd, '.git');
  const warnings = [];
  if (fs.existsSync(gitDir)) {
    if (!assetsBinding) {
      const remote = await runGit(['remote', 'get-url', 'origin'], { cwd: hd });
      const b = await runGit(['branch', '--show-current'], { cwd: hd });
      const url = remote.code === 0 && remote.stdout.trim() ? remote.stdout.trim() : undefined;
      assetsBinding = { mode: url ? 'clone' : 'init', ...(url ? { url } : {}), branch: b.stdout.trim() || 'master' };
    }
  } else if (assets === 'init') {
    const r1 = await runGit(['init'], { cwd: hd });
    if (r1.code !== 0) {
      warnings.push(`git init 失败（exit ${r1.code}）：${r1.stderr.trim() || r1.stdout.trim()}`);
      assetsBinding = { mode: 'local' };
    } else {
      await runGit(['add', '-A'], { cwd: hd });
      const rc = await runGit(['commit', '-m', 'harness: workspace init'], { cwd: hd });
      if (rc.code !== 0) {
        warnings.push(`首次 commit 失败（exit ${rc.code}）：${(rc.stderr || rc.stdout).trim()} —— 请检查 git user.name/user.email 配置后手工 commit`);
      } else {
        created.push('.harness/.git（首次 commit 完成）');
      }
      const b = await runGit(['branch', '--show-current'], { cwd: hd });
      assetsBinding = { mode: 'init', branch: b.stdout.trim() || 'master' };
    }
  } else {
    assetsBinding = { mode: 'local' };
  }
  kit.assets = { ...(kit.assets ?? {}), ...assetsBinding };
  writeKit(ws, kit);

  // 2c. 面板初始化向导登记的代码仓库（等价于逐个 /hk-setup --add）。
  // 向导里显式填写的仓库必须真正落地；clone 失败不能被当成“初始化完成”的警告继续。
  const sourceReports = [];
  const sourceFailures = [];
  for (const [i, spec] of sources.entries()) {
    progress('克隆子工程', `${spec?.name || spec?.url || '?'}（${i + 1}/${sources.length}）→ ${spec?.path || 'services/…'}`);
    const r = await addSource(ws, spec, { strictPath: true });
    sourceReports.push(r);
    if (!r.ok && r.code !== 'already-present') {
      sourceFailures.push({ spec, error: r.error });
      warnings.push(`子工程 ${spec?.url ?? spec?.name ?? '?'}：${r.error}`);
    }
  }
  if (sourceFailures.length > 0) {
    const detail = sourceFailures.map(({ spec, error }) => {
      const label = spec?.name || spec?.url || '?';
      const branch = spec?.branch ? `（分支 ${spec.branch}）` : '';
      const reason = String(error).replace(/\s+/g, ' ').slice(0, 240);
      return `- ${label}${branch}：${reason}`;
    }).join('\n');
    return {
      ok: false,
      error: `子工程克隆失败，工作区初始化未完成：\n${detail}\n\n修复后重跑初始化；如果目录是上次 clone 的中断残留，先删除该目录再重试。`,
    };
  }
  if (sources.length > 0) kit = readKit(ws) ?? kit;

  // 迁移：pack 生成物（scripts / templates）曾入库的仓库摘除追踪（本地文件保留；随下次 /hk-sync 生效）
  if (fs.existsSync(gitDir)) {
    for (const dir of ['scripts', 'templates']) {
      const tracked = await runGit(['ls-files', dir], { cwd: hd });
      if (tracked.code === 0 && tracked.stdout.trim()) {
        const rm = await runGit(['rm', '-r', '--cached', '-q', dir], { cwd: hd });
        if (rm.code === 0) created.push(`${dir}/ 已从资产仓库摘除追踪（本地文件保留，随 /hk-sync 生效）`);
        else warnings.push(`${dir}/ 摘除追踪失败（exit ${rm.code}）：${(rm.stderr || rm.stdout).trim()} —— 可手工 cd .harness && git rm -r --cached ${dir}`);
      }
    }
  }

  // 3. host instruction file: prefer AGENTS.md; if either AGENTS.md or legacy CLAUDE.md
  //    already exists, do not generate the missing one (never overwrite).
  const agentsMd = path.join(ws, 'AGENTS.md');
  const legacyClaudeMd = path.join(ws, 'CLAUDE.md');
  const hasAgents = fs.existsSync(agentsMd);
  const hasClaude = fs.existsSync(legacyClaudeMd);
  if (!hasAgents && !hasClaude) {
    fs.writeFileSync(agentsMd, rootAgentsTemplate(kit), 'utf8');
    created.push('AGENTS.md');
  } else {
    kept.push(hasAgents ? 'AGENTS.md' : 'CLAUDE.md（legacy，未改动）');
  }
  const agentsSync = syncRootAgents(ws, kit, { create: true });
  if (agentsSync.migrated) kept.push('AGENTS.md（补齐子工程地图标记）');
  if (agentsSync.reason === 'unmarked') {
    warnings.push('根 AGENTS.md 无子工程地图标记（<!-- hk:sources:begin/end -->），已保留人工内容、未自动更新；如需托管请删除该段或手工加标记后重跑 /hk-init');
  }

  // 4. materialize init assets from the pack — scripts 是 pack 管理运行时（不入库，每次刷新覆盖）；
  //    templates 是生成视图（内置模板 + template-overrides 覆写，不入库、整体重生成）
  {
    const synced = syncPackScripts(ws, kit);
    if (synced.added.length + synced.updated.length > 0) {
      created.push(`.harness/scripts/（pack 刷新：新增 ${synced.added.length}、更新 ${synced.updated.length}${synced.backupDir ? `；旧文件备份 ${synced.backupDir}` : ''}）`);
    } else if (synced.kept.length > 0) {
      kept.push(`.harness/scripts/（${synced.kept.length} 个有本地改动，保留未覆盖）`);
    } else {
      kept.push('.harness/scripts/（与 pack 一致）');
    }
  }
  syncTemplateRoots(ws, kit);
  {
    // 模板内置在插件里，不再物化；老工作区的遗留副本备份后清理
    const cleaned = cleanupMaterializedTemplates(ws);
    if (cleaned.removed > 0) created.push(`.harness/templates/（旧物化副本 ${cleaned.removed} 个已备份到 ${cleaned.backupDir} 并删除；模板改用插件内置）`);
    else kept.push('.harness/templates/（未物化：模板由插件内置提供）');
  }

  // 4b. 空远端接管收尾：骨架 + 物化完成后整体首次提交并 push -u
  let attachPushed = false;
  if (attachPending) {
    await runGit(['add', '-A'], { cwd: hd });
    const rc = await runGit(['commit', '-m', 'harness: 初始资产导入'], { cwd: hd });
    if (rc.code !== 0) {
      warnings.push(`初始提交失败（exit ${rc.code}）：${(rc.stderr || rc.stdout).trim()} —— 请检查 git user.name/user.email 配置后运行 \`/hk-sync\` 完成提交与推送`);
    } else {
      const rp = await runGit(['push', '-u', 'origin', assetsBinding.branch], { cwd: hd, timeoutMs: 600_000 });
      if (rp.code !== 0) {
        warnings.push(`push 失败（exit ${rp.code}）：${(rp.stderr || rp.stdout).trim()} —— 修复后运行 \`/hk-sync\` 重试推送`);
      } else {
        attachPushed = true;
        created.push('.harness/ 首次提交已推送到空远端');
      }
    }
  }

  progress('自动验收', '核对资产与子工程的实际 git 远端、分支和脏状态');
  let verification;
  try {
    verification = await verifyWorkspace(ws, { kit: readKit(ws) ?? kit });
  } catch (cause) {
    verification = {
      ok: false,
      checks: [{ level: 'fail', scope: '自动验收', text: `检查执行失败：${cause.message}` }],
      failures: 1,
      warnings: 0,
      summary: `❌ 自动验收未完成：${cause.message}`,
    };
  }
  progress('完成', '骨架/子工程/脚本已就绪，自动验收已完成');
  return { ok: true, created, kept, scanned, warnings, assetsBinding, attachPending, attachPushed, kit, sourceReports, verification };
}

/** 将 runInit 结果格式化为 /hk-init 的完成汇报文本（CLI 与面板共用口径）。 */
export function formatInitReport(r, { steered = false } = {}) {
  const { created, kept, scanned, warnings, assetsBinding, attachPending, attachPushed, kit, verification } = r;
  const lines = ['## /hk-init 完成', ''];
  if (created.length) lines.push(`新建：${created.map((c) => `\`${c}\``).join('、')}`);
  if (kept.length) lines.push(`保留（幂等）：${kept.map((c) => `\`${c}\``).join('、')}`);
  if (scanned.length) lines.push(`自动探测源码仓库：${scanned.map((s) => `\`${s}\``).join('、')}（已写入 kit.json sources）`);
  lines.push(
    `资产仓库：${
      assetsBinding.mode === 'clone'
        ? attachPending
          ? attachPushed
            ? `🔗 已有资产接管空远端 \`${assetsBinding.url}\`（分支 \`${assetsBinding.branch}\`，首次提交已推送）`
            : `🔗 已有资产接管空远端 \`${assetsBinding.url}\`（分支 \`${assetsBinding.branch}\`，⚠️ 推送未完成，见上方警告）`
          : `🔗 已绑定远端 \`${assetsBinding.url}\`（分支 \`${assetsBinding.branch}\`）`
        : assetsBinding.mode === 'init'
          ? `📦 本地 git 仓库（分支 \`${assetsBinding.branch}\`，尚无远端；建好远端后 \`cd .harness && git remote add origin <url> && git push -u\`）`
          : '📁 本地模式（未绑 git）；有团队资产仓库请在新工作区用 `/hk-init --assets <url>`，或新建仓库用 `/hk-init --assets init`'
    }`,
  );
  for (const w of warnings) lines.push(`⚠️ ${w}`);
  if (verification) {
    const icon = { ok: '✅', warn: '⚠️', fail: '❌' };
    lines.push('', '## 自动验收（插件已核对，无需手工执行 git 命令）', '');
    for (const c of verification.checks) {
      lines.push(`- ${icon[c.level] ?? '•'} **${c.scope}**：${c.text}`);
    }
    lines.push('', `**结论：${verification.summary}**`);
    if (!verification.ok) {
      lines.push('', '按上面的 ❌ 修正后重跑 `/hk-init`；插件会自动重新核对，不需要手工改 git 配置。');
    } else if (verification.warnings > 0) {
      lines.push('', '提醒项不阻断；确认无误解后继续。');
    }
  }
  if (kit.sources.length === 0) lines.push('', '⚠️ 尚未登记任何代码仓库：先 `/hk-setup --add <url>`。');
  else if (steered) lines.push('', '初始化剧本已提交 PM：探测子工程 → 计划展示 → ⛔人确认 → 生成文档/索引 → 校验诊断。');
  else lines.push('', '⚠️ 未找到 init 流程定义（packs/ai-coding/flows/init.yml），跳过子工程文档生成编排。');
  return lines.join('\n');
}

/**
 * 目录预检（打开/新建工作区向导共用）：
 * 是否存在、是否目录、是否 Harness 工作区（.harness/kit.json）、kit 摘要。
 */
export function inspectDir(wsPath) {
  const out = { path: typeof wsPath === 'string' ? wsPath.trim() : '', exists: false, isDir: false, hasHarness: false, hasKit: false, pack: null, sourceCount: 0, assetsMode: null, kitError: null };
  if (!out.path) return out;
  if (!fs.existsSync(out.path)) return out;
  out.exists = true;
  try {
    out.isDir = fs.statSync(out.path).isDirectory();
  } catch {
    return out;
  }
  if (!out.isDir) return out;
  out.hasHarness = fs.existsSync(harnessDir(out.path));
  out.hasKit = fs.existsSync(kitPath(out.path));
  if (out.hasKit) {
    try {
      const kit = readKit(out.path);
      out.pack = kit?.pack ?? null;
      out.sourceCount = Array.isArray(kit?.sources) ? kit.sources.length : 0;
      out.assetsMode = kit?.assets?.mode ?? 'local';
    } catch (cause) {
      out.kitError = cause.message;
    }
  }
  return out;
}
