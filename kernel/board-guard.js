// 看板完整性守卫：识别「写坏了的看板」并阻止它继续扩散。
//
// 背景（2026-12-11）：Windows 机器上的企业透明加密客户端（文件头
// `%TSD-Header-###%`，ipguard / wintsd 一类）会让非受信进程（git、node）
// 读到密文或半写入内容；`tasks/liangjingjie/board.md` 被读成空文件后，
// updateBoard 把空文件当新看板只追加了一行，`/hk-sync` 的 `git add -A`
// 又把它提交推送，结果 8 行历史从全队看板上消失。
//
// 这里只做「内容是否可信」的判定，不负责写盘：写入侧（updateBoard）、
// 同步侧（syncAssets）、体检（/hk-doctor）共用同一套规则。
import fs from 'node:fs';
import path from 'node:path';
import { harnessDir } from './paths.js';
import { parseBoardTable } from './board.js';

export const BOARD_HEADER = '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |';
export const BOARD_SEPARATOR = '|--------|------|---------|-----------|------|---------|----------|';

const TSD_HEADER = '%TSD-Header-';
const HEADER_RE = /\|\s*任务名\s*\|\s*状态\s*\|\s*Profile\s*\|/;
// 任何形态的表头行（含旧 4 列「任务|状态|负责|更新」）：有它就不算「无表头分片」。
// 4→7 列迁移由 update_board.py --repair 负责，这里不因旧表头拦同步。
const ANY_HEADER_RE = /^\|\s*任务(名)?\s*\|/m;

/** 文件含 NUL 字节（二进制、加密残留或未写完的零填充）。 */
export function hasNulBytes(text) {
  return String(text ?? '').includes('\u0000');
}

/** 内容是企业透明加密的封装（`%TSD-Header-###%` 开头）。 */
export function isEncryptedText(text) {
  return String(text ?? '').slice(0, 64).includes(TSD_HEADER);
}

/** 是否带 7 列表头（容忍空格差异）。 */
export function hasBoardHeader(text) {
  return HEADER_RE.test(String(text ?? ''));
}

/** 是否有任意形态的表头行（旧 4 列也算）。 */
export function hasAnyHeaderLine(text) {
  return ANY_HEADER_RE.test(String(text ?? ''));
}

/** 看板数据行（跳过表头/分隔线），返回任务名数组。 */
export function boardTaskNames(text) {
  try {
    return parseBoardTable(String(text ?? '')).rows.map((row) => row.task).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 一段看板内容的问题清单（空数组 = 可信）。
 * 给了 headText 就比对丢行：行数变少一律报出来，并点名丢了哪些任务。
 */
export function boardProblems(text, { headText = null, headerCheck = true } = {}) {
  const problems = [];
  const body = String(text ?? '');
  if (isEncryptedText(body)) problems.push('内容是企业透明加密密文（`%TSD-Header-###%`），不是明文');
  if (hasNulBytes(body)) problems.push('含 NUL 字节（二进制/加密残留/半写入）');
  const tasks = boardTaskNames(body);
  if (headText != null) {
    const before = boardTaskNames(headText);
    if (tasks.length < before.length) {
      const kept = new Set(tasks);
      const lost = before.filter((task) => !kept.has(task));
      problems.push(
        `行数从 ${before.length} 降到 ${tasks.length}` +
          (lost.length > 0 ? `（丢了：${lost.slice(0, 6).join('、')}${lost.length > 6 ? ` 等 ${lost.length} 个` : ''}）` : ''),
      );
    }
  }
  if (headerCheck && tasks.length > 0 && !hasAnyHeaderLine(body)) problems.push('缺表头（任务/状态列无法判断）');
  return problems;
}

/** 给无表头的看板补上标准表头 + 分隔线（幂等；没有表格式内容时只返回原文）。 */
export function ensureBoardHeader(text) {
  const body = String(text ?? '');
  if (hasAnyHeaderLine(body)) return body;
  const lines = body.split('\n');
  const at = lines.findIndex((line) => line.trim().startsWith('|'));
  if (at === -1) return body;
  lines.splice(at, 0, BOARD_HEADER, BOARD_SEPARATOR);
  return lines.join('\n');
}

const SCAN_DIRS = ['tasks', 'deliverables', 'memory', 'specs', 'scripts', 'docs'];
const SCAN_TEXT_EXT = /\.(md|markdown|json|jsonl|py|mjs|cjs|js|ts|yml|yaml|txt|sh|ps1|gitignore)$/i;
const SCAN_SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|docx?|xlsx?|pptx?|zip|gz|zst|jar|class|so|dll|exe|bin|mp4|mov)$/i;
const SCAN_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 扫描共享资产里被透明加密封装的文件（只看头部 32 字节，开销很小）。
 * 返回 { count, sample }：sample 为前几个相对路径，供体检点名。
 */
export function scanEncryptedAssets(ws, { maxFiles = 4000, maxHits = 20 } = {}) {
  const hd = harnessDir(ws);
  const hits = [];
  let seen = 0;
  const stack = SCAN_DIRS.map((d) => path.join(hd, d)).filter((dir) => fs.existsSync(dir));
  while (stack.length > 0 && seen < maxFiles && hits.length < maxHits) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { continue; }
    for (const entry of entries) {
      if (seen >= maxFiles || hits.length >= maxHits) break;
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SCAN_TEXT_EXT.test(entry.name) && !/^[A-Z_]+$/.test(entry.name) && !/board\.md$/i.test(entry.name)) continue;
      if (SCAN_SKIP_EXT.test(entry.name)) continue;
      seen += 1;
      try {
        if (fs.statSync(abs).size > SCAN_MAX_BYTES) continue;
        const fd = fs.openSync(abs, 'r');
        const buf = Buffer.alloc(32);
        const n = fs.readSync(fd, buf, 0, 32, 0);
        fs.closeSync(fd);
        if (n > 0 && buf.subarray(0, n).toString('utf8').includes(TSD_HEADER)) hits.push(path.relative(hd, abs));
      } catch { /* 单个文件读不到就跳过 */ }
    }
  }
  return { count: hits.length, sample: hits.slice(0, 5), truncated: hits.length >= maxHits };
}
