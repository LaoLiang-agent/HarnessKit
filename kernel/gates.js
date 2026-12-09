// 门禁的“旧格式正文识别”：commands / state / advance 共用这一份实现。
//
// 背景：审批 1 与 proposal 定稿以前各自在三个模块里复制正则，写法一变就有模块失配
// （审批 1 在 commands 认、state 不认之类）。新流程用 `/hk approve` 写结构化记录
// （kernel/verdicts.js），这里只服务老文档/老工作区的兼容读取，保持三处行为一致。
import { gateValue } from './verdicts.js';

/** `审批 1：通过` / `审批1: PASS` / `**审批 1**：通过（日期）` 等旧写法。 */
export const APPROVAL1_RE = /审批\s*1[^0-9\n]{0,20}(通过|PASS)/i;
/** proposal 状态行 `> **状态**：approved`（允许加粗/反引号/日期后缀）。 */
export const PROPOSAL_APPROVED_RE = /状态[*＊]*[:：][ \t]*`?approved(?![\w-])/im;
/** fix 直通质量门旧写法：`裁决：轻量` / `裁决: --full`（允许 `light|full`）。 */
export const QUALITY_GATE_RE = /裁决[*＊]*[:：][ \t]*`?(轻量|light|--full|full)(?![\w-])/i;

export function legacyApproval1(text) {
  return APPROVAL1_RE.test(String(text ?? ''));
}

export function legacyProposalApproved(text) {
  return PROPOSAL_APPROVED_RE.test(String(text ?? ''));
}

/** proposal 定稿状态：记录优先，缺失时看旧状态行。 */
export function proposalState(ws, task, proposalText) {
  return gateValue(ws, task, 'proposal', legacyProposalApproved(proposalText) ? 'APPROVED' : null);
}

/** 审批 1：记录优先，缺失时看旧正文标记。 */
export function approval1State(ws, task, proposalText) {
  return gateValue(ws, task, 'approval-1', legacyApproval1(proposalText) ? 'APPROVED' : null);
}

/** 质量门裁决：记录优先（LIGHT/FULL），旧正文兜底。 */
export function qualityGateState(ws, task, bugfixText) {
  const m = QUALITY_GATE_RE.exec(String(bugfixText ?? ''));
  const legacy = m ? (/^(轻量|light)$/i.test(m[1]) ? 'LIGHT' : 'FULL') : null;
  return gateValue(ws, task, 'quality-gate', legacy);
}

/** 质量门旧正文 → LIGHT | FULL | null（不读记录；供记录缺失时的兼容判断）。 */
export function legacyQualityGate(bugfixText) {
  const m = QUALITY_GATE_RE.exec(String(bugfixText ?? ''));
  if (!m) return null;
  return /^(轻量|light)$/i.test(m[1]) ? 'LIGHT' : 'FULL';
}
