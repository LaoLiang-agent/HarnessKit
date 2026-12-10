# 工程记忆规则

> 三层结构，各司其职：
> - `.harness/rules/engineering.md`：**通用法则**，跨模块、每次必读，不做排名（`memory/index.md` 顶部内联）。
> - `memory/entries/`：**具体故障经验**（事实源，一人一文件）。
> - `memory/index.md`：**路由表**（通用法则 + 按域入口 + 最近新增），`memory/views/<scope>.md`：**分域视图**（只读与任务相关的域）。
> - `memory/cold.md`：cold 全量表，默认不读，用 `search` 按需查。

## 升级须知（0.3.12+ 分层记忆）

> 本仓库记忆从 0.3.12 起是**分层格式**：`index.md` 是路由表，hot 条目只在 `views/<scope>.md`。
> **旧版插件（≤0.3.11）**的 `memory_index.py check` 只认 `index.md` / `cold.md` 里的条目表，
> 拉到本仓库后 `/hk-archive <任务> --finish` 会报 `entry missing from indexes` 并卡住。

- **升级后**：跑一次 `/hk-init`（或 `/hk-doctor --fix`）刷新 `.harness/scripts/`，再执行
  `python3 .harness/scripts/memory_index.py sync`；之后正常用 `search` / `add` / `touch`。
- **升级前必须归档**：先用**旧脚本**手动 `python3 .harness/scripts/memory_index.py sync`
  把 `index.md` 临时改回平表，再 `--finish`；升级后再 `sync` 一次恢复分层（旧索引会被覆盖，不丢条目）。
- 旧版不读 `views/` 与 `rules/engineering.md`，知识仍在 `entries/`，**不会丢数据**，只是看不到。

## 命名与字段

| 字段 | 格式 | 示例 | 约束 |
|---|---|---|---|
| 文件 | `YYYY-MM-DD_<scope>_<slug>.md` | `2026-04-22_shared_pm-heartbeat-drift.md` | scope 小写；slug kebab-case、3-6 词 |
| id | `M-YYYYMMDD-<scope>-<slug>` | `M-20260422-shared-pm-heartbeat-drift` | frontmatter 稳定 id，不随文件名改 |
| scope | 六选一 | backend / frontend / mobile / tooling / infra / shared | 不许自造；跨多域优先 shared |
| tags | YAML 数组 | `[pagination, env, NaN]` | 3-5 个关键词 |
| areas | YAML 数组（建议填） | `[phm/**, kafka-common/**]` | 模块/路径 glob，决定分域视图按哪个域加载 |
| symptoms | YAML 数组（建议填） | `["Invalid keystore format", "getArgument"]` | 错误文本/方法名/配置键，可复制 |
| symptom_key | 字符串（建议填） | `redisson-hincrby-stringcodec` | 归一化关键词，同 scope 内唯一，用于查重 |
| pinned | 布尔 | `true` | 高风险条目，不自动降温（全局上限 6） |
| status | hot / cold / retired | `cold` | 新条目默认 cold |
| confidence | single / team | `team` | 第二个任务或第二台机器也命中才升 team |
| supersedes | 旧 id | `M-2026...` | 合并时填，旧条目自动 retired |
| source_task | 任务名 | `phm-fix-x` | 产出该条目的任务（metrics 用） |

## 何时写 / 不写

| 写 | 不写 |
|---|---|
| CR REJECT / TE FAIL（实现层 bug） | 一次通过、0 REJECT/FAIL 的任务 |
| 开发中踩坑 ≥2 次尝试才解决 | 需求/方案本身错（应反馈到 proposal） |
| OS/依赖/配置类坑（有强复现性） | 同一任务内反复调试小细节（如 CSS 间距） |
| 编排层出现漂移（PM/Agent 契约不一致） | 没踩坑就没有经验要沉淀 |

**写入三问**（`memory_index.py add` 会校验）：换个人/换台机器能否复现？有可复制的证据吗？是不是改流程就能消掉？
只有本机环境才复现的（本地路径、个人 IDE 配置），写 `.harness/local/notes/`，不进共享资产。

## 流程优先

tooling / infra / shared 三类先问「能不能改流程（脚本·门禁·模板·命令·规则）」；能改流程就不写记忆，必须写时在条目里说明「流程优化排除」。

## 读取顺序（PM）

1. 先读 `memory/index.md`：看「通用法则」，再按本任务涉及的域打开 `views/<scope>.md`。
2. 域判断依据：`proposal.md`/需求里的模块、变更路径、`areas`；不确定时用
   `python3 .harness/scripts/memory_index.py search --terms "<错误文本/关键词>" --areas "<模块>"`。
3. 单任务最多读 3 条；读过并起作用的条目，归档时随 `touch --from-reads` 自动保活（读过的 entry 会记在本机 `.harness/local/memory-reads.jsonl`）。
4. cold 只在视图无匹配、或明确排查历史问题时用 `search` 查。

## hot 配额与降温

- **hot 不是全局榜单**：按域配额，backend 12 / frontend 8 / mobile 6 / tooling 10 / infra 8 / shared 5。
- 新条目默认 **cold**；被读取/复现（`touch`）后升 hot；`pinned` 不参与自动降温（上限 6 条）。
- 自动降温（`cool`）：主信号是「最后使用/创建早于 `--days`（默认 90 天）且未 pinned」；某域仍超配额时，按分数从低到高降温（分数 = pinned、使用次数、新鲜度、confidence、是否有 areas）。
- cold 不删除；再次使用 `touch <id>` 即可回 hot。

## 查重

`memory_index.py add` 会在写入前做确定性查重（同 scope 下 `symptom_key` 相同、symptoms/tags/areas/标题相似度 ≥0.5）。判「疑似重复」时不要新建：把新信息合并进现有条目（或 `--supersedes <旧 id>`）；确属新问题加 `--force`。

## 命令

```sh
python3 .harness/scripts/memory_index.py sync                    # 重建 index.md / views / cold.md
python3 .harness/scripts/memory_index.py search --terms "kafka,timeout" --areas phm
python3 .harness/scripts/memory_index.py add --file /tmp/draft.md --task <任务>
python3 .harness/scripts/memory_index.py touch <id>              # 单条保活/升 hot
python3 .harness/scripts/memory_index.py touch --from-reads      # 本任务读过的一批保活
python3 .harness/scripts/memory_index.py cool --apply            # 按年龄 + 配额降温
python3 .harness/scripts/memory_index.py check                   # 校验（配额/视图/重复/编码）
python3 .harness/scripts/memory_index.py stats --json            # 记忆指标
```
