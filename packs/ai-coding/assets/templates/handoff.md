# Handoff — {{task}}

> 阶段交接摘要，不是需求全文。Worker 只读本文件 + 「读取清单」中的 文件:行范围。
> **预算：≤150 行 / ≤6K 字符**。超了说明该把细节写回 deliverables，而不是搬进 handoff——
> 这是每个 Worker 的必读，每多 1K 每个 Worker 都要付一次。
> 由 PM 在每次派发前更新；归档时随本轮材料保留。

## 当前阶段

- 阶段：propose / apply
- Profile：{{profile}}
- 轮次：R{{round}}
- 下一步：<谁做什么，一句话>

## 本轮目标与决策

{{desc}}

- 已确认决策：D-xx — <结论>（≤5 条；完整原文见 requirements.md，不在此复制）
- 验收标准：AC-xx — <摘要>（逐条在 proposal.md / requirements.md）

## 读取清单

> 只认 `文件:行范围` 或 `文件§章节`，**禁止写「全文」**（≤300 行的小文件除外）。
> 行号由 Worker 现场取：`python3 .harness/scripts/doc_index.py <文件>` 或 `grep -n '^## ' <文件>`。
> 参考材料在 `inputs/INDEX.md`（存在时先读索引；图片用 `read_image` 查看）。

| 文档 | 章节 / 行范围 | 谁需要 | 用于回答 |
|---|---|---|---|
| requirements.md | §1 REQ-xxx~REQ-yyy | BA/SA/RR/Dev | 要实现什么？ |
| design.md | §7 数据设计 | Dev/CR | 表结构怎么变？ |
| inputs/INDEX.md | 全文（小文件） | PM/BA/SA/RR/Dev | 有哪些参考材料？ |

## 改动范围与验证

- 提交纪律：只用本机 git 身份提交；**禁止** `--author`、禁止改 `user.name` / `user.email`（author 用于归属与审计）
- 仓/目录：
- 实际改动：<见 dev-log.md>
- 验证命令：`<命令>`（成功判据：exit 0 / 关键日志片段）
- 已知风险：<≤3 条>

## 回看（打回 / 返工时填）

> 打回时把**原始问题原文**摘 ≤3 条放这里，Worker 不再去翻上一轮报告全文。
> 只有回看段不足以判断时，才允许按 core §10 定点读上一轮文件（单次 ≤200 行）。

| # | 原始问题（原文） | 来源 | 要回答什么 |
|---|---|---|---|
