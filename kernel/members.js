// 成员身份与看板分片：每个成员一个 tasks/<slug>/board.md，本机 local/member.json
// 只决定「我是谁」，团队资产仓库里的 OWNER 负责展示名与撞名检测。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { harnessDir, localStatePath } from './paths.js';

const FILE = 'member.json';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ASCII_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

export function memberSlugOk(slug) {
  return SLUG_RE.test(String(slug ?? ''));
}

export function memberDisplayOk(display) {
  const text = String(display ?? '').trim();
  return text.length > 0 && text.length <= 32 && !/[\u0000-\u001f/\\:*?"<>|]/.test(text);
}

/** 机器指纹：同机重设可识别；换机不算撞名（只提示不覆盖）。 */
export function machineFingerprint() {
  let seed = os.hostname();
  try { seed += `:${os.userInfo().username}`; } catch { /* ignore */ }
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hk-${(h >>> 0).toString(36)}`;
}

function memberPath(ws) {
  return localStatePath(ws, FILE);
}

function normalizeStored(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const slug = String(raw.slug ?? '').trim();
  const display = String(raw.display ?? raw.name ?? slug).trim();
  if (!memberSlugOk(slug) || !memberDisplayOk(display)) return null;
  return { slug, display, fingerprint: raw.fingerprint ?? null, claimedAt: raw.claimedAt ?? null };
}

/** 本机成员配置（无 → null）。 */
export function readMember(ws) {
  try { return normalizeStored(JSON.parse(fs.readFileSync(memberPath(ws), 'utf8'))); } catch { return null; }
}

function ownerFile(ws, slug) {
  return path.join(harnessDir(ws), 'tasks', slug, 'OWNER');
}

/** OWNER 文件（仓库共享）：{ slug, display, fingerprint, claimedAt }；缺失/损坏返回 null。 */
export function readOwner(ws, slug) {
  if (!memberSlugOk(slug)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(ownerFile(ws, slug), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      slug,
      display: String(raw.display ?? raw.name ?? slug).trim(),
      fingerprint: raw.fingerprint ?? null,
      claimedAt: raw.claimedAt ?? null,
    };
  } catch { return null; }
}

function writeOwner(ws, slug, owner) {
  const file = ownerFile(ws, slug);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
}

/**
 * 设置成员名。ASCII 安全时 slug=输入；含中文等字符时须另给英文 slug。
 * slug 已存在且 fingerprint 不同 → conflict，调用方提示换 slug 或人工接管。
 */
export function setMember(ws, { slug, display, fingerprint = machineFingerprint() }) {
  if (!memberSlugOk(slug)) return { error: 'slug 非法：只允许小写英文/数字/连字符，≤32 字符，字母或数字开头' };
  if (!memberDisplayOk(display)) return { error: '成员名非法：≤32 字符，不能包含控制字符或 / \\ : * ? " < > |' };
  const current = readMember(ws);
  if (current && current.slug !== slug) {
    return { error: `仓库目录名保存后不可修改（当前 \`${current.slug}\`，请求 \`${slug}\`）。如需更换请人工迁移 tasks/${current.slug}/ 目录。` };
  }
  const existing = readOwner(ws, slug);
  if (existing?.fingerprint && existing.fingerprint !== fingerprint) {
    return { error: `目录名 \`${slug}\` 已被另一台机器声明，请换一个英文 slug 或到原机器导出成员配置。` };
  }
  const owner = { slug, display, fingerprint, claimedAt: existing?.claimedAt ?? new Date().toISOString() };
  const dir = path.join(harnessDir(ws), 'tasks', slug);
  fs.mkdirSync(dir, { recursive: true });
  writeOwner(ws, slug, owner);
  const file = memberPath(ws);
  fs.writeFileSync(file, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
  return { ok: true, member: owner, created: !existing };
}

/** 本地 git 身份预填建议（git user.name/user.email → ASCII slug；中文→展示名）。 */
export function suggestMemberIdentity(ws) {
  let name = '';
  let email = '';
  try { name = fs.readFileSync(path.join(harnessDir(ws), '.git', 'config'), 'utf8').match(/^\s*name\s*=\s*(.+)$/m)?.[1]?.trim() ?? ''; } catch { /* ignore */ }
  if (!name) {
    try {
      const raw = fs.readFileSync(path.join(harnessDir(ws), '..', '.git', 'config'), 'utf8');
      name = raw.match(/^\s*name\s*=\s*(.+)$/m)?.[1]?.trim() ?? '';
    } catch { /* ignore */ }
  }
  const username = (() => { try { return os.userInfo().username; } catch { return ''; } })();
  const local = (email || username).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const display = name || username || '';
  const slug = ASCII_RE.test(display) ? display.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) : local;
  return { display, slug, name, username };
}

/** git user.name（`tasks/claims.json` 的 by 写的是它；读不到 → null）。 */
export function gitUserName(ws) {
  for (const file of [path.join(harnessDir(ws), '.git', 'config'), path.join(harnessDir(ws), '..', '.git', 'config')]) {
    try {
      const name = fs.readFileSync(file, 'utf8').match(/^\s*name\s*=\s*(.+)$/m)?.[1]?.trim();
      if (name) return name;
    } catch { /* 看下一个候选 */ }
  }
  return null;
}

/**
 * 本机成员在共享记录里可能出现的写法：成员 slug、展示名、git user.name
 * （claims.json 的 by）、本机 OS 用户名（claims 的兜底 by）。
 * 认领人与成员目录常常不同名（leo ≠ liangjiahui），判定「是不是我的任务」
 * 必须按这组标识比对，不能只看 slug。
 */
export function memberIdentities(ws) {
  const ids = new Set();
  const add = (v) => {
    const t = String(v ?? '').trim().toLowerCase();
    if (t) ids.add(t);
  };
  try {
    const m = readMember(ws);
    if (m) {
      add(m.slug);
      add(m.display);
    }
  } catch { /* ignore */ }
  try { add(os.userInfo().username); } catch { /* ignore */ }
  add(gitUserName(ws));
  return ids;
}

/**
 * `tasks/claims.json`（追加式 JSONL）：任务 → 最近一次认领人（by=null 释放后消失）。
 * 认领在任务创建时写入（/hk-task、/hk-new），比看板分片更早到本机；
 * 跨机器任务只按看板归领会退化成「归属不明 → 全局锁」。
 */
export function readTaskClaims(ws) {
  const claims = new Map();
  let text = '';
  try { text = fs.readFileSync(path.join(harnessDir(ws), 'tasks', 'claims.json'), 'utf8'); } catch { return claims; }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j.task !== 'string' || !j.task) continue;
      if (j.by == null) claims.delete(j.task);
      else claims.set(j.task, String(j.by));
    } catch { /* 容忍坏行 */ }
  }
  return claims;
}

/** 聚合读取全部成员分片；无分片时回退遗留单看板（兼容旧工作区）。 */
export function readBoardSources(ws) {
  const dir = path.join(harnessDir(ws), 'tasks');
  const sources = [];
  const legacy = path.join(dir, 'board.md');
  if (fs.existsSync(legacy)) sources.push({ slug: null, file: legacy });
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && memberSlugOk(e.name))
      .map((e) => e.name)
      .sort()) {
      const file = path.join(dir, name, 'board.md');
      if (fs.existsSync(file)) sources.push({ slug: name, file });
    }
  }
  return sources;
}

/** 本人分片路径；未设成员名返回 null。 */
export function memberBoardPath(ws) {
  const member = readMember(ws);
  if (!member) return null;
  return path.join(harnessDir(ws), 'tasks', member.slug, 'board.md');
}

/** 更新看板应写入的位置：本人分片；未设成员名则退回遗留看板（旧工作区兼容）。 */
export function writeBoardTarget(ws) {
  return memberBoardPath(ws) ?? path.join(harnessDir(ws), 'tasks', 'board.md');
}

/** 新建任务门禁：必须已设置成员名。 */
export function requireMember(ws) {
  const member = readMember(ws);
  if (member) return { member };
  return {
    error: '请先在面板「设置 → 基础 → 成员」里设置成员名（支持中文展示名；含中文时需另填英文 slug 作为仓库目录名），再新建任务。',
  };
}

// --------------------------------------------------------------- 成员头像
// 头像存 tasks/<slug>/avatar.<ext>（随资产仓库共享，团队互相可见）；可选，不传则用名首字母。
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** 魔数识别：仅允许 jpg/jpeg/png，返回规范扩展名（'jpg'|'png'），不匹配返回 null。 */
export function detectAvatarExt(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  return null;
}

/** 现有头像文件（约定优于配置）：返回 { file, ext } 或 null。 */
export function findAvatar(ws, slug) {
  if (!memberSlugOk(slug)) return null;
  for (const ext of ['jpg', 'png']) {
    const file = path.join(harnessDir(ws), 'tasks', slug, `avatar.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}

/** 保存头像：校验魔数与大小；同 slug 旧头像（另一格式）一并清理。 */
export function saveAvatar(ws, slug, buffer) {
  if (!memberSlugOk(slug)) return { error: 'slug 非法' };
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { error: '头像内容为空' };
  if (buffer.length > AVATAR_MAX_BYTES) return { error: `头像超过 ${Math.round(AVATAR_MAX_BYTES / 1024 / 1024)} MB 上限` };
  const ext = detectAvatarExt(buffer);
  if (!ext) return { error: '头像只支持 JPG / JPEG / PNG 格式' };
  const dir = path.join(harnessDir(ws), 'tasks', slug);
  fs.mkdirSync(dir, { recursive: true });
  for (const old of ['jpg', 'png']) {
    if (old !== ext) fs.rmSync(path.join(dir, `avatar.${old}`), { force: true });
  }
  fs.writeFileSync(path.join(dir, `avatar.${ext}`), buffer);
  return { ok: true, ext };
}

/** 删除头像（可选能力，删除后回退名首字母）。 */
export function removeAvatar(ws, slug) {
  if (!memberSlugOk(slug)) return false;
  let removed = false;
  for (const ext of ['jpg', 'png']) {
    const file = path.join(harnessDir(ws), 'tasks', slug, `avatar.${ext}`);
    if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); removed = true; }
  }
  return removed;
}

/** 全部成员头像可用表：{ slug: { ext, v } }（v=mtime，客户端做缓存指纹）。 */
export function avatarMap(ws) {
  const dir = path.join(harnessDir(ws), 'tasks');
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || !memberSlugOk(e.name)) continue;
    const hit = findAvatar(ws, e.name);
    if (hit) {
      let v = 0;
      try { v = Math.floor(fs.statSync(hit.file).mtimeMs); } catch { /* ignore */ }
      out[e.name] = { ext: hit.ext, v };
    }
  }
  return out;
}
