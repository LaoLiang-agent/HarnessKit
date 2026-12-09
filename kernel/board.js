// 看板（board.md）行解析的唯一实现。
//
// 7 列契约：任务 | 状态 | Profile | Apply进度 | 分支 | 更新 | 续接提示。
// 以前 panel.js / commands.js / advance.js / worktree.js / state.js 各写一份，列错位与
// 表头识别各不一样（典型：带前导管道时一处分词偏移、`|` 混进续接提示后溢出处理不同）。
// 现在统一在这里；`update_board.py` 的 parse_row 保持同一契约，测试用共享 fixtures 做 JS/Python 对拍。
import fs from 'node:fs';
import { readBoardSources } from './members.js';

export const BOARD_COLUMNS = 7;

/** 一行 → 7 格（去掉首尾管道、超列并入续接提示、不足补 —）。与 update_board.py parse_row 一致。 */
export function splitBoardRow(line) {
  const cells = String(line ?? '').trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  if (cells.length > BOARD_COLUMNS) return [...cells.slice(0, 6), cells.slice(6).join(' / ')];
  while (cells.length < BOARD_COLUMNS) cells.push('—');
  return cells;
}

/** 表头 / 分隔线 / 空行：与 update_board.py read_rows 的跳过规则一致。
 *  任务名是 ASCII，所以「首列是中文表头」不会误伤数据行。 */
export function isBoardHeaderOrSeparator(cells) {
  const head = String(cells?.[0] ?? '').trim();
  if (!head) return true;
  if (head === '任务' || head === '任务名') return true;
  return head.replace(/[-: ]/g, '') === '';
}

/** 行是否像表头/分隔线（导出给需要跳过标题行的调用方）。 */

/** 行对象（列名稳定，调用方需要别的列时用 splitBoardRow）。 */
export function boardRowOf(cells) {
  return {
    task: cells[0],
    status: cells[1],
    profile: cells[2],
    apply: cells[3],
    branch: cells[4],
    updated: cells[5],
    hint: cells[6],
  };
}

/**
 * 解析整张看板表 → { headers, rows }。
 * headers 为第一条 `|` 行的列名（没有则空）；rows 跳过表头/分隔线/空任务。
 */
export function parseBoardTable(text) {
  const table = String(text ?? '').split('\n').filter((line) => line.startsWith('|'));
  let headers = [];
  const rows = [];
  for (const line of table) {
    const cells = splitBoardRow(line);
    if (isBoardHeaderOrSeparator(cells)) {
      if (headers.length === 0) headers = cells;
      continue;
    }
    rows.push(boardRowOf(cells));
  }
  return { headers, rows };
}

/** 读工作区全部看板分片（含遗留 tasks/board.md）的行，保持分片顺序。 */
export function readBoardRows(ws) {
  const rows = [];
  for (const src of readBoardSources(ws)) {
    let text = '';
    try {
      text = fs.readFileSync(src.file, 'utf8');
    } catch {
      continue; // 单个分片损坏不影响其他
    }
    for (const row of parseBoardTable(text).rows) rows.push({ ...row, slug: src.slug ?? null, file: src.file });
  }
  return rows;
}
