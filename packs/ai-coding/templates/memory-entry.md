---
id: M-YYYYMMDD-scope-slug               # 稳定 id，不随文件名改
date: YYYY-MM-DD
scope: backend|frontend|mobile|tooling|infra|shared
tags: [keyword1, keyword2]              # 3-5 个关键词，检索辅助
areas: []                               # 建议填：模块/路径 glob，如 [phm/**, kafka-common/**]
symptoms: []                            # 建议填：错误文本/方法名/配置键（可复制的那一段）
symptom_key:                            # 建议填：归一化关键词（小写、去版本号），同一 scope 内唯一
pinned: false                           # 高风险条目置 true，不自动降温（上限 6 条）
last_used:                              # 由 memory_index.py touch 维护
use_count: 0
status: cold                            # 新条目默认 cold；被实际读取/复现后由 touch 升 hot
confidence: single                      # single=一人一次；team=第二个任务或第二台机器也命中
supersedes:                             # 合并旧条目时填旧 id，旧条目自动 retired
source_task:                            # 产出这条记忆的任务（metrics 用）
---

# <标题：一句话描述根因机制>

## 症状（怎么爆的）

- 关键报错/日志片段（可复制）：
- 触发条件（操作序列/环境特征）：

## 根因（为什么会发生）

- 底层机制/不变量被破坏点：
- 为什么以前没暴露/这次才暴露：

## 修复（怎么修）

- 关键改动点：
- 取舍与约束：

## 适用范围（团队通用还是个人环境）

- **影响谁**：<整个仓库 / 某个模块 / 只有我这台机器>
- **能否复现**：<换一个人按上面的命令能否复现；只有本机设置才复现的，不写共享记忆>
- **流程优化排除**：<tooling/infra/shared 必填：改了/该改哪个脚本·门禁·模板·命令·规则；确无可行改动写「无」+ 理由>

## 防复发措施（怎么防复发）

至少落到以下之一，给出具体文件路径/检查项名：

- **静态约束**：lint/脚本扫描规则（命令/规则名/匹配模式）
- **测试约束**：新增/补正的测试（用例名、覆盖边界）
- **契约约束**：Agent 定义/命令模板/流程步骤更新
- **验证约束**：纳入验证脚本的检查项（步骤名/脚本路径）

## 复发检测（机器怎么抓）

- 命令：
- 预期输出/判定：
