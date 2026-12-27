# Harness Kit

**把 AI 编程从个人手感，变成团队流程。**

Harness Kit 把方案、开发、评审、测试拆给固定角色，在关键节点让人做审批，并把每一轮产物沉淀进你自己的 git 资产仓库。AI 负责执行，人负责把关，资产持续沉淀。

一个人用，它是你的项目记忆和第二双眼睛；一个团队用，它是共享的流程和资产。

> Harness 是"挽具"：模型越强，越需要一套约束让它稳定输出。

## 它还会补齐项目上下文

创建完成后点「启动初始化编排」，它会探测已登记的子工程，生成/补齐根 `AGENTS.md` 与子工程 `AGENTS.md`（已有 `CLAUDE.md` 则跳过）、`<子工程>/.harness/build.json`；标准/完整档追加 `docs/CODE_STANDARDS.md`，完整档再生成模块级文档。未知技术栈走通用模板并明确标注。生成前先给计划确认。

## 三步上手（界面）

1. **新建工作区**：侧栏 Harness Kit →「＋ 工作区」→「新建工作区」，选目录、资产仓库、子工程，点「创建并初始化」。向导先检查 `git` / `Python 3`，缺失时直接给出安装命令；初始化在后台执行，刷新页面不中断，完成后可启动初始化编排生成文档。
2. **立项**：顶部「＋」→「需求」或「快速修复」→ 一句话描述（任务名可留空）；可多选工作区文件/图片/整个原型目录或从本机上传，统一拷入任务 `inputs/`；也可按仓选择开发基线（同时作为分析基点和归档合入目标）。立项后自动打开专属会话。
3. **推进**：任务卡片在「规划中 / 实施中 / 待归档」之间移动；「需要你」提醒审批、归档、同步；点「继续会话」处理。归档后进历史任务板；🕘 团队；⚙ 工作区（分支、自动同步、模型映射：团队默认/本机覆盖）。

人工门由命令写（`/hk approve proposal|approval-1`；fix 直通的质量门裁决写在 `bugfix.md`），面板只提醒、不代写。资产换绑与删除子工程仍走命令。

工具护栏（Bootstrap 红线）在规划期拒绝写 `kit.json` 的 `sources` 路径与 `e2e/`：判定看每个活任务的 planning 文档有没有人裁决记录。锁按**成员**作用域——归属同时看成员看板分片和 `tasks/claims.json` 认领记录（认领在任务创建时写入、比看板分片更早到本机；认领人与成员目录不同名如 `leo` / `liangjiahui` 也按标识组比对），只锁本机成员自己的未裁决任务；既无分片行也无认领的才按「归属不明」保守锁。触发拦截时点名是哪个任务缺哪条记录。

![作战室：需要你、规划/实施/待归档三列与历史任务板](assets/ui-war-room.png)

截图使用示例工作区（`acme-platform`），不是真实项目数据。

## 与个人 Vibe Coding 的区别

| | 个人 Vibe Coding | Harness Kit |
|---|---|---|
| 上下文 | 留在会话里，关掉就散 | 落进 `.harness/`，可 diff、可交接 |
| 质量 | 靠个人当场审查 | 固定角色 + 审批点 + 工具护栏 |
| 协作 | 各开各的会话 | 任务认领、并行 worktree、测试环境租约 |
| 模型 | 一个模型全程 | 角色/阶段路由 |
| 审计 | 聊天记录 | 产物 + 审批标记 + git 历史 |

单文件小改会更慢；需要反复迭代、跨模块、隔一段时间再回来接手的活更快。

## 七个角色

Project Manager（当前会话 Lead，编排与看板）、Business Analyst（`requirements.md`）、Solution Architect（`design.md`）、Readiness Reviewer（`readiness-report.md`）、Developer（代码 + `dev-log.md`）、Code Reviewer（`code-review.md`）、Test Engineer（`test-report.md`）。

## 四档流程

- `standard`：BA → SA → RR → 审批 1 → Dev → CR → TE → 审批 2
- `quick`：小改动，SA 做就绪自评
- `bugfix`：缺陷修复全流程
- `refactor`：SA 先做影响面分析
- `fix` 快速修复：质量门 → Dev →（`--full` 含 CR/TE，`--light` 只验证）→ 归档

### 设计期代码从哪来（分析基点）

`/hk-new` 不碰开发工作区；`/hk-propose` 先对每个子工程 `git fetch origin <基线分支>`（只拉基线一条），再建/刷新常驻只读镜像 `_baseline`：本地落后就用 `origin/<基线>`，本地领先或分叉用本地（不覆盖未推送提交），fetch 失败降级用本地并在 propose 输出里告警。BA/SA/RR 只读这些镜像（`--base` 任务读任务专属 `_task-<任务>` 区，且该仓的共享镜像不再列给本任务——专属区优先，避免按仓库基线分析跨版本任务），禁止读主工作树和其他 slot 的未提交改动。镜像与 fetch 时刻会打印在 propose 输出里，`/hk-doctor` 也能看到镜像与远端跟踪引用的差距。

`/hk-apply` 在分配工作区（主工作树或 slot）前**再 fetch 一次**基线：审批 1 可能隔很久，分支基点用当时最新的 `origin/<基线>`（本地领先/分叉仍用本地）。fetch 失败不阻断，降级用本地基点并在输出里告警。

质量门未裁决时禁止写源码区；`reset --hard`、`clean -f`、`push --force` 直接拦截。

## 收尾与运行统计

四个日常入口是 `/hk init`、`/hk task`、`/hk close`、`/hk doctor`；旧 `/hk-*` 命令保留为高级别名。

门禁判定不读正文：`/hk apply` 的就绪门禁与 `/hk close` 的测试报告门禁只读 `.harness/deliverables/<任务>/verdicts.jsonl`（append-only，最后一条该门禁的记录生效）。RR/TE 收尾用 `/hk verdict ready|test-report PASS|BLOCK --task <任务> --evidence <产物>` 写记录，报告里的 `## 结论` 只给人看，写法不再影响判定；人工验收放行由 PM 用 `--by human --note "日期 + 原 BLOCK 原因"` 写记录，会话与原话只落本机 `.harness/local/verdicts-audit.jsonl`。记录是流程状态：归档时随活目录删除、不进 `_archive`，归档后的人读权威是归档报告正文。老工作区没有记录时按正文 PASS 采纳一次（`source=legacy`），正文 BLOCK 不采纳——避免留下“陈旧 BLOCK 记录”让改好的报告反而更难放行。

人工门同理走记录：定稿运行 `/hk approve proposal --task <任务>`（把状态行改为 approved），审批 1 运行 `/hk approve approval-1 --task <任务>`（追加「审批 1：通过（日期）」并解锁源码区红线）。命令会同时写文档里的人读行和 `verdicts.jsonl` 记录；`/hk propose`、`/hk apply`、红线守卫、自动续接引擎共用 `kernel/gates.js` 的读取逻辑（记录优先、旧正文兜底），不再各自维护正则。

fix 直通的质量门裁决同样走 `/hk approve quality-gate --task <任务> --light|--full`（无默认值，写 `bugfix.md` 裁决行 + 记录）；面板「待归档」任务的「人工验收通过」按钮等价于写一条 `test-report PASS` 人工放行记录（`POST /harness-kit/approve`），归档报告正文保留原判定。看板行解析收敛到 `kernel/board.js`（panel / commands / advance / worktree / state / sync 共用，并与 `update_board.py parse_row` 用共享 fixtures 对拍）。

`/hk close` 的代码集成方式由 `worktree.integration` 决定（默认 `push`）：把干净的任务分支**推送到 origin**，合入基线由人在 forge 上开 MR/PR 完成，本地基线不发合并提交；推送失败就中止归档（任务保持活跃、文档不归档）。`local` 持久模式已移除（2026-12-04）：只在本机合并不推送，合并结果只存在于一台机器上，团队看不到、工具也不记得要推；老配置按 `push` 处理，`/hk-doctor` 会点名。需要一次性本地合入用 `--merge`：先按 `kit.json` 的 `targetSync`（默认 `safe`）把本地目标对齐 `origin`，再本地合入、不推送（工作树解绑由 `--finish` 负责）；冲突现场保留在本机 detached 工作树，面板/会话给出“保留目标版本 / 保留任务版本 / 手动处理 / 暂不归档”，解决后用 `--continue` 提交合并并继续归档，或 `--abort` 清理；目标脏或分叉仍在归档前停下。`off` 只归档文档。`--no-merge` 本次只归档文档，`--dry-run` 只预演。归档后本机只记一条收尾记录（`local/archive-finalize.json`），表示「这个任务还没 finish」；工作树解绑、资产推送、spec/memory 门禁全部由 `/hk-archive <任务> --finish` 一次完成；PM 合并完 Spec/Memory 后在 `local/finish-ready/<任务>` 留信号，自动续接引擎看到信号就执行（`autoAdvance:false` 时退化为面板一条可点提醒）：先跑 `spec_lint` 与 memory 索引检查（不把没通过的 specs 推给团队），再用 `/hk-sync` 同一套门禁提交/变基/推送资产，最后解绑主工作树/槽位并清记录。释放只解绑、**不删除本地任务分支**，也不做合入判定（squash merge 之后祖先关系不成立，把判定绑进收尾只会让提醒永远挂住）；卡住的只有两种：资产推送失败（`assets.autoSync=false` 时要求先 `/hk-sync`）和工作树有未提交改动，两者都会在收尾记录里写明原因，面板据此给一次可重试的 `--finish`。归档阶段不再尝试释放工作树、也不再抢先同步资产，所以不会再出现「归档成功但还需再归档一次」的提示；旧版本的 `--finalize` 作为别名保留。memory 文件不是 UTF-8（Windows 上用 PowerShell 重定向/`Add-Content` 写出的常见 GBK/UTF-16）时会点名到具体文件并给出 `memory_index.py encode` 一键转码，不再抛 `UnicodeDecodeError` traceback；归档提交本身也带上成员看板分片。

每次归档会在 `.harness/deliverables/_archive/<任务>/metrics/R<N>.json` 留下本轮统计：实际 provider/model/推理等级、轮次、token 分项、活动耗时、工具失败与覆盖率。面板的「查看运行记录」使用同一采集函数，Agent 行按其在任务窗口内的首次事件时间排列（PM 最前）；只收元数据，不记录 prompt、消息正文或原始 session id。**活跃**是 turn 内时间减去 `ask_user_question` 等用户回答；等待用户回答单列 `userWaitMs`，**墙钟**是首个事件到末个事件的跨度（含 turn 之间的空档和所有等待）。历史任务没有自动补录。采集不到 usage（取不到 `sessionQuery`、会话在别的机器或已被清理）时，快照标 `coverage: unavailable` 并写明原因，不再用 `partial` + 全 0 冒充运行数据；`/hk-doctor` 的「归档指标采集」行会列出 `sessionQuery`/`tokenMeter`/`sessions` 是否可用，便于在归档前发现服务缺失。

## 上下文成本与阅读纪律

长任务的账单主要在上下文：每多一步，之前所有历史都会被重新计算。插件自带一层预算控制，**只作用于 HK 任务会话，不改 DSH 全局压缩设置**：默认取上下文窗口的 20%，超预算的会话只在安全时机压缩——空闲时走 `compactNow`，轮首的 `agent/pre-step` 里 await `compactRegion` 压「上一轮之前」的区间；不在轮中带外异步压（会和 agent 写入竞态，留下 `turn/end crosses an open compaction` 这类打不开的会话日志）。设置页「上下文自动压缩」可调开关、预算与轮首压缩。每次检查（压缩成功 / 未超预算 / 会话忙 / 会话不在线 / 无区间 / 出错）都记在 `.harness/local/context-compact.json` 的 `lastAttempt`，`/hk-doctor` 直接显示最近一次原因，不再出现「跑完 0 次压缩却没人知道」；面板「运行记录」按 Agent 给出上下文峰值、超预算步数占比和压缩记录。

读取分三级：清单内直接读；当前轮资产可读，但超过 300 行要先取章节表再局部读；历史归档默认不读，由 PM 在 handoff「回看」段授权（单次 ≤200 行）。交付物统一「结论先行 + 阅读索引」，配合 `.harness/scripts/doc_index.py` 现场生成章节表，避免整份通读；handoff 控制在 150 行 / 6K 字符内。

## 资产沉淀

`.harness/` 是资产仓库的工作副本：`kit.json`、`deliverables/`、`specs/`、`memory/`、`tasks/`（看板与共享认领）、`local/`（本机状态）、项目级 `agents/ flows/`。每跑完一轮，规格与踩坑记忆都会沉淀下来；一个人用尤其明显：用得越久，资产越厚，下一次从零解释的成本越低。规则在 `.harness/rules/`，可按团队习惯改写并提交。模板**内置在插件里**，不复制进工作区：init 与各角色用 `python3 .harness/scripts/template.py <相对路径>` 取内容；只有确认要改某个模板时，才在 `.harness/template-overrides/` 放同名文件覆盖（默认不建该目录，可提交共享）。升级插件后，`.harness/scripts` 会按插件版本对齐一次，不需要人跑命令：会话第一步前、面板轮询、创建任务前三个入口只检查工作区记录的插件版本（`.harness/local/packfiles.json`），版本没变就只补被删的脚本；版本变化才全量对齐，只覆盖插件写入且未被本地改过的文件，覆盖前备份到 `.harness/local/backup/`。老工作区遗留的 `.harness/templates/` 物化副本会在 `/hk-init`、`/hk-doctor --fix` 时备份到 `.harness/local/backup/` 后清理。初始化检测的前后端判定只看工程文件（构建文件、依赖清单），与模板是否在工作区无关；模板只决定生成文档用哪套脚手架。旧脚本会按旧约定写文件（例如成员分片之前的 `update_board.py` 会把看板行写进遗留 `board.md`，面板因此报「看板重复归属」）；本地改过的脚本不覆盖，只在面板「需要你」里点名（点「处理」即 `/hk-doctor --fix`）。`kit.json` 是团队配置：同步遇到它的文本冲突会按「本机优先、远端新增键与子工程保留」做结构合并（`sources` 按 name 并集），不再让人手工解；纯追加文件（`tasks/claims.json`、`memory/index.md`、`specs/_index.md`、归档 `rounds.md`）和成员看板分片在同步与拉取时也做确定性合并（看板行三路 / 行级并集），两边各追加自己的行不会转人工，合不了才回滚并给手工步骤；工作区里缺失、或删除已暂存时，同步与归档提交都会直接拦下并给出 `git checkout HEAD -- kit.json`（或从删除提交的父提交恢复）的命令，绝不把这次删除推给其他人。上次同步被中断留下的 rebase、或外部工具造成的部分检出（sparse checkout）会让同步/拉取先自愈再继续：`git rebase --abort` 回到中断前、关闭 sparse checkout 恢复完整工作区，abort 不完整状态（缺 `head-name`）时回落 `git rebase --quit` 只清状态、再切回分支，仍有冲突文件则不自动提交并给出逐文件命令；修复失败时给出可复制命令。资产路径在推送到共享仓库前会做 Windows 兼容检查（半角冒号、`<>"|?*`、`CON/NUL` 等设备名、以空格或点结尾）：这类路径在 Mac/Linux 上能提交，但 Windows 队友拉取时 git 索引会重建中断，表现为 `kit.json` 等文件“被删除”，随后 `git add -A` 会误删它。`/hk-sync` 会在推送前拦下本次新增的非法路径（`--allow-windows-paths` 可显式跳过），Windows 上的拉取会先看远端树再决定，`/hk-doctor` 的「资产路径」检查会点名历史里的非法路径；`kit.json` 显示成「已删除」而文件还在时，守卫会指出是这类路径让索引中断，而不是让你去 checkout。

`.harness/local/` 存放会话绑定、worktree 台账、决策点、TE 租约、本机配置确认和 Worker 模型本机覆盖（`models.json`）等本机状态，整体被 `.gitignore` 排除；旧 `tasks/*.json` 会在首次读取或 `/hk init` 时自动迁移。团队默认模型映射仍在 `kit.json`，本机覆盖优先且不共享。

### 企业透明加密（`%TSD-Header-###%`）

Windows 上如果装了 ipguard / wintsd 一类的**终端透明加密**客户端，白名单进程看到的是明文，其它进程（git、node、python）读盘拿到的是密文（文件头 `%TSD-Header-###%`）或半写入内容。2026-12-11 实测：一台 Windows 上同批共享文件先被当密文提交、18 秒后又变回明文；看板分片一度变成「明文 + 2078 个 NUL」，最后在归档时被当成空文件只写了一行（8 行 → 1 行），`/hk-sync` 又把它推给了全队。

处置：**把工作区目录（或 `git.exe`、`node.exe`）加入加密客户端的白名单/排除目录**，这是唯一根治办法。插件侧另有三层兜底：`/hk-doctor` 的「透明加密」行会扫描 `.harness` 里以 `%TSD-Header-###%` 开头的共享文件并点名，「看板完整性」行会报密文 / NUL / 相对 HEAD 丢行；`/hk-sync` 在提交前拒绝这类看板（确需删行加 `--allow-board-loss`），归档的资产提交同样不提交坏看板；写入侧（`/hk-fix`、`/hk-new`、`/hk-propose`、`/hk-archive`）读到坏看板时**拒绝覆盖**并把原因回显在命令结果里，空文件/无表头分片会按 7 列模板重建。恢复：`git -C .harness show HEAD:<路径> > <路径>`，或从最近一次正常提交取回；被截断的提交也能从父提交取回原文（`git -C .harness show <坏提交>^:<路径>`）。

验证（Windows 没有 `head`，用下面任一条）：PowerShell `git -C .harness show HEAD:tasks/<成员>/board.md | Select-Object -First 1`；cmd `git -C .harness show HEAD:tasks/<成员>/board.md | more`；只找特征 `git -C .harness show HEAD:tasks/<成员>/board.md | findstr /B /C:"%TSD-Header"`（有输出=密文）。正常输出首行是 `# 任务看板`（cmd 代码页下中文可能显示为乱码，不影响判断）。插件更新后 `/hk-doctor` 的「透明加密」行会自动做这件事，不必记命令。

## 要求

- DeepSeek Harness 0.2.x / 0.3.x / 0.4.x，带 Web 客户端
- `git` 与 `Python 3`（向导会检查并给出安装命令）
- 一个 DSH 会话工作目录作为 Harness 工作区

## 兼容与限制

- DSH 范围 `>=0.2.0 <0.5.0`
- 面板为 Web 端功能；命令与护栏在加载 Host 插件的 profile 中可用
- 内置内容包与面板文案以中文为主，角色/流程可按项目覆写
- 暂不支持 MCP 宿主
- 面板不代写审批、不做资产换绑

## 数据

插件本地运行，零运行时依赖、无安装脚本、不收集遥测；项目资产在团队自己的 git 仓库；模型请求只发往你配置的 provider。
