# 通用工程法则（每次必读）

> 这里放**跨模块、每次任务都必须遵守**的工程经验：构建/测试/环境/工具链/提交流程上的坑。
> 由 `memory/index.md` 顶部内联，PM 读索引即读到；不参与记忆排名、不会被降温。
>
> 写法：每条 ≤2 行、可执行、不依赖具体任务上下文。超过 15 条说明该升级为脚本/门禁/规则，而不是继续堆这里。
> 「某种报错 → 根因」这类带上下文的经验不写这里，写 `memory/entries/`。

- **Windows 上写文件必须显式 UTF-8**：PowerShell 的 `>`、`Add-Content`、`Out-File` 默认 GBK/UTF-16；写 `.harness` 内的 md/json 后跑 `python3 .harness/scripts/memory_index.py encode` 或 `spec_lint.py` 复核。
- **编译产物 ≠ 运行实例**：Java 服务改完后要更新 `apps/modules/*.jar` 并重启；只 `mvn compile` 会继续验证旧行为。
- **资产仓库先同步再改动**：动 `.harness/specs|memory|tasks` 前先 `/hk-sync`，避免在旧版本上改出冲突；冲突标记不允许提交（同步会拦）。
- **命令证据要可复制**：验收结论里的 PASS/FAIL 必须附命令与关键输出，不写「已验证」。
- **提交身份用本机 git 配置**：禁止 `--author`、禁止改 `user.name/user.email`，author 用于 blame 与贡献统计。
