# 发布红线（每次会话必须遵守）

1. **版本号必须由人明确给出**：没有得到用户明确指定的版本号之前，禁止修改
   `package.json.version`、禁止 `npm version`、禁止打 `v*` tag。
2. **禁止本地 `npm publish` / `pnpm publish` / `yarn publish`**。本仓库的 npm
   发布只由 CI 完成：推送 `vX.Y.Z` tag 后自动触发。
3. 发版顺序固定为：
   - 用户明确版本号
   - 更新 `package.json` / `package-lock.json` / `CHANGELOG.md` / README 安装版本
   - 在 `package.json` 写 `highlights`（1~3 条用户可见变化，每条 ≤48 字符；更新弹窗的「本版看点」）
   - `npm test` + `npm run pack:check`
   - 提交 `chore: release X.Y.Z`
   - 打 annotated tag `vX.Y.Z`
   - `git push origin main` 和 `git push origin vX.Y.Z`
   - 等 CI 发布，不要手动 publish
4. 用户只说“提交”“发版”但没给版本号时，先问版本号；不要自行推断。

5. 可选：`scripts/release.sh <version> [--dry-run] [--no-push]` 固化上述顺序；
   脚本只 bump/commit/tag/push，不执行 `npm publish`。不强制所有人使用。

# 数据安全红线（每次会话必须遵守）

本仓库是公开仓库（`github.com/LaoLiang-agent/HarnessKit`），`dsh-harness-kit` 也发布到 npm。
**客户源码与真实运行数据一律不得入库。**

1. **禁止提交真实会话日志**：DSH 的 `session*.jsonl(.zstd)` 含完整源码片段、SQL、内网地址、
   日志与凭据样式字符串（实测单个 Dev 会话 12MB、1.3 万行代码、80+ 口令样式字段）。
   任何情况下都不得复制进本仓库（`test/`、`docs/`、`packs/` 都不行）。
2. **测试夹具必须是合成的**：`test/fixtures/**` 只能人工构造事件序列，路径统一用 `/ws/…`，
   不得出现真实项目名、代码、SQL、IP、域名、凭据。
3. **分析/统计产物只保留数字**：`scripts/eval-session.mjs --json` 不得输出命令原文、文件路径、
   消息正文；人读输出默认也不打印命令，只有显式 `--commands` 才显示，且仅限本机终端。
   `scripts/eval-assets.mjs` 是作者侧工具：人读输出含逐文件明细时必须在标题显式标注
   「仅本机、用于定位」，`--json` 默认只输出数字，逐文件明细要显式 `--files`。
4. **真实会话只在本机读**：直接读 `~/.dsh/sessions/…`，不复制、不缓存到仓库目录；
   确需留档的脱敏结果写入 `<工作区>/.harness/local/`（已 gitignore）。
5. **归档 metrics 仍只收元数据**：`kernel/metrics.js` 不得采集 prompt / 消息正文 / 工具参数 / 原始 session id。
6. **门禁记录（`verdicts.jsonl`）只收判定元数据**：`kernel/verdicts.js` 写入共享 `.harness` 的记录不得含原始
   session id、对话引文、绝对路径、命令原文；这些只落 `.harness/local/verdicts-audit.jsonl`（本机，已 gitignore）。
