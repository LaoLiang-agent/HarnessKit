# Harness 工具执行纪律（Worker 执行层）

> 面向 BA / SA / RR / Dev / CR / TE 的**执行层**纪律，派发时随消息内嵌。
> 与 `rules/core.md` §10（上下文读取）、§11（编排噪音）同向：core.md 管 PM 的编排节奏，本文件管 Worker 怎么调工具。
>
> **背景（2026-11-27 实测）**：模型调用无状态，每一步都重发全部历史。一次 standard 任务（主会话 + 9 个子代理）共 2020 步、6.9 亿输入 token，平均上下文 34 万、峰值 72.7 万——**每多一步，就多付一次当时上下文的钱**。上下文 40 万时，一次 `grep` 也值 40 万 token。

## 1. 成本模型

- 一步的成本 ≈ 当前上下文长度；步数比单次输出大小重要得多。
- 优化优先级：**合并同类 → 截断输出 → 少读 → 少步**。
- 判断标准：这次调用新信息量是否值得一整轮重发？不值得就并到下一步。

## 2. 读：一次取够，只取需要的

- 已知路径读文件用 `read`（`offset`/`limit`）；小文件（少于 200 行）可以直接 `cat`，**超过约 300 行的文件禁止整份 `cat`**，只读目标窗口。
- 定位先 `grep -n`，再按行号 `read` 窗口（命中行 ±30 行），不要整份通读。
- 同类只读探查合并成一条命令，用分隔标题区分：

```sh
echo '=== A: 定义 ==='; grep -rn 'class FeatureBinding' services/backend | head -20
echo '=== B: 引用 ==='; grep -rln 'FeatureBinding' services/backend | grep -v '/test/' | head -30
```

- 探索允许迭代，但每次必须更窄：`-l` 列文件 → `-n` 定行 → 读窗口。禁止连续三次同宽度检索。
- 同一文件同一轮只读一次；改完用 `git diff` 或局部读取验证，不重新通读全文。

## 3. 写：按节批量，禁止千刀万剐

- 大文档（> 8 KB）**禁止几十行一次的碎 `edit`**。实测某任务对一份 92 KB 文档做了 110 次 `edit`，平均每次 215 字节，等于 110 轮全量上下文。
- 改文档按章节批量（每次 1–3 KB），或用一个脚本一次 apply 多个替换；
- 改代码把同文件的多处改动合并到一次编辑，不要一行一步；
- **不要用 `write` 整篇重写已有大文件**（会丢历史内容，且单次输出过长可能被截断）；`write` 只用于新建文件或明确的全量替换。
- 批量替换脚本必须可重复执行，改完立刻 `git diff --stat` 自检。

## 4. 输出：截断有规矩

- **禁止裸 `| head -N`**：错误摘要几乎总在尾部（Maven `BUILD FAILURE`、Spring `APPLICATION FAILED`、异常栈尾）。
- 首尾模板（处理日志默认用它）：

```sh
{ head -40; echo '... (truncated) ...'; tail -40; } < /tmp/build.log
```

- 查错误一律带上下文：`grep -n -A5 -E 'ERROR|FAIL|Exception|Caused by' /tmp/build.log`。
- 构建/测试日志只回「末 30 行 + 关键字命中行」；需要更多再单独取，不要回贴全量。

## 5. 等待：禁止 sleep 轮询

- bash 工具默认 `timeoutMs=60000`。写 `sleep 90` 会被杀在 60 秒，然后只能再发一次——实测某任务因此产生 **131 次轮询，占它 6 小时生命周期里的 2.2 小时工具等待**。
- 等就绪统一用脚本，一次调用完成：

```sh
python3 .harness/scripts/wait_ready.py --port 127.0.0.1:9778 --timeout 300
python3 .harness/scripts/wait_ready.py --file /tmp/be.log --grep 'Started IIOTApplication' --timeout 300
python3 .harness/scripts/wait_ready.py --url http://127.0.0.1:9778/api/health --timeout 120
```

- 若 `.harness/scripts/wait_ready.py` 不存在（老工程未物化），先跑 `/hk-doctor --fix` 补齐再调用；不要绕回 `sleep` 轮询。
- 调用时显式传 `timeoutMs` ≈ (脚本 `--timeout` + 30) × 1000，否则 60 秒就被杀。
- 长任务（构建、E2E）用后台 job + `job_output(wait: true)`；收尾 `job_kill` 或确认已 settle，不留孤儿进程。
- 自写等待循环必须带截止时间与成功/失败标记，结束时打 `tail -30` 日志。

## 6. 不得被优化掉的验证点

- **TDD 红绿灯**：新增测试必须单独跑一次确认 FAIL（红灯），实现后单独跑一次确认 PASS（绿灯）。允许合并编辑，**禁止把这两次验证合并**。
- **TE 环境新鲜度**：重启后端 → `wait_ready.py` 等就绪 → 再取证。顺序不变，只换等待方式。
- **BLOCK 判定**：必须基于完整错误证据（尾部日志 / 关键字命中），不得因截断误判为「无错误」。

## 7. 进入新阶段前自检

① 这一步能和上一步合并吗？② 输出能截断吗？③ 这份内容本轮读过吗？④ 有没有在等一件本可以用 `wait_ready.py` 等的事？
