# Changelog

All notable changes to Harness Kit are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-27

### Fixed

- **模型配置和运行记录只显示模型 ID**：模型下拉现在优先显示模型名（空名回退 ID），
  实际保存和调用仍用模型 ID；运行记录的模型列也优先显示模型名。
- **DSH 0.4.0-rc.1：升级后 Host 启动崩溃**：0.4 移除了 `Workspace.path`，工作区目录改由
  `ctx.workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 提供。旧代码在
  面板自动续接、`/harness-kit/state`、空闲压缩和工作区开关接口中读取 `w.path`，拿到
  `undefined` 后抛 TypeError，导致 Host 退出、插件被禁用。现在统一走兼容 0.3/0.4 的目录
  解析，并补无 `path` 的 0.4 Workspace 回归测试；`engines.dsh` 放宽到 `>=0.2.0 <0.5.0`。
  同步更新 0.4 默认压缩阈值估算（0.9 / 32768，不再扣输出上限）。
- **任务还在返工却提示「审批 1 等待人工审批」**：看板 `Profile` / `Apply进度` 为空时，
  `taskProgress()` 只能按产物文件推断阶段；`readiness-report.md` 已存在即使 `ready`
  门禁是 `BLOCK` 也会把「就绪评审」算完成，把下一步推导成等待审批 1。现在无 Apply 链时
  的「就绪评审」/「就绪自评」会同时读 `ready` 门禁，`BLOCK` 不算完成，不再误报审批。
- **运行记录把“等用户回答”算成活跃时间**：`ask_user_question` 会阻塞在 turn 里等用户，
  旧统计按 `turn/start → turn/end` 累加 `activeDurationMs`，于是 PM 等一条审批回答
  10 小时 47 分钟也被算成“活跃”，整任务的 13 小时墙钟被误读成 PM 的工作时间。
  现在从活跃时间中扣除 `ask_user_question` 等用户回答（多个提问按等待区间并集），
  单列为 `userWaitMs`，面板在耗时旁显示“等用户”；墙钟与合计的定义不变。
  文档同步说明了活跃/墙钟/等用户三个口径。
- **运行记录的 Agent 顺序按标签字母排，和实际启动顺序不一致**：现在除 PM 固定最前外，
  按每个会话在任务窗口内的首次事件时间升序展示；时间相同才用标签作稳定兜底。
- **DSH 0.3.x：`apply_patch` 绕过红线守卫**：DSH 0.2.3-alpha.2 起默认提供 `apply_patch`，
  它只有整段 `input` 补丁文本、没有 `file_path`；旧守卫只拦截 `edit` / `write` 的
  `file_path` 和 `bash` 写入，规划未审批时仍可通过它改源码区。现在会解析
  `Add / Update / Delete File` 与 `Move to` 的目标路径，逐个按源码区红线检查。
- **DSH 0.2.2-rc.3+：子智能体模型路由自动授权失效**：`subagent/model-selection-policy`
  事件已停用，DSH 改为派发时读取 Host 的 `subagentModelSelection.allowedRoutes()`。
  现在把 `kit.json` / 本机映射收集的路由并入 Host 的
  `subagent-model-selection-settings` 设置（保留已有路由，用户显式关闭时不强开），
  并在 `agent/created` 和轮首 `pre-step` 补授权；旧版 DSH 仍回退追加原事件。
  同步修正派发提示中已经失效的“会话级授权”说法。
- **DSH 0.3.x：`connection.admit()` 成功值解包错误**：现在从 `{ peer }` 取实际
  `PeerScope` 再传给自管理 handler，返回结构异常时 fail closed；正常经 `webServer`
  已带 Peer 的路径不受影响。
- 更新 `docs/DETAIL*`、`docs/ONBOARDING-NEW.md` 与 README 的兼容范围和验证版本，
  去掉仍写着 `<0.3.0` 的旧声明。

## [0.3.16] - 2026-12-17

### Fixed

- **上下文压缩在轮次中异步改会话，导致会话打开报 `turn/end crosses an open compaction`**：空闲巡检在
  `compactNow` 返回 busy 时，原来会退回到不经过 agent loop await 的 `compactRegion` 直接压缩。摘要期间
  agent 仍继续写 step/assistant 事件，surface 变化让摘要失败，`compaction/end` 在 `turn/end` 之后才落盘，
  新版 DSH 的 v4 校验会因此拒绝加载整个会话（2026-12-16 fix-data-fabric-makeup-bug 实测）。
  现在忙时只记 `busy` 并跳过，等下一轮 `agent/pre-step`（await）或空闲后的 `compactNow` 再压；补了
  「忙时不允许带外调用 `compactRegion`」的回归断言。

### Removed

- **CodeGraph 集成整体移除**：`check_codegraph.py`、`lib.py`/`harness_init.py` 的 CodeGraph 安装与
  计划字段、`/hk-init` 的索引生成步骤、PM 开工前置检查、BA/SA/CR 的 `codegraph explore`
  读取项、`/hk-doctor` 的环境探测，以及生成根 `AGENTS.md` 中的 L3 行与 CodeGraph 指引全部删除。
  任务 worktree 没有索引导致查询必然失败，预检索引却占用约 600MB 并出现过损坏卡死；历史
  CHANGELOG、memory 与归档记录保留。旧工作区的物化脚本 `.harness/scripts/check_codegraph.py`
  与 `.codegraph/` 索引由使用方自行清理。

## [0.3.15] - 2026-12-15

### Fixed

- **review 模式下 fix 直通任务被提示运行 `/hk-apply`，执行后报「缺少 proposal.md」**：PM 角色定义的
  review 续接说明改为区分任务类型——`/hk-apply` 只服务全流程任务，fix 直通任务由人在会话中直接回复
  “通过”/“继续”；`/hk-apply` 的缺 `proposal.md` 报错识别到 `bugfix.md` 时也会给出这一指引。

## [0.3.14] - 2026-12-13

### Added

- **看板完整性守卫（`kernel/board-guard.js`）**：写入、同步、体检共用一套规则识别「被写坏的看板」——
  透明加密密文（`%TSD-Header-###%`）、NUL 字节/二进制、以及相对 HEAD 丢行。`/hk-doctor` 新增
  「看板完整性」与「透明加密」两行：后者扫描 `.harness` 里以 `%TSD-Header-###%` 开头的共享文件，
  直接指出这台机器需要把工作区（或 `git.exe`/`node.exe`）加入企业加密客户端白名单。

### Fixed

- **DSH 0.3.0 面板路由全部 500，插件“打不开”**：0.3.0 移除了
  `connection.requestRejection`，`guardPanelHandler` 因此对每个 `/harness-kit/*`
  返回 500，面板一直停在“加载失败”。现在优先使用 webServer 准入后传入的 `peer`，
  自管理 handler 走 `connection.admit()`，0.2.x 回退 `requestRejection()`；
  `engines.dsh` 同步放宽到 `>=0.2.0 <0.4.0`（0.3.0 正式版不再被 `<0.3.0` 拒绝）。
- **DSH 0.3.0 冷会话上下文压力丢失**：`sessionQuery.inspectSession` 被移除后，
  归档指标里非 live 会话的 `contextPressure` 一直是 `null`。改为读
  `observeSession` 的 `contextPressure` wire 投影（用完释放 observation 租约）；
  0.2.x 仍回退 `inspectSession`。
- **企业透明加密让看板从 8 行变成 1 行，`/hk-sync` 把截断推给全队**：`b72e582` 里
  `tasks/liangjingjie/board.md` 从 4576 字节（表头 + 8 行）被提交成 80 字节单行。根因是
  Windows 机器的透明加密客户端（文件头 `%TSD-Header-###%`，ipguard/wintsd 一类）让 git/node
  读到密文或半写入内容：12-04 曾把 22 个文件当密文提交、18 秒后又变回明文；12-09/12-10 的看板
  则是「明文 + 2078 个 NUL」。08:55 归档 `apps-component-phm-device` 时 `updateBoard` 读到的是
  0 字节文件，走「新行」分支只追加一行、没有表头，08:56 的 `git add -A` 把它提交推送。
  现在：`updateBoard` 遇到密文/NUL 看板**拒绝写入**（错误回显到 `/hk-fix`、`/hk-new`、`/hk-propose`、
  `/hk-archive` 的结果里），空文件按 7 列模板重建、无表头分片先补表头再写；`syncAssets` 在
  `git add` 之前校验看板（加密/NUL/丢行），命中即拒绝提交并给恢复命令（确需删行用
  `--allow-board-loss`），`commitArchiveAssets` 同样不提交坏看板。丢掉的 6 行已从 `b72e582^`
  明文段恢复。

## [0.3.13] - 2026-12-11

### Fixed

- **轮首压缩的区间把系统提示算进去，每次都抛错**：`selectTurnStartRange` 取「最后一个
  turn/start 之前的全部节点」，首个节点就是系统提示；DSH 只允许用 `system/message`
  覆盖 surface node 0（`dsh-session` 的 `assertSystemHeadRewrite`），摘要不是
  `system/message`，于是 `compactRegion` 直接抛
  `surface replace: node 0 holds the system prompt …`，被 catch 成 `lastAttempt=error`。
  工作区里 `turnStartCompact: true` 一直开着，但这条路径实际 0 次成功。
  现在对齐 DSH 自己的 `selectCompactableRange`：node 0 是系统提示（或事件读不到）时不进区间，
  区间从它之后开始；忙时回退的区间压缩走同一条路径，一并修好。

- **压缩完 10 分钟又把摘要再摘要一遍**：空闲看门狗的超预算判断读的是
  `contextPressure`（上一次请求的用量），压缩后到下一次请求之间它一直是旧的高值。
  2026-12-10 R5 实测：09:14 压完 222K → 75K，09:24 冷却一到守卫仍看到 222K，又调了一次
  `compactNow`，可折叠的只剩上一份摘要本身（folded 3,393 ≈ 13,000 字符的摘要）。
  现在超预算判断优先用 `measure()` 的 surface 实测值，并记住「上次压缩时最后一条
  assistant 消息的 seq」——没有新产出就不再压；轮首压缩用同一条判断。

- **压缩服务被 `isolate` 隔离在预设作用域，根上下文永远取不到**：DSH 的 standard 预设把
  `compaction-basic` / `command-compact` / `tool-result-pruner` 放在
  `isolate: { compaction: true, toolResultPruner: true }` 的组里
  （`dsh-web-app/presets/standard.patch.yml`），隔离后的实例只对预设内的消费者可见——插件根
  `ctx.get('compaction')` 恒为 undefined，所以设置页显示「已启用」而 HK 一直记 `service-missing`。
  `resolveServices` 现在优先走 `agentPresets.serviceFor(agent, name)`（专为隔离服务准备的解析入口），
  再退回 `agent.ctx`、插件根；记录里新增 `serviceSource`（preset/agent/root）说明这次从哪一级拿到，
  `/hk-doctor` 的 service-missing 行会写「已试作用域」。

- **规划锁只认看板行，别人刚建的任务仍会把所有人锁死**：R6 被
  `apps-component-phm-alarm-2` 拦下时，该任务只有 `tasks/claims.json` 的认领记录
  （负责人 liangjingjie），成员看板分片还没同步到本机，归属查不到 → 落到「归属不明」
  按保守策略锁住全部 `services/`。现在归属同时看成员看板分片与 claims 认领，并按
  「本机成员标识组」（slug / 展示名 / git user.name / OS 用户名）比对——认领人与
  成员目录不同名（leo ≠ liangjiahui）也能判对；两路都没有的才继续保守锁，
  认领被 `by:null` 释放的任务同样回到保守锁。

## [0.3.12] - 2026-12-10

### Fixed

- **轮首压缩钩子其实从未注册过**：整段被 `ctx.inject(['compaction','tokenMeter'])` 门控，
  而 `compaction` 是「按上下文加载一个」的实现，从插件根上下文取不到时 inject 永不回调——
  钩子没注册、`services:false` 心跳照写，于是 11-30 ~ 12-09 的每个任务都是 0 次压缩，
  却看不出任何异常。现在**无条件注册** `agent/pre-step` 钩子，服务改为在调用时用
  `resolveServices` 从「会话自己的 `agent.ctx`」取、取不到再退回插件根。
  实测依据：最近一周 14 个任务 1.95B 缓存读取里，22%（435M）是「平均上下文超出 20% 预算」
  的部分，正是压缩该吃掉的开销；同期 DSH 自己的压缩事件自 11-24 起为 0。
- **巡检心跳能指出是哪个服务不可见**：`compact-tick.json` 的 `services` 从布尔改成
  `{agents,sessions,compaction,meter}`，并新增 `agentServices` 记录「根级看不到、会话级能看到」
  的命中数；`/hk-doctor` 的巡检行同步显示（如 `compaction❌（会话级 2）`），
  压缩记录里的 `service-missing` 也会点名缺的是哪个服务。

### Added

- **门禁判定改为结构化记录（`/hk verdict`）**：`/hk apply` 的就绪门禁与 `/hk close` 的测试报告门禁
  只读 `.harness/deliverables/<任务>/verdicts.jsonl`，不再解析报告正文——正文怎么写都不影响判定，
  从根上消除「结论已 PASS / 人已验收，却因写法被误判 BLOCK」（12-01 首行加粗、12-08 标题带注解、
  12-09 人工验收段首行说明词 + 下文引用历史 BLOCK）。RR/TE 收尾运行
  `/hk verdict ready|test-report PASS|BLOCK --task <任务> --evidence <产物>`；人工验收放行由 PM 用
  `--by human --note "日期 + 原 BLOCK 原因"` 写记录。记录只收判定元数据（不含原始 session id、对话
  引文、绝对路径，这些只落本机 `.harness/local/verdicts-audit.jsonl`）；它是流程状态，归档时随活目录
  删除、不进 `_archive`（归档后以归档报告正文为人读权威）。老工作区无记录时按正文 PASS 采纳一次
  （`source=legacy`），正文 BLOCK 不采纳，避免留下陈旧 BLOCK 记录。

- **定稿与审批 1 改为命令记录（`/hk approve`）**：`/hk approve proposal|approval-1 --task <任务>` 是人工门的唯一
  写入点——同时把 proposal 状态行改为 `approved` / 追加「审批 1：通过（日期）」给人看，并写 `verdicts.jsonl`
  记录（记录优先，正文写近义字样不再影响判定）。`/hk propose`、`/hk apply`、源码区红线守卫与自动续接引擎共用
  `kernel/gates.js` 一份读取逻辑（记录优先、旧正文兜底采纳），不再各存一份正则，避免“修了命令准入、
  守卫/引擎仍不认”的漂移。

- **fix 质量门裁决记录化（`/hk approve quality-gate`）**：`/hk approve quality-gate --task <任务> --light|--full`
  （无默认值）写 `bugfix.md` 裁决行 + `verdicts.jsonl` 记录，源码区红线与归档预检都读记录（`--full` 仍强制
  真实 CR/TE 文档）；`/hk-fix --light|--full` 预声明也会落同一条记录。守卫/归档不再靠正文「裁决：轻量」字样。
- **看板行解析收敛到唯一实现（`kernel/board.js`）**：panel / commands / advance / worktree / state / sync
  六处各写一份 `split('|')` 的时代结束；表头/分隔线识别、超列并入续接提示、补 `—` 与 `update_board.py
  parse_row` 用共享 fixtures 做 JS/Python 对拍。顺带修掉“无表头分片整张被当表头丢掉”（会把别人的
  planning 任务误锁本机）。
- **面板「人工验收通过」按钮**：待归档任务可直接放行（`POST /harness-kit/approve` 写 `test-report PASS`
  人工记录），不需要记命令；归档报告正文保留原判定，确认框里说明“门禁只读记录”。

### Fixed

- **人工验收补充段的 PASS 不再被历史 BLOCK 引用带偏**：`## 结论（人工验收补充 · 日期）` 段首行写成
  「**人工验收 PASS（日期）**。」时，判定标记前面有说明词、不在行首，旧解析落到「段内最后一个标记」，
  又被下文「原 BLOCK 判定保留为历史」的引用命中，导致人已验收仍判 BLOCK、无法归档。现在结论段首行
  只要出现一种判定标记就以它为准（首行同时提到 PASS 和 BLOCK 仍按原兜底保守判）。
- **归档不再在错窗口收尾**：`/hk-archive` 的执行会话 ≠ 任务主会话时，结果明确提示；全流程的
  Spec/Memory 收尾剧本改发到任务主会话（主会话未打开时留在本窗口并带醒目警告）。面板任务动作在
  绑定会话不在线时改为「先打开绑定会话再执行」，不再回落到当前打开的窗口。
- **资产同步不再把冲突标记写进历史，claims 也不再堆空行**：`tasks/claims.json` 反复出现的空行来自
  纯追加三路合并——`split('\n')` 的尾空串被当成内容，每合并一次就在追加行之间插一个空行，越积越多；
  冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`）则是提交前没检查未解决冲突，被 `git add -A` 一并写进
  了共享历史（12-07 起远端一直带着标记块，于是每次拉取都再冲突一次）。现在合并按 base 定版面、
  追加侧不引入空行（JSONL 一律不留空行，Markdown 索引只保留原有段落分隔）；拉取冲突逐文件确定性合并，
  `claims.json` / 看板分片 / `kit.json` 不再被同批其它文件连累成整批转人工；提交前扫描暂存区，
  追加日志类文件就地修好再提交，其余文件阻止提交并撤销暂存，避免标记再次进历史。

### Changed

- **新建任务弹窗把「为什么不能点」和「还差哪一步」写在明处**：任务名输入中文或非法字符时输入框
  变红并说明只能用英文、数字、`-`、`_`（附「清空任务名，改用自动起名」），「立项」按钮旁直接显示
  禁用原因（缺描述 / 任务名非法 / 上传中），不再是无提示的灰按钮。工作区浏览里勾选文件后，
  「添加所选」高亮为主按钮并提示「已勾选 N 项，还没加入」；参考材料区区分「已加入 N 项」与空状态
  引导；收起浏览会先提示未加入的勾选，直接立项也会兜底带上，不再静默丢参考材料。

### Changed

- **记忆改分层：通用法则 + 按域视图 + 分域配额**（替换「全局 30 条 hot 榜单」）：`.harness/rules/engineering.md`
  放跨模块必守的通用法则（每次必读、不参与排名），`memory/index.md` 变成路由表，分域视图在
  `memory/views/<scope>.md`——任务只读相关域，PHM 这类模块专有记忆不再挤占全局槽位。hot 配额按使用密度
  分配（backend 12 / frontend 8 / mobile 6 / tooling 10 / infra 8 / shared 5），新条目默认 cold，
  排序分 = pinned > 使用次数 > 新鲜度 > confidence > 有 areas；`memory_index.py add` 强制校验 + 确定性查重
  （symptom_key/symptoms/tags/areas/标题，疑似重复给合并建议或 `--supersedes`），`search` 在 hot+cold 上打分，
  `touch --from-reads` 从读取记录批量保活。`/hk-init` 会物化 `memory/views` 骨架与 `rules/engineering.md`。 `memory/README.md` 增「升级须知」：≤0.3.11 的旧脚本只认平表索引，升级前必须先 `sync` 再归档，否则 `--finish` 会报 `entry missing from indexes`。

### Added

- **记忆指标（只收数字）**：归档快照新增 `memory` 段（注入字符 = 通用法则 + 路由表、引用条目数、本任务新增
  条目、读数），面板任务洞察摘要显示「记忆注入 N 字符 · 引用 M 条」，`/hk-doctor` 增「记忆资产」行
  （hot/配额、零使用率、超配额点名），`memory_index.py stats --json` 输出资产级指标并可选写入本机趋势
  `.harness/local/memory-stats.jsonl`；读过的条目只记文件名到本机 `local/memory-reads.jsonl`，不进共享资产。

## [0.3.11] - 2026-12-09

### Fixed

- **任务运行统计按任务时间窗采集**：同一会话连续做多个任务、或 `/hk-archive` 在别的老会话里补敲时，
  指标不再把该会话的整段历史算进本任务。窗口起点取任务目录创建时间（退回 `claims.json` 首次认领时间），
  窗口内没有活动的会话整行丢弃；主绑定窗口内无活动时，真正的任务会话才标 PM。归档也不再覆盖已有
  会话绑定（只在任务从未绑定时登记）。修复 `phm-fix-ai-dignosis-R2` 归档快照把 11-18 老会话的
  21 天历史、别的任务 13 个子代理串进本任务（19 行/3330 步/9.4M token → 4 行/349 步/74.3 万 token）。
- **归档收尾的门禁失败不再吞掉真因**：`/hk-archive <任务> --finish` 在 `spec_lint` / memory 索引检查
  未通过时，文案引用了从未定义的 `pythonFailureDetail`，`ReferenceError` 顶替了真实失败原因，收尾记录
  也来不及写 `waiting`（Windows 用户归档时只看到 `pythonFailureDetail is not defined`）。现已补齐该
  辅助函数（stdout/stderr 尾部，限 20 行），并给 `--finish` 加兜底：任何意外异常都落成
  `waiting: error` 的可重试记录，会话里给出原文。

## [0.3.10] - 2026-12-08

### Fixed

- 归档预检的结论解析支持标题括号注解：`## 结论（人工特批，2026-12-08）` 这类带日期/缘由的标题现在被当作
  最后结论段（此前不识别，判定回落到上一条 BLOCK，人或 PM 已审批却无法归档）；`## 结论与建议` 这类
  非注解标题仍不算结论段。
- **定稿后看板保持 PENDING**：bootstrap 定稿阶段只改 `proposal.md`，不再自行用 `update_board.py` 把看板置
  `IN_PROGRESS`。propose 接力边只认 `PENDING`，提前改状态会让自动续接引擎扫描不到动作、任务静默停住；
  `/hk-propose` 会自动置 `IN_PROGRESS`，误改后改回 `PENDING`，引擎下一轮（≤7s）自动接力。

### Changed

- 角色与 handoff 模板明确提交身份硬性约束：只用本机 git 身份提交，**禁止** `--author`、`git -c user.name/user.email`
  或改 `user.name` / `user.email`；author 用于 blame、贡献统计与审计，避免 `harness-dev` 这类占位身份进入共享历史。

## [0.3.9] - 2026-12-07

### Changed

- **收尾收敛成一条链：归档 → PM 合并 Spec/Memory → `/hk-archive <任务> --finish`**。
  归档现在只做「推任务分支 + 归档文档 + 写收尾记录」，不再抢跑资产同步、也不再尝试释放工作树；
  `--finish` 一次完成门禁（`spec_lint` / memory 索引）、资产提交/变基/推送（与 `/hk-sync` 同一套门禁）、
  工作树解绑并清记录；PM 合并完在 `local/finish-ready/<任务>` 留信号，自动续接引擎看到即执行（`autoAdvance:false` 时退化为面板一条可点提醒）。释放只解绑、**不删除本地任务分支**，也不再判断分支是否已合入
  （squash merge 之后祖先关系不成立，旧逻辑会让「已归档但台账仍绑定」永久挂着）。
  面板删掉「已归档但台账仍绑定」「先同步再确认」两条提醒（以及原计划中的交付灰条）：
  只有收尾停住（资产推送失败 / 工作树脏）才出现一条 `--finish` 提醒，正常收尾中不打扰。
  `--finalize` 保留为别名；`assets.autoSync=false` 时 finish 不替人 push，要求先 `/hk-sync`。
- **移除 `worktree.integration=local`**（设置页“本地合入基线：只在本机合并，不推送”）：该模式
  的产物只存在于一台机器上，团队看不到、工具也不记得要推。老配置按 `push` 处理，`/hk-doctor`
  会点名；需要一次性本地合入用 `/hk-archive <任务> --merge`。`targetSync` 不再出现在设置页，
  只影响 `--merge` 的基线对齐。

### Added

- **读重复观测（只记录，不拦截）**：`/hk-doctor` 新增一行「读重复：N 次 / 重复 M 次（占读字符 X%）」，
  归档指标 `metrics/R*.json` 每人多一项 `readDup`（只有数字，不含路径与内容）。
  口径：同一路径请求区间与历史区间重叠 ≥80% 记重复；`write`/`edit` 同路径后清空、
  `compaction/prune`/`summary` 后整体清空（被裁掉的内容再读是合理的）。
  实测价值：按这个口径，`phm-ai-dignosis` 的重复读只占读字符 7%（RR 13%），
  三个 PM 会话 0–5%——此前按「忽略 DSH 裁剪」的粗算得出 27% 是错的，因此**不做拦截**。

### Fixed

- **`/hk-fix --base` 首次运行就参与工作区分配**：此前顺序是先分配工作区、后落盘
  `analysis-base.json`，第一次带 `--base` 时主树仍按 kit 基线判定占用，要重跑一次才生效
  （`/hk-new` 的顺序是对的）；GUI 快速修复弹窗里选的分析基点会白选。现在与 `/hk-new` 对齐：
  先把任务基线落盘并建专属分析区，再分配工作区。
- **工作区裁决不再变成死胡同**：`/hk-fix` 拒绝分配时，把本次刚物化的任务目录回滚掉，
  否则两个选项重跑都会撞「活目录已存在」（2026-12-07 实测）；选项行同时带上原来的
  `--file` / `--base` / `--full` / `--light`，材料和人声明过的基线不丢。
- **工作区裁决文案与现场信息**：标题「不开发工」改为「不自动开工」；「主工作树现场」补一行
  `基线：<分支>`（判定用的是任务 `--base` 时也显示该值），和当前分支对照就能看懂为什么算占用。
- **面板「提交并同步」能推送已提交未推送的资产**：同步预览原先只看工作区 `git status`，
  本地提交还没 push 时弹窗三个列表全空、按钮禁用——顶栏明明写着「本地领先」，却没有任何入口推送。
  现在预览同时返回领先/落后提交数；空勾选且领先时按钮变成「推送 N 个本地提交」，宿主收到空数组
  只做 pull + push、绝不 `add -A` 误提交未勾选文件；工作区还有脏文件时明确拒绝并点名。
- **压缩链路不再全线静默**：三次任务（PM 峰值 40.6 万 / 58 万 / 52.7 万，预算均 20.9 万）
  跑完都是 0 次压缩，而本机连一条检查记录都没有——「钩子没投递」「函数半路退出」
  「检查过但没压」三种情况在磁盘上完全一样。现在三处都留痕：轮首钩子进到 HK 工作区就写
  一条 `hook-fired` 心跳（后续真实原因覆盖它，仍是 `hook-fired` 说明半路夭折）；空闲巡检
  每 30s 打点、计数有变化或间隔满 5 分钟才落盘 `compact-tick.json`（绑定 / 在线 / 超预算 /
  已压几个会话，没有心跳即定时器没跑；单次巡检实测 0.2 ms，空闲工作区每天 ~288 次小写入）；
  检查记录不再要求任务绑定——Worker 会话按会话指纹（`session:<6 位 sha256>`）落记录，
  `/hk-doctor` 的「上下文压缩」行改为显示全工作区最新一条（含按会话的记录）与巡检心跳时间，
  新增 `hook-fired` / `no-session` / `disabled` / 服务不可用四种原因。
- **轮首压缩的会话解析多一级兜底**：`agent/pre-step` 的契约只保证 `{ id }`，此前只从
  `agents` 注册表换回完整 Agent，注册表里没有就整条静默跳过；现在再退一级到 `sessions`
  会话库（只按 id 就能取），仍然失败才记 `no-session`。钩子异常也不再被空 catch 吞掉，
  会写进宿主日志。

- **纯追加文件的冲突不再转人工**：`tasks/claims.json`（认领记录）、`memory/index.md`、
  `specs/_index.md` 与归档 `rounds.md` 在面板「拉取」时只对 `kit.json` 做确定性合并，
  两边各追加自己的行就会报「本地未提交改动与远端冲突」——认领记录是每人一条追加，属于
  可确定性合并。现在拉取与 `/hk-sync` 共用同一套合并：`kit.json` 结构合并、成员看板分片
  按行三路合并、纯追加文件按行并集（保留 base 行、补双方新增行、去重），合不了才回滚转人工。
  面板拉取还有一处细节：合并前先判断所有冲突文件是否都能合，避免只合了一半就报错。

## [0.3.8] - 2026-12-03

### Fixed

- **规划锁按成员作用域**：此前 `.harness/deliverables/` 下任意任务缺「审批 1：通过」，整个工作区的
  `services/*`、`e2e/` 就全部锁死——共享资产仓库里别人的草稿会把所有成员一起卡住（实测一个 PENDING
  任务锁住了队友已审批任务的 Dev）。现在按 `tasks/<slug>/board.md` 的归属判定：只锁本成员自己
  （或没有看板行、归属不明）的未裁决任务；拦截提示点名卡住的任务与缺失的记录，`/hk-doctor` 的
  Bootstrap 红线行同时列出「其他成员的规划中任务（不锁本机）」。
- **记忆文件编码兼容**：Windows 上用 PowerShell 重定向/`Add-Content` 写出的 memory 条目默认是
  GBK 或 UTF-16，归档收尾的 `memory_index.py check` 会抛 `UnicodeDecodeError`，而面板只显示
  traceback 前 12 行、真正原因被截掉。现在 `check` 会点名具体文件并提示运行新增的
  `memory_index.py encode` 一键转成 UTF-8（`sync`/`cool`/`touch` 读取时也会自动转码），
  任何无法解码的文件都只输出一行原因、不再打印 traceback；归档门禁的报错改为保留 traceback
  末尾（原因行）而不是开头。另外 `check` 报 hot 超限时会给出降温命令`memory_index.py cool --days 60 --max-hot 30 --apply`（归档漏跑 cool 时人不用猜）。
- **rebase 状态不完整时的恢复**：Windows 端索引被 Windows 非法路径搞坏后，`.git/rebase-merge`
  可能只剩空壳（缺 `head-name`），`git rebase --abort` 永远失败——0.3.7 的自愈因此报
  「自动修复失败」。现在 abort 失败会回落 `git rebase --quit`（只清状态、不动工作区文件），
  再尝试切回原分支；仍有未解决冲突文件时不自动提交，而是给出逐文件命令（保留本机版本 /
  保留远端版本 / `git add` / `git switch <分支>`）。另外新增 detached HEAD 守卫：
  不在任何分支时同步/拉取直接拒绝，避免把分离的提交推到远端。

## [0.3.7] - 2026-12-02

### Fixed

- **`kit.json` 的删除不会再被同步/提交出去**：`/hk-sync`、面板同步与归档资产提交前都会检查
  完整性——工作区缺失、或删除已暂存时直接拦下，并给出
  `cd .harness && git checkout HEAD -- kit.json`（HEAD 里也没有时给出从删除提交的父提交恢复）
  的具体命令；此时 `/hk-sync` 不再报「尚未初始化」引导重跑 `/hk-init`（那会用默认配置覆盖
  团队配置）。2026-12-02 事故：资产仓库里一个含半角冒号的 Windows 非法文件名让 Windows
  端索引重建中断，`kit.json` 显示成「已删除」（幻影删除），归档收尾的 `git add -A` 把
  它当真删提交推走，其他机器拉取后全部变成「未初始化」。
- **被中断的同步能自愈**：上次同步被关闭（或外部 git 工具打断）后 `.harness` 会卡在
  rebase 中途，面板提示「资产同步冲突已中止回滚」但点「拉取/提交并同步」都没反应；
  现在同步与拉取会先自动 `git rebase --abort` 回到中断前状态再继续（手工解到一半的冲突
  改动不再保留，已提交历史不变），失败时给出可复制的命令。工作区被 `sparse checkout`
  排除成部分检出时（外部工具留下的配置），也会在同步前自动关闭并恢复完整工作区；
  只配了 `core.sparseCheckout=true` 但工作区完整时不再误拦。
- **`kit.json` 冲突改为结构合并**：`/hk-sync` 与面板「拉取」遇到 `kit.json` 文本冲突时，
  按「本机优先、远端新增键/子工程保留」做 JSON 结构合并（`sources` 按 name 并集），
  不再中止 rebase 让人手工解冲突——手工解冲突正是上面那次丢失的起点。冲突含其它文件时
  仍按原规则转人工。
- **Windows 非法路径会被提前拦下**：半角冒号、`<>"|?*`、`CON/NUL` 等设备名、以空格或
  点结尾的路径在 macOS/Linux 上能正常提交，但 Windows 队友拉取/重建索引时会
  `fatal: make_cache_entry failed` 中断——索引停在出错路径之前，`kit.json` 等文件显示成
  「已删除」，随后任何 `git add -A` 都会把它当真删提交（2026-12-02 事故根因：一个
  `docs/… : …` 文件名让 Windows 端的 kit.json 反复“被删”）。现在 `/hk-sync` 推送前检查
  本次新增的路径并中止（`--allow-windows-paths` 可显式跳过），Windows 上的「拉取」会在
  fetch 后先看远端树、命中就不拉，`/hk-doctor` 增加「资产路径」检查点名历史里的非法路径；`kit.json` 显示成「已删除」时，守卫会直接指出是非法路径导致索引中断，而不是让你去 checkout。

## [0.3.6] - 2026-12-01

### Changed

- 设计期分析基点改为「先 fetch 再对齐」：`/hk-propose` 与 `/hk-apply` 都会对每个子工程
  `git fetch origin <基线分支>`（只拉基线一条）。镜像与任务分支基点：本地落后用
  `origin/<基线>`，本地领先或分叉保留本地（不覆盖未推送提交）；fetch 失败降级用本地基点并在
  输出里告警，不阻断流程。对 `--base` 任务，专属分析区优先生效：该仓的共享镜像在下发给
  BA/SA 的说明里标注「不用于本任务」（此前两者并列，BA/SA 可能按仓库基线分析跨版本任务）。
  propose 输出与 `/hk-doctor` 都会显示分析基线（含 fetch 时刻、
  镜像与远端跟踪引用的差距）。此前 propose/apply 全程不 fetch，BA/SA 读的镜像与新任务基点
  都停在本地基线——本地没 pull 就按旧代码分析；push 模式上线后本地基线不再被归档推进，
  这个缺口会放大。
- **归档默认改为「推送任务分支 + 人工开 MR」**（`kit.json` 的 `worktree.integration`，默认
  `push`）：归档把干净任务分支推到 `origin`（只推任务分支、不推基线），输出 forge 给的开
  MR/PR 链接，随后释放工作区并删除本地任务分支（远端保留）；基线合入由人在 MR 里完成。
  `local` 恢复旧的「本地合入、不推送」（`--merge` 只对本次生效），`off` 只归档文档
  （`--no-merge`）。推送失败中止归档、任务保持活跃且文档不归档；没有 `origin` 的仓退回本地合入。
  迁移：不再写 `autoClose`，显式关过自动收尾（`autoClose:false`）的工作区保持 `off`，其余
  升级后直接是 `push`；设置页把「自动收尾」勾选换成三选一，目标同步只在 `local` 下可编辑。
- 运行时脚本对齐改为**按插件版本执行一次**，不再要求人记得跑 `/hk-doctor --fix`：工作区在
  `.harness/local/packfiles.json` 记下最近对齐的插件版本与内容哈希，三个入口（会话第一步前、
  面板轮询 30s 节流、创建任务前）只读标记——版本没变就只补被删的脚本（几次 `existsSync`），
  不做全量比对；版本变化 / 首次 / `/hk-doctor --fix` 才全量对齐一次（差异文件先备份到
  `.harness/local/backup/`，本地改过的保留）。
- 自动刷新失败（只读盘等）或脚本被本地改动时进面板「需要你」，点「处理」即 `/hk-doctor --fix`；
  `/hk-doctor` 的漂移检查同步区分「插件写入但落后」与「本地改过」，修复提示由「重跑 `/hk-init`」
  改为 `/hk-doctor --fix`（先刷新脚本、再物化，原文件先备份）。
- Worker 收工回报加硬上限：最终消息 **≤1500 字符**、固定三段（结论 / 证据指针 / 待裁决），
  交付物正文不得搬进回报，进度不再用 `send_message` 汇报。**待裁决只列需要拍板的条目、最多 3 条**，
  超出写「另 N 条，见 `<文件>§<章节>`」；阻塞项与失败项不受字数上限约束——BLOCK 的每一项必须
  完整落进交付物的问题清单，回报给「数量 + 指针」，禁止用「待裁决：无」掩盖。PM 契约新增
  「读交付物与收回报」：只读结论、阅读索引与失败项，收到 `BLOCK：N 项` 或「另 N 条」时必须按指针
  读清单节（≤100 行）再裁决；禁止整份读 `requirements` / `design` / `impact-analysis` /
  `code-review` / `test-report`，取窗口单次 ≤100 行。**「≤3 条」只约束 Worker→PM**：对人呈报不受
  限制，PM 必须逐条列出（标注阻塞 / 可选）并附清单链接，弹窗只做二选一、不替代清单，不得截断或
  只给计数。依据 `phm-fix-health-wave` 实测：PM 上下文
  22% 花在整份读交付物、21.8% 花在 Worker 回报重放（38 条 / 21.3 万字符，且之后每一步都重放）。
- 派发自检：PM 契约新增「派发自检」——`provider` / `model` / `reasoning_effort` 要么都写、要么都不写；
  重发前先看上一次是 `started subagent` 还是 `Error:`，已启动就不重发。派发说明同步点明「只写
  `reasoning_effort` 不写 provider/model 也会被拒」。依据 `phm-fix-health-wave`：9 次派发里 2 次因这个
  参数组合白跑，多烧 2 份 10.8K 字符提示 + 2 个步（且提示会在后续每一步重放）。
- 启动服务统一走唯一执行入口（语言无关）：TE 契约与工具纪律改为
  `python3 .harness/scripts/harness.py run-field <子工程> start`——按子工程 `.env-cache` 注入运行时
  （Java/Node/Go/Python 版本），按 `start-ok` 判据等就绪，进程提前退出时秒级失败；无 `start-ok` 先补判据，
  无 `start`（库）不启动。`wait_ready.py` 新增 `--pid`（进程退出即失败）与 `--fail-on`（日志命中致命
  标记即失败并回尾部 20 行），退出码 3；对 URL/TCP/文件三种等待都可用。
  依据 `phm-fix-health-wave`：TE 照 `build.json` 裸跑 `mvn spring-boot:run` 绕过 `.env-cache`，默认
  GraalVM 17 启动 cglib 秒退，盲等 570 秒才发现；改走 run-field 后 64 秒内就绪或秒级报错。

- 模板**内置在插件里、不再物化进工作区**：新增 `.harness/scripts/template.py` 作为唯一取数入口
  （内置模板 + `.harness/template-overrides/` 覆写，覆写优先），init 流程与 PM 契约改用它；
  `harness_init.py` / `lib.py` 从 `.harness/local/template-roots.json` 解析内置根，`--detect`
  不再依赖工作区副本。`.harness/templates/` 不再生成；老工作区遗留副本只在 `/hk-init`、
  `/hk-doctor --fix` 时备份到 `.harness/local/backup/templates-*` 后清理，并从资产仓库摘除追踪
  （`templates/` 加入 `.gitignore`）。`template-overrides/` 默认不建，确认要改模板后才落文件。
- 实测这份工作区：52 个模板文件里 36 个与内置一致、6 个 `build.tmpl` 是旧版（缺 `install`/`lint`）、
  10 个 `*-CLAUDE.tmpl` 已被淘汰，其中 22 个还提交在资产仓库里——现在仓库不再保存模板副本。
- `/hk-init` 物化 scripts 改用同一套哈希记录：本地手改保留并提示，不再无条件覆盖。

### Fixed

- 归档运行统计不再写「token 全 0 的 partial 空壳」：采集器读不到绑定会话 usage 时（取不到
  `sessionQuery`、会话在别的机器或已清理），快照原先仍标 `partial` + 一列 null，看起来像
  「任务没干活」（2026-12-01 Windows 归档实测：notes 只有「绑定会话不可读，已回退当前会话」+
  「PM 未返回 usage」，同一台机器 6 次归档全是空壳）。现在零 usage 一律标 `coverage: unavailable`
  并写明可执行原因（到 PM 会话所在机器重跑 `/hk-archive`），面板据此显示「未采集」而不是假数据。
- `/hk-doctor` 新增「归档指标采集」行，直接列出 `sessionQuery`（read/trace）/`tokenMeter`/
  `sessions` 是否可用——服务不全的那台机器一跑体检就能定位，不必反推空壳快照。
- 升级后旧运行时脚本不刷新，看板行被写进遗留 `tasks/board.md`，与内核写的成员分片撞成
  「看板重复归属」（`phm-fix-health-wave` 实测：工作区 `scripts/` 停留在 2026-11-17，
  `update_board.py` 还是成员分片之前的版本，PM 写看板全部落到遗留看板）。
- `/hk-doctor` 模板检查改为：遗留 `.harness/templates/` 副本提示清理、生效中的
  `template-overrides/` 如实列出；不再要求工作区里有模板文件。
- 初始化检测不依赖工作区模板副本：语言/框架仍按工程文件判定（`pom.xml` / `package.json` /
  `Cargo.toml` / `go.mod`…），模板只决定用哪套脚手架。模板根改读本机记录
  `.harness/local/template-roots.json`：记录缺失或插件目录已移动时，检测仍能判对类型、
  但模板会回落 generic 并明确告警；`/hk-doctor` 新增「模板根」与「模板覆盖」检查
  （`kit.sources[].template` 指向不存在的目录会点名），`--fix` 重建根记录。
- 看板重复归属不再需要人手工删行：`update_board.py --repair` 支持跨看板合并（保留成员分片行，
  用遗留行补齐 Profile/Apply/分支/续接提示，再删除遗留行），`/hk-doctor --fix` 一键完成；
  提示条带「处理」按钮，同一分钟内的重复行优先展示成员分片（当前唯一写入目标）。
- 上下文自动压缩此前可能整轮静默：轮首压缩拿的是 `agent/pre-step` 的 payload Agent（契约只保证
  `{ id }`），空闲压缩又要求会话在线且空闲——任一条件不满足就直接返回、不留记录
  （`phm-fix-health-wave` 实测：PM 峰值 40.6 万 / 预算 20.9 万，整任务 0 次压缩却没人发现）。
  现在轮首 hook 先从 `agents` 注册表换回完整 Agent；空闲压缩遇到 `compactNow` 报忙时，退回
  「上一轮之前」的区间直接 `compactRegion`（和轮首同一条路径，不干等空闲窗口）；两种路径每次
  检查都写 `local/context-compact.json` 的 `lastAttempt`（`compacted` / `below-budget` / `busy` /
  `agent-offline` / `no-range` / `error`），`/hk-doctor` 直接给出最近一次检查原因。
- 归档收尾（`/hk-archive <任务> --finalize`）与面板提示对不上：面板用的是归档那一刻的
  `assetSync` 快照，之后 PM 合并 spec/memory、改看板续接提示再提交，资产已重新变脏/领先远端，
  提示条却仍挂着「Spec/Memory 收尾待确认」，点「处理」才被「资产仓库仍有未提交变更」挡住。
  现在提示条按实时同步健康判定：脏/领先/落后一律改指 `/hk-sync`（embedded 布局不受影响）；
  归档提交补上成员看板分片（此前只认遗留 `tasks/board.md`，分片里的 DONE 行会一直挂在未提交）；
  归档收尾剧本改为「先写看板续接提示、再提交」（原来写在提交之后，等于自己制造一次脏状态）。
  未提交文件清单也不再丢首字母（先 `trim` 整段输出会吃掉 porcelain 首行的状态位空格，
  实测把 `tasks/…` 显示成 `asks/…`）。

## [0.3.5] - 2026-11-29

### Added

- 新增作者侧资产成本分析器 `npm run eval:assets <任务>`：从会话日志统计每角色资产读取、
  跨会话交接、真重复读、整份读、归档读取与返工信号，用于判断契约和派发该改哪里；
  逐文件明细仅本机定位用，`--json` 默认只输出数字。

### Changed

- 阅读纪律改版（按 `phm-feature-binding-R2` 实测：工具输出 41% 是 `.harness/` 资产、单角色每会话读
  9~31 万字符、整份读 34 次 / 49.6 万字符）：上下文读取改为三级——L1 清单内直接读；L2 当前轮资产可读，
  >300 行先取章节表；L3 历史归档默认不读，需 PM 在 handoff「回看」段授权、单次 ≤200 行。
  handoff 预算 ≤150 行 / ≤6K 字符，读取清单禁止写「全文」（≤300 行小文件除外）。
- 大产出物统一「结论先行 + 阅读索引」：`requirements.md` / `design.md` / `code-review.md` /
  `test-report.md` / `readiness-report.md` 开头放结论（PASS/BLOCK、失败项、问题清单）与索引表
  （≤15 行，不写死行号），每节首行一句话摘要；CR/TE 只读结论与失败项即可判断。
- 新增 `.harness/scripts/doc_index.py`：现场生成带行号的章节表（`--max-level` / `--json`），
  配合 `read --offset/--limit` 定位，避免把行号写进文档后失效。
- 新增返工收敛纪律：CR/TE 打回必须给 `文件:行 + 现象 + 期望 + 归属角色`；同一阶段连续 2 次打回由
  PM 呈报人裁决，不再自动重跑。
- 升级兼容：`/hk-new`、`/hk-fix`（含面板立项）在创建任务前只补缺失的 `.harness/scripts` 与
  `.harness/templates` 文件，不覆盖已有文件、不跑迁移、不碰 git——老工作区升级插件后不必等
  `/hk-init` 才拿到新脚本/模板（`wait_ready.py`、`probe.py`、`doc_index.py` 与 handoff 模板此前都会缺）。
- 契约补齐缺件兜底：handoff 模板缺失时 PM 按内置 5 段自建并提示 `/hk-doctor --fix`；
  `probe.py` 缺失时改用带尾部截断的临时命令；`doc_index.py` 缺失时退回 `grep -n '^## '`。
- `/hk-doctor` 新增两项提醒：>300 行交付文档缺「阅读索引」、handoff 模板未物化（`--fix` 补齐）。
  handoff 模板此前已随包分发，但老工作区不会自动获得，PM 因此自拟格式写出了 383 行 / 45K 字符的摘要。

### Fixed

- Windows 上 Python 3 被误报缺失：安装后不重启 DSH 时宿主进程仍是旧的 PATH，现在探测失败后会读注册表最新
  Machine/User PATH 重试，并直接检查 `%LOCALAPPDATA%\Programs\Python` 与 `%ProgramFiles%` 下的安装目录；
  仍失败时提示重启 DSH。

## [0.3.4] - 2026-11-29

### Added

- 面板运行记录拆分输入 token：区分「未缓存输入 / 缓存读取 / 输出」并给出缓存命中率，表格补
  「步数 / 工具调用 / 耗时（活跃 / 墙钟）」——步数是成本乘数，工具调用 ÷ 步数反映合批程度，
  活跃与墙钟之差即等待时间。命中率依附于输入拆分，缺该指标的旧归档快照显示 `—`。
- 新增上下文成本诊断卡：按 Agent 给出上下文峰值 / 均值、超预算步数占比与参照系。参照系优先用
  HK 自己的预算，只有老快照没记预算时才退回 DSH 阈值，贴顶时单独告警「这次是 DSH 兜的底」。
- HK 侧自动压缩：只作用于 HK 任务会话（PM 与按 `parentSession` 上溯的 Worker），空闲会话超预算时
  调用 `compactNow`，30 秒巡检、10 分钟冷却、单轮最多压 2 个；压缩记录按任务累计（次数 / 累计
  折叠 / 最近 20 条），用于评估压缩投入产出。设置页新增「上下文自动压缩」（开关 + 触发预算 +
  轮首压缩），优先级 用户级 `.harness/local/context.json` > `kit.json` > 内置默认（窗口 20%）。
  轮首压缩默认关闭，任何失败都放行，绝不阻塞本轮。
- 看板按成员分片：设置成员名后写 `tasks/<slug>/board.md`，面板聚合并按成员分泳道（本人 →
  其他成员 → 未分配遗留），同步走看板行级三路合并，大幅缩小团队共写 `board.md` 的冲突面。
  未设成员名时 `/hk-new`、`/hk-fix` 硬阻断并常驻引导；设名后可认领旧统一看板里本机有证据的
  进行中任务。可选成员头像（JPG/PNG，≤2MB，随资产仓库共享），历史任务板新增「负责人」列。
- Worker 工具执行纪律：新增 `rules/tool-discipline.md`，随角色契约注入全部 Worker，明确成本模型、
  读/写/输出/截断模板，禁止 `sleep` 轮询；新增 `.harness/scripts/wait_ready.py`（URL / TCP /
  文件 + grep 等待，带超时、状态码校验与安静模式）。
- 探针限流：新增 `.harness/scripts/probe.py`（整体超时 + 杀进程组 + 只回尾部日志，超时返回 124）；
  Dev 禁止整套 E2E，同一探针脚本最多跑 2 次、单次 ≤90 秒且必须走 `probe.py`；TE 一轮内复用同一
  后端，不再每轮重启。
- 初始化后自动核对工作区 git 状态：只读检查资产仓库与各子工程的实际远端、当前分支和脏文件，
  输出「通过 / 提醒 / 未通过」，不需要用户手工执行 git 命令。
- 新增 `npm run eval:session <会话文件>`：把 DSH 会话日志折算成纯数字指标（步数、工具调用分类、
  等待与探针耗时），`--json` 只输出数字，默认不打印命令原文与路径；配套两个合成夹具与指标基线，
  用于改动前后对比。真实会话日志不入库。
- 检测到新版本时，除左上角横幅外再弹一次居中提示（版本对比、更新指引、更新说明链接）；按版本号
  记录，每个版本只弹一次，横幅逻辑不变。
- 更新弹窗新增「本版看点」：亮点随 `package.json` 的 `highlights` 一起发布，Host 从 npm registry
  的 manifest 里读取（与更新检查同一次请求，不额外联网、不依赖 GitHub 可达性），最多 3 条短句，
  取不到就整块不显示。`release.sh` 校验条数与长度，`release.yml` 额外对比已发布版本，防止漏改。

### Changed

- `probe.py` / `wait_ready.py` 随 `assets/scripts` 下发到 `.harness/scripts/`（pack 管理运行时，
  每次初始化刷新、不入资产仓库）；已有工程跑一次 `/hk-init` 或 `/hk-doctor --fix` 即可补齐。

## [0.3.3] - 2026-11-26

### Added

- 归档冲突支持界面化恢复：冲突现场保留在本机 detached 工作树，面板/会话给出
  「保留目标版本 / 保留任务版本 / 手动处理 / 暂不归档」；`--continue` 校验并提交合并后继续归档，
  `--abort` 清理现场。多文件冲突只提供手动处理，避免“全部选一边”静默丢代码。
- 归档完成时同步更新看板续接提示为「已归档」，不再残留「待归档」；资产自动同步失败会
  在本机决策点保留可重试提示，并在 `/hk-sync` 成功后自动清除。
- 归档收尾剧本要求 PM 在 Spec/Memory Merge 后把独立资产仓库的变更落成本地提交，
  避免文档已归档但 `.harness` 长期处于未提交状态。
- 归档文档/看板先以 `archive(<任务>): R<N> 归档文档与看板` 落本地提交；通用
  `harness: sync <时间>` 仅承载其他同步脏文件，便于从历史中定位某次任务归档。
- 资产同步提交信息使用本地时间，不再出现看板 10:21、提交 02:21 的 UTC 时差。
- 资产同步对确定性冲突自动三路合并：`tasks/board.md` 按行/任务合并（不同任务取并集，
  同任务取较新状态，时间相同 DONE 优先）；本地已归档、远端改为 `proposal.paused.md`
  时保留归档并删除 paused。其余冲突仍中止回滚转人工。
- 新增归档收尾状态：归档后记录本机 `archive-finalize.json`，面板提示先 `/hk-sync`、
  再 `/hk-archive <任务> --finalize`；后者校验资产干净/同步到位、spec_lint 与 memory
  索引，通过后清除提示。
- 新增 Gradle/Kotlin、Node（React/Next/Nest/Express）、Go、Python、Rust 专用模板；
  Gradle 多模块从 `settings.gradle(.kts)` 的 `include` 发现子项目，Go/Python/Rust 走
  backend 文档形态。
- 工程初始化不再静默丢弃未内置技术栈：新增 `generic` 模板兜底，Go / Python / Rust /
  Gradle / React / Next / Nest 等子工程都会进入初始化计划，并标注「通用模板，命令需人工确认」。
- 初始化支持三档生成：`minimal`（根 AGENTS + build）/ `standard`（+ CODE_STANDARDS）/
  `full`（+ 模块文档）；专用模板默认 standard，通用模板默认 minimal，可用
  `--detect --tier full` 或 `kit.sources[].tier` 覆盖。
- 新增 `harness_init.py --write-build`：按包管理器/脚本/wrapper 给出 install、compile、
  test、lint 建议，人工确认后写盘；不覆盖人工定制值。
- 飞书远程审批覆盖 DSH 工具权限弹窗（`approval/request`，例如 `danger-full-access` 或需要
  审批的 bash 操作）：权限原因和工具名会推送到飞书，可直接点「允许一次 / 拒绝」；与 DSH
  弹窗先答先得，飞书先答时 Web 卡片自动收起，「允许一次」只对本次操作生效。权限卡片默认
  10 分钟过期，可在 IM 设置里调整；超时按 fail-closed 返回 `unavailable`。

### Changed

- CodeGraph 改为可选能力：默认不再自动 `npm install -g`，缺失时只 WARN；需人确认后
  使用 `--allow-install`，并固定 `@colbymchenry/codegraph@^1.4.0`。
- 初始化计划与完整性校验共用同一套项目枚举/技术栈探测：支持 `kit.sources[].path`
  自定义/嵌套路径、`.NET src/<Project>` 模块、Maven 顶层模块；generic 项目也会被校验。
- README / README.zh-CN 开头新增「在 DSH 中安装」：应用内 Add plugin、命令行、源码安装与
  直接建工作区的顺序；删除后文重复的安装章节，保留更新的版本检查与运行要求。
- README 补充面板「拉取 / 提交并同步」、`--base` 任务分支基点与 clean 主树自动切换、
  `/hk` 统一入口和 fix 直通说明；命令注册 hint 同步增加 `--base`。
- 立项说明同步当前界面：需求/快速修复、多参考材料、本机上传与按仓开发基线；DETAIL 同步；
  旧版立项截图替换为当前字段示意图，并从市场 `screenshots.json` 移除该示意图，市场只保留
  真实界面截图。
- `docs/PUBLISHING.md` 修正重复章节号，把本地 publish 段落改为 tag + CI 发布，并新增
  GitHub 协作者、main/tag ruleset、Actions 与 secret scanning 设置清单。
- 任务显式指定开发基线（`--base`）且主工作树干净时，即使当前停在 `test` 等非基线
  分支，`/hk-apply` 也会自动切到任务基线并创建任务分支；创建前先 fetch 该基线，
  本地基线只落后时直接用 `origin/<base>` 的最新提交，本地领先/分叉时保留本地基点。
- 活动任务的运行记录改为弹窗展示：看板卡片里只保留「查看运行记录」按钮和一行覆盖率
  摘要，完整 Agent 表格在固定高度的弹窗内滚动，表头吸顶，不再把卡片底部和侧边撑长；
  历史任务复用同一个弹窗。
- 设置页「本机开发配置」在「已同步 N 个」下增加可展开的文件清单，能看到具体同步了
  哪些本机配置文件，不再只有一个数量。

### Fixed

- 修复自动扫描的角色（按目录名猜测）覆盖结构探测，导致 Next/React 被误判为 backend/fullstack；
  自动扫描写入 `roleSource=guess`，仅显式 role 覆盖结构判定，并在重跑时刷新猜测角色。
- 修复 `runInit` 只登记 `.git` 子目录，导致本地/解压源码不出现在根 AGENTS 地图；显式 sources
  仍走 strictPath 校验，避免把 clone 残留目录误登记。
- 修复完整性校验忽略 `--tier full` 计划、跳过模块文档检查；checker 现在优先读取当前计划 tier。
- 修复 Node 专用模板默认填入不存在的 `npm run build`/`npm run dev`；命令留空，由
  `--write-build` 按 scripts/锁文件建议。
- 修复初始化 `generate_plan` 对 `nodejs / go / python / unknown` 直接 `continue`，
  导致纯 Go/React 工程被误报「未探测到子工程」的问题。
- 修复前端 `build.json` 没有 `install` 且 `compile` 为空，导致初始化编译验证长期空缺；
  `run-field` 现在支持 `install` / `lint`。
- IM 配置变更（启用/停用、App ID/Secret、目标 Open ID）会在下一次提问时重建 bridge；
  旧实现只在首次创建时读配置，改了 Open ID 或先配置后启用会一直发到旧目标/一直不发，
  表现为「DSH 有决策弹窗、飞书没通知」。连接失败的 bridge 不再被缓存，下一次提问会重试。
- 飞书通知失败不再静默：未绑定目标 Open ID、连接失败、首张卡片发送失败会写入
  `.harness/local/im-audit.jsonl`（`notify-failed` / `connect-failed`），审批记录会显示
  错误摘要；配置步骤补充「IM 配置按机器/工作区本地保存，不随资产仓库同步」。
- 飞书测试消息成功后会提示「还需勾选启用」，设置页明确说明测试只验证凭据和目标
  Open ID，不代表审批推送已启用。
- 飞书「启用飞书审批通知」开关改为勾选/取消即保存，不再需要二次点击「保存飞书配置」；
  详情字段（App ID / Secret / Open ID）修改后仍由保存按钮提交。
- 飞书「获取 Open ID」遇到 `21001 Access denied due to platform policy` 时，错误信息会
  直接说明个人版租户不支持企业自建应用、需改用企业/团队租户，并附错误码；App ID/Secret
  或应用类型错误（10003/10013/10014）也会给出对应检查项。飞书配置步骤新增「个人版先用
  `admin.feishu.cn` 创建企业租户、切换后新建应用」的前置步骤。
- `/hk-apply` / `/hk-fix` 遇到主工作树分支占用时不再返回 DSH 命令注册表不支持的
  `decision` 结果（会话里只显示 `command "hk-apply" returned unknown result kind "decision"`）。
  改为标准 `error` 结果并在文本中列出可执行选项；面板仍从 `decisions.json` 还原可点按钮。

## [0.3.2] - 2026-11-25

### Added

- 资产同步拆成「拉取远端」和「提交并同步」：拉取只更新，不提交、不 push；提交并同步先
  预览待提交文件，可逐项勾选，标记疑似敏感/超大文件，只提交选中路径。
- 新增可选发版脚本 `scripts/release.sh`，固化版本校验、测试、bump、commit、tag、push；
  仍不执行 `npm publish`，发布只由 tag 触发的 CI 完成。

### Changed

- 飞书 SDK 预打包进 `kernel/im/vendor/feishu-sdk.cjs`，并改为 `devDependency`；发布包不再
  包含 `@larksuiteoapi/node-sdk` / `protobufjs` 运行时依赖，也不再触发 pnpm 的
  `ERR_PNPM_IGNORED_BUILDS` 构建审批。
- 面板只列出含 `.harness/kit.json` 的工作区，避免把普通目录误显示为 Harness 工作区。
- 在 `dsh-harness-kit` 仓库内，本地 `npm/pnpm/yarn publish` 会被护栏直接阻断；npm 发布
  只走 `vX.Y.Z` tag + CI。

### Fixed

- 面板「拉取远端」不再因为资产仓库有未提交改动而直接失败：改用
  `git pull --rebase --autostash` 暂存并在拉取后恢复本地改动；双方改同一文件时保留
  冲突标记和 autostash，返回可执行的解决指引，而不是误报成功或丢弃改动。
- 「提交并同步」只勾选部分文件时，未勾选的脏文件不再阻断 pull。

## [0.3.1] - 2026-11-25

### Fixed

- IM 启用后转发工作区内所有 `ask_user_question`，不再要求问题 id 或文本带 `HK:` / `hk-`
  前缀。旧任务里常见的 `finalize`、`q1-*` 审批现在也会发飞书卡片。
- HK 标记仅用于提取任务名和 `imDetail` 处理；普通 DSH 问题的 `detail` 保持原格式。

## [0.3.0] - 2026-11-25

### Added

- Feishu approval bridge for HK approvals and clarifications: the bot sends interactive cards to
  the configured private chat, supports option buttons, free-text questions and options that need
  supplementary text, and resolves the same `ask_user_question` request from either DSH or Feishu.
- Feishu settings in a dedicated IM tab: app ID/secret, one-click Open ID lookup, configuration
  guide, test message gating, and per-workspace config stored locally with `0600` permissions.
- Mobile-friendly cards: option text is shown in the card body and buttons use short numbered
  labels; `(Recommended)` is displayed as `（推荐）`.
- IM audit log with a 15-day default retention window (selectable 15/30/90 days) and an optional
  diagnostic view in settings.
- WeCom and DingTalk transport placeholders; Feishu is the first implemented channel.

### Changed

- DSH question dialogs keep their original `header / question / options` format. IM-only summaries
  use a separate `imDetail` field, which the bridge consumes and strips before the Web UI sees it.
- Answering in Feishu now ends the DSH question's lifetime, so the Web card closes after the answer.
- When DSH submits a multi-question batch after some questions were already answered in Feishu, the
  Feishu answers are merged per question (first answer per question wins).

### Fixed

- Feishu test messages work while the channel is disabled, and enabling is blocked until the test
  succeeds.
- Feishu answers no longer leave the DSH question card stuck on the first question; late or repeated
  Feishu card actions are ignored after the approval is settled.
- IM configuration no longer depends on a global whitelist; only the configured private-chat user
  can answer.

### Known limitation

- For one multi-question approval, finish on one surface. If DSH only records some answers and
  Feishu then completes the whole batch, DSH's local partial answers are not visible to the Host and
  cannot be merged; Feishu's complete batch wins. Split such decisions into separate
  `ask_user_question` calls when arbitrary per-question mixing is required.

## [0.2.5] - 2026-11-24

### Added

- New Task now supports multiple reference materials: pick several workspace files, reference a
  whole prototype folder, or upload files from the local machine. `/hk-new` accepts repeated
  `--file` arguments (quoted paths with spaces are supported) and copies everything into
  `.harness/deliverables/<task>/inputs/`.
- Each task gets an `inputs/INDEX.md` manifest with file types and sizes. Bootstrap reads text and
  prototype entry pages, opens images with `read_image`, and transfers visual/layout requirements
  into the proposal instead of only linking the files.
- Local uploads are staged under `.harness/local/staging/` (gitignored) and cleaned up after seven
  days; cancelling the dialog removes the current batch. Limits: 50 references per task, 300 files
  and 100 MB after expanding folders.

## [0.2.4] - 2026-11-23

### Added

- The panel checks npm for a newer Harness Kit version (one-hour success cache, three-second
  timeout, silent failure) and shows an update pill plus a dismissible banner. A plugin version
  section in Workspace settings shows current/latest versions. The plugin only prompts; updating
  remains an explicit action in Plugins → Harness Kit → Update.

### Fixed

- The New Task dialog no longer closes when clicking outside it. Only the explicit Cancel button
  dismisses the dialog, so a partially filled task is not lost by an accidental backdrop click.
- The plugin-version check no longer stays on "checking" when the Host route is unavailable or the
  request fails; it shows "check failed" and can be retried without affecting the plugin.
- `/hk close` now explains that a human acceptance of a BLOCK test report must be recorded as a
  separate formal `## 结论` PASS in `test-report.md` before archiving. PM instructions explicitly
  forbid bypassing close by manually copying the active deliverable directory into `_archive`.

## [0.2.3] - 2026-11-23

### Added

- `/hk-sync` now refuses to commit a mass deletion of core asset files (`specs/`, `memory/`,
  `tasks/`, `codebase-guide/`: 10+ files, or 3+ files above 5% of the repository), and refuses
  shallow/sparse asset checkouts. This prevents an incomplete local `.harness` clone from pushing
  deletions over the team repository, while normal `deliverables/` archive moves stay allowed. An
  explicit `/hk-sync --allow-deletions` is required for intentional bulk cleanup.
- `/hk-sync` now blocks when the local `.harness` branch does not match
  `kit.json.assets.branch`, preventing a `master` working tree from pushing its commits to `dev`
  (or the reverse).

## [0.2.2] - 2026-11-23

### Added

- Per-machine Worker model overrides in `.harness/local/models.json` (gitignored, never committed or
  synced). The panel's model editor now has separate `仅本机` and `团队默认` scopes, shows when a local
  entry shadows a team entry, and can copy team defaults before editing.
- Worker model resolution now takes a local override before the team mapping:
  local role > team role > local logical name > team logical name > session default.
  Subagent route authorization and `/hk doctor` also include local overrides.

### Changed

- The model-mapping section explains which file is written: local edits stay on this machine, while
  `团队默认` writes `kit.json` and is shared through the asset repository.

### Fixed

- New-workspace source repositories now require a branch in the wizard and the init API. Leaving it
  blank previously produced a misleading "initialized" state without the expected service clone.
  When an existing source is re-cloned without an explicit branch, the registered branch is used
  instead of the remote default branch.
- Workspace initialization now fails as a whole when an explicitly requested source cannot be cloned,
  instead of completing with only a warning and no frontend/backend entry in `kit.json`. The wizard
  also rejects a non-git directory left by an interrupted clone and asks the user to remove it first.
- Source and asset clones run with interactive Git credential prompts disabled, so a hidden Windows
  Credential Manager window can no longer leave initialization hanging. The panel also stops polling
  and reports a lost/stale initialization instead of showing "initializing" forever.

## [0.2.1] - 2026-11-22

### Added

- Historical tasks now have a run-record entry in the history board. Completed tasks read the
  archived `metrics/R<N>.json` snapshot first, so one PM session that handled several tasks does not
  mix their statistics. If no snapshot exists, the panel falls back to live sessions.
- Local development-config discovery now shows the complete candidate list in a scrollable area and
  lets you select files individually (`Sync selected`, `Sync all`, `Not now`). High-confidence files
  are preselected; ordinary config files are opt-in.

### Changed

- The local-config section uses plain language (本机开发配置) and explains that these files stay on
  this machine, are not committed, and are copied into new parallel workspaces. Internal terms such
  as `git-ignored`, `candidate`, `manifest` and `slot` are no longer shown in the main UI.
- Run records no longer display a raw tool-failure count; the snapshot still keeps `toolFailures`
  for diagnostics, but the user-facing summary/table shows only model, turns, tokens and duration.

### Fixed

- `POST /harness-kit/local` could return "未知工作区" because the old handler only read `workspace`
  from the query string while the client sent it in the request body. The server now reads the body
  (and the client also sends the query parameter for compatibility with a not-yet-reloaded Host).
- Local-config sync feedback is truncated to three notes for large file lists instead of producing
  an unreadably long toast.

## [0.2.0] - 2026-11-22

### Added

- Unified `/hk` entry with four daily verbs: `init`, `task` (`--fix`), `close`, and `doctor`
  (`--fix`). Existing `/hk-*` commands remain available as advanced aliases.
- Zero-touch closeout: `kit.json.worktree.autoClose` (default on for new workspaces) makes
  `/hk close` synchronize the target branch, merge a clean task branch locally, release the slot and
  delete the merged task branch. `targetSync` defaults to `safe` (fast-forward behind, keep when
  ahead, clean local merge when diverged); `ff-only` and `off` are available for stricter setups.
  Conflicts, a dirty target, or a diverged target stop before archiving and leave the task active.
  `--no-merge` keeps the old archive-only behavior; `--dry-run` previews the plan. Nothing is pushed.
- Archived tasks now include a per-round run snapshot at
  `.harness/deliverables/_archive/<task>/metrics/R<N>.json` with provider, model, reasoning effort,
  turns, token components, active duration and tool failures. A live "run record" view in the panel
  uses the same collector. No prompts, message bodies or raw session ids are stored.
- Machine-local state now lives under `.harness/local/` (sessions, worktrees, decisions, test lease,
  local-file approvals, auto-advance marks) and is ignored as one directory. Legacy `tasks/*.json`
  files migrate automatically.
- `/hk-doctor --fix` repairs deterministic gaps: refreshes scripts/templates, normalizes the board,
  rebuilds memory indexes and migrates legacy config. The panel can discover, approve and provision
  git-ignored local config files without using `/hk-local`.

### Changed

- Init templates are named `root-AGENTS.tmpl`, `module-AGENTS.tmpl` and `app-AGENTS.tmpl`; old
  `*-CLAUDE.tmpl` names remain a read-only fallback for existing workspaces. Init gaps are returned
  as structured items (kind/repo/path/action) instead of only display strings.
- Panel terminology now uses 流程 (flow), 方案审批 / 交付审批 and 快速修复; the settings view is
  labelled 工作区 and team activity is labelled 团队. Worker model mappings are marked advanced.
- Four-column legacy boards are migrated to the seven-column contract by the repair script.

### Fixed

- A task branch could be merged into a stale local target because closeout did not update the target
  first; target sync and already-merged detection now run before the merge.
- Merged task branches are deleted even when the main worktree is on another branch; conflicts fail
  before archive documents are cleared.
- Local-file approvals and session history survive across task rounds; session bindings keep history
  so multi-session tasks can be summarized.

## [0.1.6] - 2026-11-22

### Fixed

- Slot allocation can discover git-ignored local config candidates from the main worktree and copy
  or symlink only human-approved files into new/reused slots. Approvals live in the local
  `tasks/local-files.json` manifest; new candidates only prompt via `/hk-local`, with no hardcoded
  project filenames. Existing target files are never overwritten. `sources[].localFiles` remains a
  simple team baseline.
- `/hk-archive` can now auto-merge clean task branches locally when
  `kit.json.worktree.autoMergeClean` is true. It only merges locally, never pushes; conflicts or an
  unusable target still stop for human action. Default remains off.
- Init treats `AGENTS.md` and `CLAUDE.md` as equivalent entry files for the workspace root and
  subprojects: if either exists, the missing one is not generated; if neither exists, only
  `AGENTS.md` is generated. Existing `CLAUDE.md` files are left untouched. Roles, init checks,
  verify and the panel gap check read either name.
- Added `.harness/scripts/te_lease.py`: the PM can acquire/release the TE lease through bash, using
  the same `tasks/test-env.json` as `/hk-te`, so the TE gate no longer requires a human to run a
  slash command. The lease remains a serial resource lock, not an approval.

## [0.1.5] - 2026-11-20

### Added

- Worker model bindings in the settings page now include a reasoning-effort selector. Options come from
  the selected model's DSH capability metadata (`resolveModelInfo`), not a hard-coded universal list:
  DeepSeek exposes `off/low/high/max`, other providers may expose `minimal/low/medium/high` or none.
  New bindings default to `low` when the model supports it; otherwise they fall back to the model's own
  default. Models with no reasoning metadata show only "默认".
- Memory assets now use hot/cold routing indexes. `memory/index.md` is the default hot index;
  `memory/cold.md` is searchable on demand and is never auto-deleted. `memory_index.py` regenerates
  both from entry frontmatter, records use with `touch`, promotes entries back to hot, and supports
  `cool --days N --apply` plus `check`. Archive instructions run sync/cool/check after Memory Merge.

### Fixed

- The Worker model-mapping provider dropdown lists only currently registered providers. A mapping that
  points at a provider no longer available shows an inline warning and blocks saving instead of adding a
  fake option to the dropdown.

### Changed

- Reduced orchestration noise: `update_board.py` is written only at stage boundaries, related
  `git status`/`log`/`branch`/`ls` commands are merged into one bash call, and logs are read as failure
  summaries. PM heartbeat frequency is unchanged.

## [0.1.4] - 2026-11-19

### Changed

- Added a stage handoff (`handoff.md`) as the primary context passed between roles. `/hk-new` scaffolds
  it, `/hk-init` materializes the template, and every worker reads the handoff plus only the sections it
  lists instead of re-reading whole requirements/design/spec files.
- Added a sub-agent wait discipline to the PM role and every compiled dispatch appendix: prefer the
  completion notice, wait at most once with a long timeout, and never poll every five minutes or ask
  for progress with `send_message`.
- Added a context-read budget: locate sections with `grep` before reading, use `read` offsets for large
  files, read each file once per round, and keep only failure summaries from tool output.

## [0.1.3] - 2026-11-19

### Fixed

- Archived tasks no longer leave a permanent worktree-ledger entry when their task branch is merged
  after archive, or when the main worktree is switched to `dev`/`test` before the next archive. The
  ledger is reconciled on `apply` / `new` / `fix` / `archive` / `sync` / `doctor`: merged or missing
  task branches release the entry without changing the current branch; unmerged or dirty worktrees
  stay bound and are reported as stale.
- The panel now surfaces an archived task whose worktree ledger is still bound, with a one-click
  `/hk-archive <task>` action.

## [0.1.2] - 2026-11-19

### Fixed

- Panel HTTP routes now apply DSH Connection's Host/Origin and browser-session check through
  `ctx.connection.requestRejection(req)` before any handler runs. Requests from another web page
  receive `401` / `403` instead of reaching workspace state, filesystem browsing, git operations or
  `/hk-*` command execution.
- The Host now hard-depends on the `connection` service for the panel routes. If a composition has a
  web server but no Connection, the routes are not mounted (fail closed) instead of serving
  owner-private data unauthenticated.

## [0.1.1] - 2026-11-18

### Added

- Workflow mode (`applyMode`: auto / review) in the config view, stored in `kit.json`; `/hk-init`
  migrates the old `.harness/config.json`, and the mainline branch is derived per repository from
  `build.json` > `kit.sources[].branch` > `dev`.
- Session-level workspace attention dock above the composer and a sidebar alert dot, so blocking
  workspace issues (worktree decisions, sync drift, pending archive, incomplete init) are visible
  without opening the plugin.

### Fixed

- Apply now creates and checks out the task branch from the selected development baseline when the
  main worktree is clean on the registered baseline, instead of stopping with a "still on dev"
  workspace decision. Foreign branches and dirty worktrees still require a human decision.
  Task branches are created with `--no-track`, so a push cannot land on the base branch by accident.
  The task dialog now labels the selector **开发基线** and explains that it creates
  `feat/harness-<task>` and is the archive merge target.
- Archive release returns the main worktree to a local base branch instead of a detached HEAD when
  the task base is a remote-tracking branch.

### Changed

- Approval 1, approval 2 and the fix quality gate now require a visible approval message with
  Markdown links to the round's artifacts; the `ask_user_question` text carries the same links, and
  the flow compiler enforces the rule for project-defined flows as well.

## [0.1.0] - 2026-11-17

First public release.

### Added

- DSH bundle (`dsh.bundle.patch`) with one Host row (`harness-kit`) and a Web client half.
- Ten `/hk-*` commands: setup, init, new, propose, apply, archive, fix, te, sync, doctor.
- Bundled `ai-coding` content pack: seven roles, standard / quick / bugfix / refactor flows, a
  bootstrap flow and a profile router, templates (dotnet / java / javascript), coding standards and
  the Python workspace scripts.
- Workspace asset management under `.harness/`: kit configuration, deliverables, specs, memory,
  task board, codebase guide, project-level role/flow overrides.
- Asset repository binding (`--assets <url|init|local>`) and git sync with append-only auto-merge
  and conflict rollback.
- Logical model routing (role or flow stage → `provider` / `model`), with automatic subagent model
  authorization for mapped routes.
- Tool guards: destructive git command blocking, source write blocking before the quality-gate
  verdict.
- Web sidebar panel: task lanes, attention list, team activity, configuration view, task-to-session
  navigation.
- Auto-advance of the deterministic gates, task-to-session binding, task claims, pooled git
  worktrees and a serial test-environment lease.
- Environment preflight in the new-workspace wizard: checks `git` and `Python 3`, and shows the
  install command and documentation link for the current platform when either is missing.
- Documentation: Chinese README (`README.zh-CN.md`), English README, and per-language plugin detail
  documents (`docs/DETAIL.md`, `docs/DETAIL.en.md`).
- Screenshots of the war-room panel, the new-workspace wizard and the task dialog, rendered from a
  sample workspace; declared in `screenshots.json` for marketplace storefronts.

[Unreleased]: https://github.com/LaoLiang-agent/HarnessKit/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.4.0
[0.3.16]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.16
[0.3.15]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.15
[0.3.14]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.14
[0.3.13]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.13
[0.3.12]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.12
[0.3.11]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.11
[0.3.10]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.10
[0.3.9]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.9
[0.3.8]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.8
[0.3.7]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.7
[0.3.6]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.6
[0.3.5]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.5
[0.3.4]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.4
[0.3.3]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.3
[0.3.2]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.2
[0.3.1]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.1
[0.3.0]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.3.0
[0.2.5]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.5
[0.2.4]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.4
[0.2.3]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.3
[0.2.2]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.2
[0.2.1]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.1
[0.2.0]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.2.0
[0.1.6]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.6
[0.1.5]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.5
[0.1.4]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.4
[0.1.3]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.3
[0.1.2]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.2
[0.1.1]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.1
[0.1.0]: https://github.com/LaoLiang-agent/HarnessKit/releases/tag/v0.1.0
