# Harness Kit

**把 AI 编程从个人手感，变成团队流程。**

Harness Kit 是 DeepSeek Harness 的多 Agent 工程流程插件：它把方案、开发、评审、测试拆给固定角色，在关键节点让人做审批，并把每一轮产物沉淀进你自己的 git 资产仓库。**AI 负责执行，人负责把关，资产持续沉淀。**

一个人用，它是你的项目记忆和第二双眼睛；一个团队用，它是共享的流程和资产。

`7 个角色` · `4 档流程` · `4 个日常入口` · `零运行时依赖` · `数据留在本地`

[English](README.md) | 简体中文

> 第一次接入：见 [新项目接入指南](docs/ONBOARDING-NEW.md)。

> Harness 是"挽具"：模型越强，越需要一套约束让它稳定输出，而不是每次都重新即兴发挥。

---

## 在 DSH 中安装

Harness Kit 是 **DSH 插件包**，不是独立应用。请安装到 DeepSeek Harness（DSH 0.2.x，带 Web 客户端；工作区向导会检查 `git` 和 `Python 3`）。

### 应用内安装（推荐）

1. 打开 **DSH → Plugins → Add plugin**
2. 输入 `dsh-harness-kit@0.3.3`
3. 安装后启用 bundle；如果 DSH 提示重启，完全退出并重新打开 DSH
4. 在侧栏打开 **Harness Kit** → 「＋ 工作区」→ 创建并初始化工作区

### 命令行安装

```sh
dsh plugin --profile desktop add dsh-harness-kit@0.3.3
```

需要先完全退出 DSH Desktop；其他 profile 把 `desktop` 换成实际名称。

### 从源码安装

```sh
dsh plugin --profile desktop add /绝对路径/HarnessKit
```

安装后侧栏会出现 Harness Kit 面板。插件每小时检查一次 npm 最新版本；有新版本时顶栏会提示，更新仍需在 Plugins 页手动确认。还需要先创建一个工作区，才能使用任务、流程和审批功能。

要求：DSH 0.2.x，带 Web 客户端（Desktop 或 `dsh web`）；`git` 与 `Python 3`（向导会检查并给出安装命令）；一个 DSH 会话工作目录作为 Harness 工作区。

---

## 它先帮你把项目变成 AI 能读懂的样子

Harness Kit 不只是"加流程"。创建完成后点「启动初始化编排」，它会探测已登记的子工程，把 AI 每次都要重新摸索的项目知识补齐：

- 根目录 `AGENTS.md`；已有 `CLAUDE.md` 不覆盖，DSH 也会读取；子工程地图随新增仓库自动更新（只改标记块，保留人工内容；旧版生成文件会自动补标记）
- 每个子工程的 `AGENTS.md`（已有 `CLAUDE.md` 则保留）与 `<子工程>/.harness/build.json`
- `docs/CODE_STANDARDS.md`（标准/完整档）与模块级 `AGENTS.md`（完整档）
- `codebase-guide/`：工作区级架构骨架；子工程地图由初始化自动维护，架构散文按需补全
- 每个子工程的 `.codegraph/`（可选）：类、方法、调用链索引，AI 直接查，不必全量读代码
- `.harness/scripts`、`rules`、`templates`：看板、体检、规格校验与编码底线

初始化分三档：`minimal`（AGENTS + build）、`standard`（+ 编码规范）、`full`（+ 模块文档）。
内置专用模板：Java Maven / Gradle、.NET、Vue / uni-app、Node（React / Next / Nest / Express）、Go、Python、Rust；未内置的技术栈走通用模板，会明确标注并只生成精简内容。生成前先给计划确认；已存在的文件跳过，
`build.json` 只补缺失键，不覆盖人工定制值。CodeGraph 默认不自动全局安装，缺失时会询问安装或跳过。

---

## 为什么先讲资产仓库

Harness Kit 和“直接开一个 AI 会话写代码”最大的区别，不是多了几个角色，而是**每一轮的上下文有地方落**。

代码仓库只记录“最后改成了什么”，记不下需求为什么这么定、方案否过哪些路、哪里踩过坑。会话一关，这些就散了；下一个人或下一轮 AI 只能重新问、重新猜。Harness Kit 把这些沉淀到独立的 **资产仓库** `.harness/`：

- `specs/`：系统已经有什么能力、边界在哪
- `memory/`：踩过的坑、根因、防复发办法
- `deliverables/`：每轮需求、设计、评审、测试、归档
- `tasks/`：共享看板和认领，谁在做什么一眼能看到
- `agents/ flows/ rules/`：团队自己的角色、流程和编码底线

它刻意和代码仓库分开：

- 代码按代码的节奏提交、评审、合并；资产按轮次沉淀，不跟着某次代码提交消失；
- 资产是纯 Markdown + git，能 diff、能回溯、能交接，不锁在某个工具或某台机器；
- 团队共享同一份资产，新人读的是项目事实，不是口口相传；
- `local/` 和 `scripts/` 不入库，本机状态和插件运行时不会污染共享资产。

带来的结果很直接：**任务越做越多，资产越用越厚；下一轮不用从零解释项目。** 这就是“AI 执行、人把关、资产沉淀”里的第三件事。

> 想先看目录结构，可以跳到后面的「资产仓库」；现在只需要知道：它是项目记忆，不是代码的附属品。

---

## 三步上手（不用记命令）

### 1. 打开侧栏，新建工作区

侧栏打开 **Harness Kit** → 「＋ 工作区」→「新建工作区」：

- 选一个本地目录（可以是空目录）
- 选资产仓库：本地模式 / 新建 git 仓库 / 绑定团队 git 仓库
- 登记子工程（仓库地址、角色、分支均为必填），也可以稍后添加
- 点「创建并初始化」

向导会先做**环境检查**：缺 `git` 或 `Python 3` 时直接给出对应平台的安装命令，不用提交后才发现失败。初始化在后台执行，刷新页面不会中断，完成后面板给出报告；点「启动初始化编排」即可探测子工程并生成文档/索引（见上一节）。

![新建工作区：目录、资产仓库、子工程与环境检查](docs/assets/ui-onboarding.png)

### 2. 点「＋」立项

- 选「需求」或「快速修复」
- 写一句话描述；任务名可以留空，自动生成英文短名
- 可选附多份参考材料：工作区文件、图片、整个原型目录，或从本机多选/拖入上传。立项时统一拷入任务 `inputs/` 并生成索引，PM 会先读索引再逐张看原型图
- 可选按仓选择**开发基线**；内核会从该基线新建 `feat/harness-<任务>`，它同时是 BA/SA/RR 的分析基点和归档合入目标

点「立项」后会自动打开一个**专属会话**开始执行：需求模式从 proposal 起草开始，fix 模式从缺陷文档与质量门开始。

![新建任务：需求/快速修复、多参考材料与开发基线（当前字段示意图）](docs/assets/ui-new-task.png)

### 3. 回到面板推进

- 任务卡片在「规划中 / 实施中 / 待归档」三列之间移动
- 「需要你」列出等你处理的事：审批、待归档、同步落后或冲突、工作区分支占用裁决
- 顶栏「拉取」只更新远端，未提交改动会自动暂存并恢复；「提交并同步」先预览待提交文件，可逐项勾选后再提交并 push
- 点「继续会话」直达对应会话；处理完审批后自动接续下一阶段（默认开启，可在 `.harness/kit.json` 设 `autoAdvance: false` 关闭）
- 完成后归档，卡片进入底部「历史任务板」
- 🕘 看团队动态：谁在什么时候归档了什么
- ⚙ 配置：子工程基线分支、自动同步、团队/本机模型映射

![作战室：需要你、规划/实施/待归档三列与历史任务板](docs/assets/ui-war-room.png)

> 新建任务图为当前字段示意图；其余截图使用示例工作区（`acme-platform`），不是真实项目数据。

> **审批由人写下，面板只提醒、不代写**——审批 1 写进 `proposal.md`，质量门裁决写进 `bugfix.md`。这是刻意设计，防止审批流于形式。
>
> 面板覆盖日常操作；资产换绑、删除子工程、批量执行仍走命令（见下方速查）。

---

## 它和"个人 Vibe Coding"有什么不同

| 维度 | 个人 Vibe Coding | Harness Kit |
|---|---|---|
| 上下文 | 留在会话里，关掉就散 | 落进 `.harness/`，可 diff、可提交、可交接 |
| 质量 | 靠个人当时的审查状态 | 固定角色 + 审批点 + 工具护栏 |
| 协作 | 各开各的会话，靠口头同步 | 任务认领、并行 worktree、测试环境租约 |
| 模型 | 一个模型从头用到尾 | 角色/阶段级路由，强模型只用在关键处 |
| 审计 | 聊天记录 | 产物 + 审批标记 + git 历史 |
| 适用 | 一次性、探索性、短平快 | 需要稳定质量、反复迭代、可交接 |

Vibe Coding 的优势是"想到就写"，代价是把成本推给未来：返工、审查、上下文重建。Harness Kit 把一部分成本提前到规格和门禁上——**单文件小改会更慢，需要反复迭代、跨模块、隔一段时间再回来接手的活会更快。**

---

## 为什么值得用，哪怕只有你一个人

下面这些不要求你先有一个团队。一个人开发时，harness 解决的是"三个月后的你"、"换一台机器的你"、"下一次会话的你"：流程保证稳定，资产沉淀保证不用重讲。

### 审查成本：给自己第二双眼睛

AI 写得越快，需要看的越多。固定角色让 CR/TE 各自只做一件事，产出 `code-review.md`、`test-report.md`，审查有对象、有结论，而不是凭当天状态扫一眼。

### 交接成本：交接对象也可能是未来的你

上下文不在会话里，而在 `proposal.md`、`requirements.md`、`design.md` 里。隔一个月回来，或换一个人接手，读文件就能继续，不需要重新讲一遍背景。

### 一致性：不取决于当天的状态

四档流程 + fix 直通 + 固定审批点，让"怎么做"成为可重复的流程，而不是个人习惯。角色和流程都是纯文件，项目可以在 `.harness/agents/`、`.harness/flows/` 里覆写。

### 并行：同时推进多个任务也不互相踩

看板认领、池化 worktree、测试环境串行租约，解决多个任务同时跑时最容易出的三类冲突：重复做、分支互相污染、抢测试环境。

### 模型成本：好钢用在刀刃上

方案和难审代码用强模型，样板任务用快模型；团队默认映射写在 `.harness/kit.json`，个人可用 `.harness/local/models.json` 覆盖（不提交、不同步），每条绑定可设置推理等级，不绑死某个 provider。

### 资产沉淀：一个人用尤其明显

每跑完一轮，`specs/` 与 `memory/` 都会沉淀进资产仓库：这次的踩坑、上次的规格。**用得越久，资产越厚，下一次从零解释的成本越低。** 模板和规则也在 `.harness/` 里，可以按自己的习惯改写并提交。

### 数据与安全

插件本地运行，零运行时依赖、无安装脚本、不收集遥测；项目资产在你自己的 git 仓库里（共享时就是团队仓库）；模型请求只发往你配置的 provider。

---

## 它怎么工作

### 七个角色

| 角色 | 负责 | 典型产出 |
|---|---|---|
| Project Manager | 由当前会话 Lead 承担：编排、复核、推进审批与看板 | `proposal.md`、看板 |
| Business Analyst | 需求澄清与验收标准 | `requirements.md` |
| Solution Architect | 技术方案与影响面分析 | `design.md` |
| Readiness Reviewer | 方案就绪评审，给出 PASS / BLOCK | `readiness-report.md` |
| Developer | TDD 实施与自测 | 代码、`dev-log.md` |
| Code Reviewer | 代码审查，给出 PASS / 打回 | `code-review.md` |
| Test Engineer | 构建、单测、关键路径验证 | `test-report.md` |

### 四档流程 + fix 直通

| 流程 | 适用 | 路径 |
|---|---|---|
| `standard` | 新功能、跨模块 | BA → SA → RR → 审批 1 → Dev → CR → TE → 审批 2 |
| `quick` | 小改动 | BA → SA（就绪自评）→ 审批 1 → Dev → CR → TE → 审批 2 |
| `bugfix` | 缺陷修复（全流程） | BA（`bugfix.md`）→ 审批 1 → Dev → CR → TE → 审批 2 |
| `refactor` | 重构、跨模块 | SA 影响面 → BA → SA → RR → 审批 1 → Dev → CR → TE → 审批 2 |
| `fix` 直通 | 轻量修复 | 质量门 → Dev →（`--full` 含 CR/TE；`--light` 只验证）→ 归档 |

### 审批点与护栏

- 审批 1：方案阶段结束，人决定是否进入开发
- 质量门：快速修复由人裁决「轻量」或「--full」
- 审批 2：实施与测试结束，人决定是否归档
- 护栏：质量门未裁决时禁止写源码区；破坏性 git 命令（`reset --hard`、`clean -f`、`push --force`）直接拦截

#### 远程审批（飞书）

人不在电脑前时，审批可以转到飞书私聊：

0. **个人版账号先创建企业租户**（已有企业租户可跳过）：打开 [飞书管理后台](https://admin.feishu.cn/) → 用手机号登录 → 创建企业/团队，填写企业名称和人员规模。只有自己也能免费创建，不需要营业执照或企业认证。创建后切换到该企业；旧应用不会迁移，必须在新企业下新建「企业自建应用」
1. 在设置页「IM 通知」把飞书渠道打开，按引导创建企业自建应用（机器人能力、`im:message` / `im:message:readonly` / `contact:contact.base:readonly`，长连接订阅 `im.message.receive_v1` 与 `card.action.trigger`）。必须使用**企业/团队租户**：飞书个人版租户调用 `tenant_access_token` 会被平台策略拒绝（21001），无法获取 Open ID
2. 填 App ID / App Secret，点「获取 Open ID」自动带出你的用户 ID
3. 先「发送测试消息」，成功后才能勾选启用（勾选/取消会立即保存；App ID/Secret/Open ID 修改后仍需点保存）
4. 之后 HK 审批/澄清、以及 DSH 的工具权限弹窗（如 `danger-full-access`、需要审批的 bash 操作）都会同时出现在 DSH 和飞书卡片，任意一端先答先得；同一审批请在一端答完，多题审批支持“飞书先答部分 + DSH 答完剩余”的合并
5. 权限审批卡片的「允许一次」只对本次操作生效，不会保存长期授权；卡片默认 10 分钟过期，可在 IM 设置里调整。飞书先答时 DSH 里的同一张权限卡片会自动收起

配置只存本机 `.harness/local/im-config.json`（`0600`），不提交、不同步。企微/钉钉目前是占位。

### 资产仓库

`.harness/` 就是资产仓库的工作副本：

```
.harness/
├── kit.json              # 子工程、团队默认模型映射、资产仓库绑定
├── deliverables/         # 每轮交付物 + _archive/
├── specs/                # 能力规格，按轮次追加
├── memory/               # 踩坑记忆，一人一文件
├── tasks/                # 看板 + 共享认领记录
├── local/                # 本机状态（会话绑定、worktree、租约、本地配置、模型覆盖）
├── agents/ flows/        # 项目级角色/流程覆写
└── scripts/ rules/       # 随插件版本刷新，不入资产仓库
```

### 并行与模型路由

- 任务分支基点：任务创建时显式指定 `--base` 且主工作树干净时，apply 会先 fetch 该基点，再把主工作树切到新的任务分支；主树脏或停在其他 harness 任务分支时仍走 slot/裁决
- 池化 worktree：多个任务同时开发时，按仓库分配复用工作区，避免分支互相污染
- 测试环境租约：`/hk-te` 保证同一时间只有一个任务占用测试环境
- 模型路由：`kit.json` 提供团队默认，`.harness/local/models.json` 提供本机覆盖；每级都把角色名（优先）或逻辑名（`reasoning` / `coding` / `fast`）映射到 provider/model，未映射时回退会话默认
- 零人工收尾：`/hk close` 先同步目标基线，再把干净任务分支本地合入、释放槽位并删除已合入分支。不自动 push；冲突时保留本机现场并在面板给出保留目标/任务/手动/暂不归档，`--continue` 继续、`--abort` 清理；目标异常在归档前停下。`--no-merge` 只归档文档，`--dry-run` 只预演。
- 每轮运行统计：归档写入 `_archive/<任务>/metrics/R<N>.json`，记录实际 provider/model/推理等级、token 分项、活动耗时和工具失败；面板可实时查看同一份汇总。不记录 prompt、消息正文或原始 session id。

---

## 命令速查

`/hk` 是统一入口（`/hk init | task | close | doctor`），下面是对应的展开形式。四个日常入口：

| 命令 | 作用 |
|---|---|
| `/hk init [--assets <url\|init\|local>]` | 初始化/修复 `.harness/`，绑定资产仓库 |
| `/hk task [<任务>] <描述> [--file <路径>]... [--base <仓:分支,…>] [--fix]` | 启动任务；可重复 `--file` 引用材料；`--base` 按仓固定分析与归档合入基点；`--fix` 走快速修复 |
| `/hk close <任务> [--merge\|--no-merge] [--dry-run] [--continue\|--abort\|--finalize]` | 归档本轮、收尾工作区并写入运行统计；冲突后可继续/清理现场，资产收尾后确认归档完成 |
| `/hk doctor [--fix]` | 体检；`--fix` 修复确定性缺件 |

高级别名继续可用：

| 命令 | 作用 |
|---|---|
| `/hk-setup [--add <git-url>]` | 登记代码仓库到 `kit.json`，缺少的自动 clone |
| `/hk-new` / `/hk-fix` | 任务创建别名 |
| `/hk-propose` / `/hk-apply` | 自动续接失败时的人工恢复入口 |
| `/hk-archive` | `/hk close` 的别名 |
| `/hk-te [acquire\|release <任务> \| status]` | 测试环境串行租约 |
| `/hk-local [...]` | 发现/确认 git-ignored 本地配置 |
| `/hk-sync [--allow-deletions]` | 资产仓库同步（提交 → rebase → 追加合并 → push）；默认拦截核心资产批量删除/浅克隆，防误推 |

---

## 兼容性与已知限制

- 声明 DSH 范围 `>=0.2.0 <0.3.0`；DSH 0.3 发布后需要新的插件版本
- 面板是 Web 端功能；命令与护栏在加载 Host 插件的 profile 中可用
- 内置 `ai-coding` 内容包与面板文案以中文为主；角色/流程是纯文件，可按项目覆写
- 暂不支持 MCP 宿主（Claude Code / WorkBuddy 等），当前聚焦 DSH
- 面板不代写审批、不做资产换绑；这些操作保留在会话命令里

---

## FAQ

**会不会比直接让 AI 写更慢？**
单文件小改会；需要反复迭代、跨模块、隔一段时间再回来接手的活不会。它把返工和交接成本提前，而不是消灭。

**一个人有必要用吗？**
有。一个人最容易丢的是上下文和节奏：harness 把每轮的规格、踩坑和决策留在文件里，下次不用重新解释；CR/TE 角色相当于固定的第二遍审查；初始化补齐的 `AGENTS.md`（或已有 `CLAUDE.md`）、`build.json`，以及可选的 CodeGraph 索引，让 AI 不必每次重读整个项目。

**必须走完整流程吗？**
不用。四档流程 + `/hk-fix` 直通，可以先只用轻量档；流程档位在立项时确定。

**怎么共享？**
资产仓库就是 git。每个人在自己机器上有独立工作区，`.harness/` 绑定同一个资产仓库，靠 `/hk-sync` 或 git 同步。一个人用本地模式即可，绑定 git 是为了换机、备份和以后共享。

**数据去哪？**
项目资产在本地 `.harness/` 和你的 git（共享时就是团队仓库）；插件不收集、不上传遥测；模型请求只发往你配置的 provider。

**同事的 DSH 有决策弹窗，但飞书没收到？**
IM 配置只存本机 `.harness/local/im-config.json`，按工作区隔离，不随资产仓库同步。同事的机器/工作区需要单独填写飞书配置、完成测试发送，并勾选「启用飞书审批通知」后保存；**测试消息正常只证明 App 凭据和目标 Open ID 可用，不代表审批推送已启用**。问题数量本身没有 10 条上限；飞书侧一次只发当前一题，答完再发下一题。若同事已配置但仍没收到，查看 `.harness/local/im-audit.jsonl`：没有 `started` 记录说明桥接没有发出（看 `notify-failed` / `connect-failed` 的 `error`）；有 `started` 则检查目标 Open ID 是否本人、飞书应用是否开通 `im:message` 并能正常发消息。修改 IM 配置后无需重启 DSH，下一次提问会自动重建连接。

**DSH 的权限弹窗（如 `danger-full-access`）飞书没收到？**
权限弹窗现在也走 `approval/request` 桥接，但只在**已启用飞书审批通知**的工作区推送，且与 DSH 弹窗先答先得。若 DSH 弹窗出现而飞书没有，先确认启用开关已勾选、目标 Open ID 是本人；再看 `.harness/local/im-audit.jsonl` 是否有 `started`。权限卡片默认 10 分钟过期（设置页「权限审批过期」可调），过期后工具调用会失败关闭；重新发起操作即可再推一次。

**飞书获取 Open ID 报 `21001 Access denied due to platform policy`？**
这是飞书平台策略拒绝，不是 App ID/Secret 或插件权限问题。「企业自建应用」是应用类型，不等于企业租户；个人租户里也能创建该类型应用，但 `tenant_access_token` 仍会被拒。请换用企业/团队租户，在该租户的开放平台**新建**应用（旧应用不会随租户切换迁移）。若已是企业租户，请管理员检查应用发布状态、可用范围和安全策略，或联系飞书客服。

**更新时提示 `ERR_PNPM_IGNORED_BUILDS: protobufjs` 怎么办？**
这是 0.3.1 及更早版本的问题：飞书 SDK 依赖 `protobufjs`，pnpm 11 默认要求审批依赖构建脚本。
0.3.2 起飞书 SDK 已预打包，不再产生这个依赖。旧版本可在 profile 的 `pnpm-workspace.yaml`
加入 `allowBuilds: { protobufjs: true }`，或按更新提示允许 `protobufjs` 构建后重试；该脚本
只检查版本兼容性，不联网。

**支持哪些宿主？**
当前只支持 DeepSeek Harness。MCP 宿主（Claude Code 等）尚未实现，文档不会假装支持。

---

## 开发

```sh
npm test              # mock agent 回归套件
npm run pack:check    # 打包并校验发布内容
```

Client 与面板改动仍需在真实 Web GUI 里手动验证。

## 参与与反馈

- 问题与建议：https://github.com/LaoLiang-agent/HarnessKit/issues
- 发布与维护流程见 [docs/PUBLISHING.md](docs/PUBLISHING.md)

## License

MIT © 2026 leo，见 [LICENSE](LICENSE)。
