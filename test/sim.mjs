// Harness Kit regression suite (mock-agent simulation, no DSH runtime needed).
// Usage: node test/sim.mjs   (from the bundle root; exits non-zero on failure)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 插件内部会自己 spawn `git commit`（资产仓库初始化/同步）。CI 与干净机器没有全局
// git 身份，会让这些子进程提交失败；给整套测试一个固定身份，让子进程继承。
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'harness-kit-test',
  GIT_AUTHOR_EMAIL: 'test@harness-kit.invalid',
  GIT_COMMITTER_NAME: 'harness-kit-test',
  GIT_COMMITTER_EMAIL: 'test@harness-kit.invalid',
});

const bundleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { registerCommands } = await import(path.join(bundleRoot, 'kernel/commands.js'));
const { installGuards } = await import(path.join(bundleRoot, 'kernel/guards.js'));
const { addSource, runInit, inspectDir, formatInitReport, syncRootAgents, verifyWorkspace } = await import(path.join(bundleRoot, 'kernel/setup.js'));
const { lockedSourcePaths, planningTasks } = await import(path.join(bundleRoot, 'kernel/state.js'));

const handlers = new Map();
// 模拟 host 服务表：命令 handler 用注册时的 ctx.get('agents') 找绑定会话的 live agent。
const liveAgents = new Map();
registerCommands({
  commands: { register: (d) => handlers.set(d.name, d.handler) },
  get: (name) => (name === 'agents' ? liveAgents : undefined),
});

const results = [];
const ok = (name, cond) => results.push({ name, cond: !!cond });
const section = (s) => results.push({ section: s });

const mkws = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hk-sim-'));
const agentFor = (ws, steered = []) => ({ session: { header: { cwd: ws } }, steer: (m) => steered.push(m.content[0].text) });
const readKitJson = (ws) => JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
const fake = (ws, rel, content) => {
  const abs = path.join(ws, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
};
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (args, cwd) => execSync(`git ${args}`, { cwd, encoding: 'utf8', env: gitEnv });
const run = (name, raw, ws, steered = []) => handlers.get(name)({ agent: agentFor(ws, steered), rawInput: raw });
const setMember = async (ws, display = 'Tester', slug = 'tester') => {
  const { setMember: sm } = await import(path.join(bundleRoot, 'kernel/members.js'));
  const r = sm(ws, { display, slug });
  if (r.error) throw new Error(r.error);
  return r.member;
};

const cleanups = [];
const ws0 = mkws();
cleanups.push(ws0);

// ---------------------------------------------------------------- hk-init base
section('hk-init 骨架/物化/幂等/编排');
{
  const ws = ws0;
  fake(ws, 'services/backend/.git/HEAD', 'ref: refs/heads/dev');
  fake(ws, 'services/backend/pom.xml', '<project><modules><module>core</module></modules></project>');
  fake(ws, 'services/backend/core/pom.xml', '<project/>');
  const steered = [];
  const res = await run('hk-init', '', ws, steered);
  ok('骨架+kit.json 生成', res.kind === 'success' && fs.existsSync(path.join(ws, '.harness/deliverables/_archive')));
  ok('services/* 自动扫描登记', readKitJson(ws).sources.some((s) => s.name === 'backend'));
  ok('scripts 物化', fs.existsSync(path.join(ws, '.harness/scripts/harness_init.py')));
  const tplPy = path.join(ws, '.harness/scripts/template.py');
  ok('模板取数脚本物化', fs.existsSync(tplPy));
  ok('模板内置在插件里（template.py 可取内容）', execFileSync('python3', [tplPy, 'java/maven-multimodule/build.tmpl'], { encoding: 'utf8', cwd: ws }).includes('install'));
  ok('模板不再物化到工作区', !fs.existsSync(path.join(ws, '.harness/templates')));
  ok('模板使用 AGENTS 命名', execFileSync('python3', [tplPy, '--path', 'java/maven-multimodule/root-AGENTS.tmpl'], { encoding: 'utf8', cwd: ws }).includes('root-AGENTS.tmpl'));
  ok('新工作区只生成 AGENTS，不生成 CLAUDE', fs.existsSync(path.join(ws, 'AGENTS.md')) && !fs.existsSync(path.join(ws, 'CLAUDE.md')));
  ok('根 AGENTS 子工程地图带维护标记', (() => { const t = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8'); return t.includes('<!-- hk:sources:begin -->') && t.includes('<!-- hk:sources:end -->') && t.includes('Windows 本机'); })());
  ok('根 AGENTS 看板资源说明含成员分片', fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8').includes('tasks/<成员>/board.md'));
  ok('assets.mode=local（默认）', readKitJson(ws).assets?.mode === 'local');
  ok('codebase-guide/overview.md 预置骨架', fs.readFileSync(path.join(ws, '.harness/codebase-guide/overview.md'), 'utf8').includes('项目架构总览'));
  ok('specs/_index.md 预置骨架（含跨域流程节）', (() => { const t = fs.readFileSync(path.join(ws, '.harness/specs/_index.md'), 'utf8'); return t.includes('系统能力索引') && t.includes('跨域流程'); })());
  ok('specs/spec-template.md 物化（frontmatter 契约）', fs.readFileSync(path.join(ws, '.harness/specs/spec-template.md'), 'utf8').includes('id_max_r'));
  ok('memory/index.md 预置路由表（通用法则 + 按域入口）', (() => { const t = fs.readFileSync(path.join(ws, '.harness/memory/index.md'), 'utf8'); return t.includes('通用法则') && t.includes('按域查看') && t.includes('views/backend.md'); })());
  ok('memory/views 六个域骨架与 rules/engineering.md 物化', ['backend', 'frontend', 'mobile', 'tooling', 'infra', 'shared'].every((x) => fs.existsSync(path.join(ws, `.harness/memory/views/${x}.md`))) && fs.existsSync(path.join(ws, '.harness/rules/engineering.md')));
  ok('memory/cold.md 与 README 预置', fs.existsSync(path.join(ws, '.harness/memory/cold.md')) && fs.readFileSync(path.join(ws, '.harness/memory/README.md'), 'utf8').includes('hot / cold'));
  ok('memory_index.py 物化', fs.existsSync(path.join(ws, '.harness/scripts/memory_index.py')));
  ok('memory/templates/entry.md 物化（含流程优化排除节）', fs.readFileSync(path.join(ws, '.harness/memory/templates/entry.md'), 'utf8').includes('流程优化排除'));
  ok('handoff 模板内置（template.py 可取，含读取清单）', execFileSync('python3', [tplPy, 'handoff.md'], { encoding: 'utf8', cwd: ws }).includes('读取清单'));
  ok('verify.py 物化（非子模块布局可跳过阶段1/2）', (() => { const p = path.join(ws, '.harness/scripts/verify.py'); return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('非子模块布局'); })());
  ok('rules/code-standards.md 物化（跨端编码底线）', (() => { const p = path.join(ws, '.harness/rules/code-standards.md'); return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('注入防护'); })());
  ok('spec_lint.py 物化（扁平/目录双布局）', (() => { const p = path.join(ws, '.harness/scripts/spec_lint.py'); return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('specs/<domain>.md'); })());
  ok('codebase-guide/index.md 路由表骨架', fs.readFileSync(path.join(ws, '.harness/codebase-guide/index.md'), 'utf8').includes('知识分布两层模型'));
  // 包资产契约：PM 前置检查不得硬依赖未随包物化的 check_harness.py；归档门禁指向随包的 spec_lint.py；shim 按存在性过滤
  const packAssets = path.join(bundleRoot, 'packs/ai-coding');
  const pmContract = fs.readFileSync(path.join(packAssets, 'agents/project-manager.md'), 'utf8');
  ok('PM 契约前置检查不硬依赖 check_harness.py 且不要求 CodeGraph', !pmContract.includes('必须先运行 `python3 .harness/scripts/check_harness.py') && !/codegraph/i.test(pmContract));
  ok('PM 契约归档门禁指向 spec_lint.py', pmContract.includes('spec_lint.py` PASS'));
  ok('harness.py shim 按存在性过滤命令', fs.readFileSync(path.join(packAssets, 'assets/scripts/harness.py'), 'utf8').includes('def available()'));
  ok('steer init 剧本（含探测/确认）', steered.length === 1 && steered[0].includes('harness_init.py --detect') && steered[0].includes('生成确认') && !/codegraph/i.test(steered[0]));
  // scripts 是 pack 管理运行时（能区分插件写入 vs 手改：手改保留并提示）；模板内置、不物化
  fs.writeFileSync(path.join(ws, '.harness/scripts/harness_init.py'), '# user modified\n');
  // 旧工作区遗留的物化副本：init 备份后清理，不再生成
  fs.mkdirSync(path.join(ws, '.harness/templates/go/service'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.harness/templates/go/service/root-CLAUDE.tmpl'), '# 旧命名\n');
  fs.writeFileSync(path.join(ws, '.harness/templates/handoff.md'), '# 旧物化\n');
  await run('hk-init', '', ws, []);
  ok('pack 管理：scripts 手改保留不覆盖', fs.readFileSync(path.join(ws, '.harness/scripts/harness_init.py'), 'utf8') === '# user modified\n');
  ok('旧物化模板备份后清理（不再生成 templates/ 与 overrides/）', (() => {
    const backupRoot = path.join(ws, '.harness/local/backup');
    const dir = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot).find((d) => d.startsWith('templates-')) : null;
    return !fs.existsSync(path.join(ws, '.harness/templates'))
      && !fs.existsSync(path.join(ws, '.harness/template-overrides'))
      && !!dir && fs.existsSync(path.join(backupRoot, dir, 'go/service/root-CLAUDE.tmpl'))
      && fs.existsSync(path.join(backupRoot, dir, 'handoff.md'));
  })());
  const giLines = fs.readFileSync(path.join(ws, '.harness/.gitignore'), 'utf8').split('\n').map((l) => l.trim());
  ok('.gitignore 排除 scripts/ 与 templates/', giLines.includes('scripts/') && giLines.includes('templates/'));
}

// ------------------------------------------------- hk-init assets binding
section('hk-init 资产仓库绑定三情形');
const remote = (() => {
  const tmp = mkws();
  cleanups.push(tmp);
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'memory/entries'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'memory/entries/team-lesson.md'), '# 团队踩坑\n');
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'legacy', path: 'services/legacy', role: 'backend', branch: 'dev' }] }));
  git('init -q', seed);
  git('add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} remote.git`, tmp);
  return path.join(tmp, 'remote.git');
})();
{
  const ws = mkws();
  cleanups.push(ws);
  const res = await run('hk-init', `--assets ${remote}`, ws);
  const kit = readKitJson(ws);
  ok('clone：远端 sources/记忆保留', kit.sources.some((s) => s.name === 'legacy') && fs.existsSync(path.join(ws, '.harness/memory/entries/team-lesson.md')));
  ok('clone：assets.mode=clone + url', kit.assets?.mode === 'clone' && kit.assets?.url === remote);
  ok('clone：结果文本含远端', res.text.includes('已绑定远端'));
  // 重跑初始化 + 同一 assets url（已绑定）→ 幂等跳过，不报"需人工合并"（2026-11-17 iot-test 事故）
  const againSame = await run('hk-init', `--assets ${remote}`, ws);
  ok('已绑定同一资产远端 → 重跑幂等成功', againSame.kind === 'success' && againSame.text.includes('已绑定远端') && !againSame.text.includes('人工取舍'));
}
{
  const ws = mkws();
  cleanups.push(ws);
  fs.mkdirSync(path.join(ws, '.harness/deliverables'), { recursive: true });
  const res = await run('hk-init', `--assets ${remote}`, ws);
  ok('非空远端 + 本地已有内容 → 拒绝且指引人工', res.kind === 'error' && res.text.includes('人工取舍') && res.text.includes('空仓库'));
}
{
  // 空远端 + 本地已有资产 → 自动接管：git init + 绑定 origin + 首次提交（含物化产物）+ push -u
  const tmp = mkws();
  cleanups.push(tmp);
  git('init -q --bare empty.git', tmp);
  const emptyRemote = path.join(tmp, 'empty.git');
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/memory/entries/local-lesson.md', '# 本地踩坑\n');
  const res = await run('hk-init', `--assets ${emptyRemote}`, ws);
  const kit = readKitJson(ws);
  ok('接管空远端：mode=clone + 本地文件保留', kit.assets?.mode === 'clone' && kit.assets?.url === emptyRemote && fs.existsSync(path.join(ws, '.harness/memory/entries/local-lesson.md')));
  ok('接管空远端：结果文本含已推送', res.text.includes('首次提交已推送'));
  const remoteFiles = git('ls-tree -r --name-only HEAD', emptyRemote);
  ok('接管空远端：远端含本地资产+7列看板', remoteFiles.includes('memory/entries/local-lesson.md') && git('show HEAD:tasks/board.md', emptyRemote).includes('| 任务名 | 状态 | Profile |'));
  ok('接管空远端：scripts 不入库 + 本地仍物化', !remoteFiles.split('\n').some((f) => f.startsWith('scripts/')) && fs.existsSync(path.join(ws, '.harness/scripts/verify.py')));
  ok('接管空远端：远端 .gitignore 排除 scripts/', git('show HEAD:.gitignore', emptyRemote).includes('scripts/'));
}
{
  // 迁移：scripts 已入库的老仓库，重跑 init 自动摘除追踪（本地文件保留）
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '--assets init', ws);
  const hd = path.join(ws, '.harness');
  git('add -f scripts && git commit -qm legacy-tracked', hd); // 模拟旧版入库状态
  ok('旧行为前置：scripts 曾被追踪', git('ls-files scripts', hd).trim().length > 0);
  await run('hk-init', '', ws);
  ok('迁移：scripts 摘除追踪 + 本地文件保留', git('ls-files scripts', hd).trim() === '' && fs.existsSync(path.join(hd, 'scripts/verify.py')));
}
{
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '--assets init', ws);
  const log = git('log --oneline', path.join(ws, '.harness'));
  ok('init：首次 commit + mode=init', log.includes('harness: workspace init') && readKitJson(ws).assets?.mode === 'init');
}
{
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  git('init -q && git add -A && git commit -qm manual', path.join(ws, '.harness'));
  git(`remote add origin ${remote}`, path.join(ws, '.harness'));
  await run('hk-init', '', ws);
  ok('手工绑定后重跑 → 自动探测回填', readKitJson(ws).assets?.mode === 'clone' && readKitJson(ws).assets?.url === remote);
}

// ---------------------------------------------------------------- hk-fix
await setMember(ws0);
section('hk-fix 直通');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  const res = await run('hk-fix', 'login-bug 登录偶发 401', ws, steered);
  ok('bugfix.md 脚手架生成', res.kind === 'success' && fs.existsSync(path.join(ws, '.harness/deliverables/login-bug/bugfix.md')));
  ok('steer fix 剧本（含 PM 角色/质量门）', steered.length === 1 && steered[0].includes('PM 角色') && steered[0].includes('质量门'));
  const fixClaim = fs.readFileSync(path.join(ws, '.harness/tasks/claims.json'), 'utf8').trim().split('\n')
    .map((x) => JSON.parse(x)).find((x) => x.task === 'login-bug');
  ok('fix 立项即写入任务所属', fixClaim && typeof fixClaim.by === 'string' && fixClaim.by.length > 0);
  const applyErr = await run('hk-apply', 'login-bug', ws, []);
  ok('fix 直通任务运行 /hk-apply → 指引在会话中回复通过', applyErr.kind === 'error' && applyErr.text.includes('fix 直通任务') && applyErr.text.includes('不要运行 /hk-apply'));
  const again = await run('hk-fix', 'login-bug 重复', ws, []);
  ok('任务目录已存在 → 拒绝重复', again.kind === 'error');
}

// ---------------------------------------------------------------- hk-fix 参考材料
section('hk-fix 参考材料与 hk-new 一致');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  fake(ws, 'req.md', '# 修复要求：登录偶发 401');
  fake(ws, 'docs/proto/home.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  const res = await run('hk-fix', 'fix-materials 修复登录偶发 401 --file req.md --file docs/proto', ws, steered);
  const taskDir = path.join(ws, '.harness/deliverables/fix-materials');
  ok('fix 参考材料拷入 inputs/ 并生成索引',
    res.kind === 'success' &&
    fs.existsSync(path.join(taskDir, 'inputs/req.md')) &&
    fs.existsSync(path.join(taskDir, 'inputs/proto/home.png')) &&
    fs.existsSync(path.join(taskDir, 'inputs/INDEX.md')));
  const bugfix = fs.readFileSync(path.join(taskDir, 'bugfix.md'), 'utf8');
  ok('bugfix.md 链接参考材料索引并统计图片', bugfix.includes('参考材料') && bugfix.includes('inputs/INDEX.md') && bugfix.includes('2 个文件') && bugfix.includes('图片 1'));
  ok('fix 剧本要求先读索引并逐张看图', steered.length === 1 && steered[0].includes('inputs/INDEX.md') && steered[0].includes('read_image'));
  ok('fix 结果提示参考材料已拷入', res.text.includes('参考材料已拷入') && res.text.includes('2 个文件'));
  const bad = await run('hk-fix', 'fix-bad 描述 --file nope.md', ws, []);
  ok('fix 材料缺失 → FAIL 且不残留目录', bad.kind === 'error' && !fs.existsSync(path.join(ws, '.harness/deliverables/fix-bad')));
}

// ---------------------------------------------------------------- hk-fix --base 与工作区分配
section('hk-fix 显式基线参与本次工作区分配');
{
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  await setMember(ws);
  // 主树停在普通分支 test：既不是 kit 基线 dev，也不是 feat/fix/harness-* 任务分支
  git('checkout -b test', repo);
  const blocked = await run('hk-fix', 'fix-base-block 描述', ws);
  ok('无 --base 时普通分支主树 → 人工裁决', blocked.kind === 'error' && blocked.code === 'workspace-foreign');
  ok('裁决文案改为「不自动开工」', blocked.text.includes('不自动开工') && !blocked.text.includes('不开发工'));
  ok('主树现场补充基线与当前分支', blocked.text.includes('基线：`dev`') && blocked.text.includes('当前分支：`test`'));
  ok('裁决后任务目录回滚（重跑不撞已存在目录）', !fs.existsSync(path.join(ws, '.harness/deliverables/fix-base-block')));
  ok('选项行可直接重跑', blocked.options?.[0]?.line === '/hk-fix fix-base-block --slot');
  const retried = await run('hk-fix', 'fix-base-block 描述 --slot', ws);
  ok('裁决后按 --slot 重跑成功', retried.kind === 'success' && retried.text.includes('slot-1'));
  // 旧版本遗留现场：目录与决策都在（本次改动前卡住的任务）→ 重跑自动清脚手架
  fake(ws, '.harness/deliverables/fix-base-legacy/bugfix.md', '# Bugfix：fix-base-legacy\n');
  const { recordDecision } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  recordDecision(ws, 'fix-base-legacy', { code: 'workspace-foreign', text: 'x', options: [] });
  const legacy = await run('hk-fix', 'fix-base-legacy 描述 --slot', ws);
  ok('旧遗留现场：重跑自动清脚手架并成功', legacy.kind === 'success');
  // 显式 --base：先落盘基线再分配，本次就生效（不再裁决，主树切到任务分支）
  const adopted = await run('hk-fix', 'fix-base-adopt 描述 --base backend:test', ws);
  ok('--base 首次运行即参与分配', adopted.kind === 'success');
  ok('主树切到 fix 任务分支', git('branch --show-current', repo).trim() === 'fix/harness-fix-base-adopt');
  ok('分配摘要标注 test 基点', adopted.text.includes('`fix/harness-fix-base-adopt` ← `test`'));
  ok('分析基线一并落盘', (() => {
    const spec = JSON.parse(fs.readFileSync(path.join(ws, '.harness/deliverables/fix-base-adopt/analysis-base.json'), 'utf8'));
    return spec.backend === 'test';
  })());
  const { describeMainWorktree } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const detail = await describeMainWorktree(ws, { name: 'backend', path: 'services/backend' }, { base: 'test' });
  ok('现场详情按判定基线展示（--base 与 kit 不同时）', detail.includes('基线：`test`'));
}

// ---------------------------------------------------------------- hk-archive
section('成员名门禁与分片写入');
{
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  const blockedNew = await run('hk-new', 'gate-task 描述', ws);
  ok('未设成员名 → /hk-new 拦截', blockedNew.kind === 'error' && blockedNew.text.includes('成员名'));
  const blockedFix = await run('hk-fix', 'gate-fix 描述', ws);
  ok('未设成员名 → /hk-fix 拦截', blockedFix.kind === 'error' && blockedFix.text.includes('成员名'));
  await setMember(ws, '张三', 'zhangsan');
  const created = await run('hk-fix', 'gate-fix 描述 --light', ws);
  ok('设置成员名后允许新建任务', created.kind === 'success' && fs.existsSync(path.join(ws, '.harness/tasks/zhangsan/board.md')));
  ok('OWNER 记录展示名与 slug', (() => {
    const owner = JSON.parse(fs.readFileSync(path.join(ws, '.harness/tasks/zhangsan/OWNER'), 'utf8'));
    return owner.slug === 'zhangsan' && owner.display === '张三' && !!owner.fingerprint;
  })());
  ok('新任务行进入成员分片而非遗留看板', (() => {
    const legacy = fs.existsSync(path.join(ws, '.harness/tasks/board.md')) ? fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8') : '';
    const shard = fs.readFileSync(path.join(ws, '.harness/tasks/zhangsan/board.md'), 'utf8');
    return !legacy.includes('| gate-fix |') && shard.includes('| gate-fix | PENDING |');
  })());
  const { setMember: sm } = await import(path.join(bundleRoot, 'kernel/members.js'));
  const conflict = sm(ws, { display: '李四', slug: 'zhangsan', fingerprint: 'hk-other' });
  ok('同 slug 不同指纹 → 撞名拒绝', conflict.error?.includes('已被另一台机器声明'));
  const badSlug = sm(ws, { display: '梁亮', slug: '梁亮' });
  ok('slug 含中文 → 设置拒绝', badSlug.error?.includes('slug 非法'));
  const changeSlug = sm(ws, { display: '张三', slug: 'zhangsan2' });
  ok('已保存后修改 slug → 拒绝', changeSlug.error?.includes('不可修改'));
  const changeDisplay = sm(ws, { display: '张三丰', slug: 'zhangsan' });
  ok('已保存后展示名仍可修改', changeDisplay.ok === true && changeDisplay.member.display === '张三丰');
  // 成员头像：魔数校验 + 存取删
  const { detectAvatarExt, saveAvatar, findAvatar, removeAvatar, avatarMap } = await import(path.join(bundleRoot, 'kernel/members.js'));
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const jpg = Buffer.from('ffd8ffe000104a46494600', 'hex');
  ok('头像魔数识别 jpg/png', detectAvatarExt(png) === 'png' && detectAvatarExt(jpg) === 'jpg');
  ok('拒绝 gif/文本伪装', detectAvatarExt(Buffer.from('474946383961', 'hex')) === null && detectAvatarExt(Buffer.from('not an image')) === null);
  ok('保存 png 头像并可找到', saveAvatar(ws, 'zhangsan', png).ok === true && findAvatar(ws, 'zhangsan')?.ext === 'png');
  ok('换 jpg 清理旧 png', saveAvatar(ws, 'zhangsan', jpg).ok === true && findAvatar(ws, 'zhangsan')?.ext === 'jpg' && !fs.existsSync(path.join(ws, '.harness/tasks/zhangsan/avatar.png')));
  ok('avatarMap 返回 ext 与缓存指纹', (() => { const m = avatarMap(ws); return m.zhangsan?.ext === 'jpg' && typeof m.zhangsan?.v === 'number'; })());
  ok('非法格式保存被拒', saveAvatar(ws, 'zhangsan', Buffer.from('bad')).error?.includes('JPG'));
  ok('删除头像后回退无头像', removeAvatar(ws, 'zhangsan') === true && findAvatar(ws, 'zhangsan') === null);
  const client = fs.readFileSync(path.join(bundleRoot, 'client.js'), 'utf8');
  ok('设置页仓库目录名输入框限制非 ASCII', client.includes("replace(/[^a-z0-9-]/gi, '').toLowerCase().slice(0, 32)") && client.includes('不能输入中文'));
  ok('成员保存后刷新主面板状态', client.includes('if (patch?.member !== undefined) setTimeout(fetchState, 300)'));
  ok('设置页不再用 git 身份预填成员名', !client.includes('memberSuggestion') && !client.includes('suggestion.display') && !client.includes('suggestion.slug'));
  ok('已保存成员后目录名输入框禁用', client.includes('disabled: !!member') && client.includes('仓库目录名保存后不可修改'));
  ok('历史任务板展示负责人列', client.includes("['任务', '负责人', '流程', '完成时间', '']") && client.includes('t.ownerDisplay ?? t.claimer ??'));
  ok('看板卡片用头像替名首字母', client.includes('/harness-kit/member-avatar?workspace=') && client.includes('ws.avatars?.[t.ownerSlug]'));
  ok('卡片头像在认领人名字前（状态行）', (() => {
    const at = client.indexOf('S.statusLine');
    const block = client.slice(at, at + 1600);
    return block.includes('头像放在认领人名字前') && block.indexOf('member-avatar') < block.indexOf('t.claimer)') && !client.slice(client.indexOf('S.cardTitle'), client.indexOf('S.statusLine')).includes('member-avatar');
  })());
  ok('设置页头像上传限 jpg/png', client.includes("accept: '.jpg,.jpeg,.png,image/jpeg,image/png'") && client.includes('头像只支持 JPG / JPEG / PNG 格式'));
  ok('头像请求用 readJsonResponse（空响应给重启提示）', (() => {
    const at = client.indexOf('/harness-kit/member-avatar');
    return at > 0 && !client.slice(at, at + 800).includes('.then((r) => r.json())');
  })());
  ok('认领弹窗只在确认后记忆', (() => {
    const start = client.indexOf('认领迁移（②）');
    const end = client.indexOf('const dismissClaimModal');
    const effect = start > 0 && end > start ? client.slice(start, end) : '';
    return client.includes('dismissClaimModal(true)') && effect.length > 0 && !effect.includes('localStorage.setItem');
  })());
}

section('hk-archive 归档与预检');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 't1 描述', ws);
  const fail = await run('hk-archive', 't1', ws);
  ok('无裁决 → 预检 FAIL', fail.kind === 'error' && fail.text.includes('预检 FAIL'));
  fs.appendFileSync(path.join(ws, '.harness/deliverables/t1/bugfix.md'), '\n\n裁决：轻量\n');
  const done = await run('hk-archive', 't1', ws);
  ok('有裁决 → 归档成功', done.kind === 'success');
  ok('fix 归档即留收尾信号（引擎随即 --finish）', fs.existsSync(path.join(ws, '.harness/local/finish-ready/t1')));
  ok('_archive 追加 + rounds.md + 活目录清空',
    fs.existsSync(path.join(ws, '.harness/deliverables/_archive/t1/bugfix.md')) &&
    fs.readFileSync(path.join(ws, '.harness/deliverables/_archive/t1/rounds.md'), 'utf8').includes('| R0 |') &&
    !fs.existsSync(path.join(ws, '.harness/deliverables/t1')));
  ok('归档后看板续接提示更新为已归档', /^\| t1 \| DONE \|.*已归档 R0/m.test(fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8')));
  const finalized = await run('hk-archive', 't1 --finish', ws);
  ok('归档收尾可一次完成并清除本机状态', finalized.kind === 'success' && finalized.text.includes('归档收尾完成'));
  ok('finish 清掉 finish-ready 信号', !fs.existsSync(path.join(ws, '.harness/local/finish-ready/t1')));
  // 归档命令自己的会话是最后采集点：即使任务创建/归档前没有绑定，也要写真实 token，而不是 0 stub。
  await run('hk-fix', 't-metrics 统计采集', ws);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/t-metrics/bugfix.md'), '\n\n裁决：轻量\n');
  // 任务时间窗按任务目录创建时间起算：事件时间必须是真实 epoch（比任务创建晚），
  // 否则会被当成「任务开始前的历史」裁掉（2026-12-09 加窗口裁剪后的测试修正）。
  const metricT0 = Date.now();
  const metricEvents = [
    { type: 'request/header', time: metricT0, data: { header: { config: { provider: 'deepseek', model: 'flash', reasoningEffort: 'high' } } } },
    { type: 'turn/start', time: metricT0, data: { turn: 1 } },
    { type: 'tool/call', time: metricT0 + 500, data: { name: 'read', arguments: JSON.stringify({ path: path.join(ws, '.harness/memory/entries/2026-12-09_backend_seen.md') }) } },
    { type: 'assistant/message', time: metricT0 + 1000, data: { message: { source: { provider: 'deepseek', model: 'flash' } }, usage: { inputTokens: 7, outputTokens: 3 } } },
    { type: 'turn/end', time: metricT0 + 2000, data: { turn: 1 } },
  ];
  const archivedBySession = await handlers.get('hk-archive')({
    agent: { session: { id: 's-archive', header: { id: 's-archive', cwd: ws }, events: metricEvents }, steer: () => {} },
    rawInput: 't-metrics',
    ctx: { get: () => undefined },
  });
  const metricFile = path.join(ws, '.harness/deliverables/_archive/t-metrics/metrics/R0.json');
  const metricData = fs.existsSync(metricFile) ? JSON.parse(fs.readFileSync(metricFile, 'utf8')) : null;
  ok('归档前绑定当前会话并采集真实 token', archivedBySession.kind === 'success' && metricData?.totals?.totalTokens === 10 && metricData?.agents?.[0]?.label === 'PM');
  ok('归档快照含记忆指标（注入成本/引用数）', metricData?.memory?.injectedChars > 0 && metricData.memory.reads === 1 && metricData.memory.entriesReferenced === 1);
  ok('读过的记忆条目落本机日志（供 touch --from-reads）', fs.readFileSync(path.join(ws, '.harness/local/memory-reads.jsonl'), 'utf8').includes('2026-12-09_backend_seen.md'));
}

section('归档收尾门禁失败不吞真因');
{
  // Windows 用户报告 `pythonFailureDetail is not defined`：门禁失败分支调用未定义函数，
  // ReferenceError 覆盖了 spec_lint / memory_index 的真实失败原因，收尾记录也没写 waiting。
  const { readTaskArchiveFinalize } = await import(path.join(bundleRoot, 'kernel/archive-finalize.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 'gate-fin 描述 --light', ws);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/gate-fin/bugfix.md'), '\n\n裁决：轻量\n');
  const archived = await run('hk-archive', 'gate-fin', ws);
  ok('前置：归档成功并留收尾记录', archived.kind === 'success' && !!readTaskArchiveFinalize(ws, 'gate-fin'));
  fake(ws, '.harness/specs/bad.md', '# 没有 frontmatter 的 spec\n');
  const blocked = await run('hk-archive', 'gate-fin --finish', ws);
  ok('spec_lint 失败 → 回显真实门禁原因（不再 ReferenceError）',
    blocked.kind === 'error'
      && blocked.text.includes('Spec 门禁未通过')
      && blocked.text.includes('缺少 YAML frontmatter')
      && !blocked.text.includes('is not defined'));
  ok('失败落盘 waiting=gates（引擎/面板可据此重试）', readTaskArchiveFinalize(ws, 'gate-fin')?.waiting === 'gates');
  fs.rmSync(path.join(ws, '.harness/specs/bad.md'));
  const rerun = await run('hk-archive', 'gate-fin --finish', ws);
  ok('门禁修复后 --finish 通过并清记录', rerun.kind === 'success' && !readTaskArchiveFinalize(ws, 'gate-fin'));
}

section('归档收尾自动处理 memory hot 超限');
{
  // 并行任务各加一条记忆、合并取并集 → hot 越过 30 是常态；门禁不该把收尾堵死，
  // 按脚本自己的补救办法（cool）自动冷藏最老条目后继续（2026-12-09 两次实测）。
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 'hot-over 描述 --light', ws);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/hot-over/bugfix.md'), '\n\n裁决：轻量\n');
  const archived = await run('hk-archive', 'hot-over', ws);
  ok('前置：归档成功', archived.kind === 'success');
  for (let i = 0; i < 31; i += 1) {
    fake(ws, `.harness/memory/entries/2026-12-01_backend_hot-${i}.md`,
      `---\nid: M-20261201-backend-hot-${i}\ndate: 2026-12-01\nscope: backend\ntags: [t]\nareas: []\nsymptoms: ["s"]\nstatus: hot\n---\n# hot ${i}\n`);
  }
  execFileSync('python3', ['.harness/scripts/memory_index.py', 'sync'], { cwd: ws, encoding: 'utf8' });
  const rerun = await run('hk-archive', 'hot-over --finish', ws);
  ok('hot 超配额 → 自动降温后收尾通过', rerun.kind === 'success' && rerun.text.includes('自动降温'));
  let postCheck = '';
  try { postCheck = execFileSync('python3', ['.harness/scripts/memory_index.py', 'check'], { cwd: ws, encoding: 'utf8' }); } catch { postCheck = 'FAILED'; }
  ok('降温后 check 通过且 backend hot=12', postCheck.includes('PASS') && postCheck.includes('hot=12'));
}

// ---------------------------------------------------------------- guards
section('红线护栏');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  let guardFn;
  installGuards({ tools: { guard: (fn) => { guardFn = fn; } } }, null);
  const exec = (name, args) => guardFn({ name, arguments: args, agent: agentFor(ws) });

  ok('无条件拦截 git push -f', !!exec('bash', { command: 'git push -f origin dev' }));
  ok('无条件拦截 git reset --hard', !!exec('bash', { command: 'git reset --hard HEAD~1' }));
  ok('放行普通 git', !exec('bash', { command: 'git status' }));

  await run('hk-fix', 'g1 描述', ws);
  ok('规划未裁决 → 拦截 edit 源码区', !!exec('edit', { file_path: 'services/backend/src/Main.java' }));
  ok('规划未裁决 → 拦截 bash 写源码区', !!exec('bash', { command: "echo x >> services/backend/src/Main.java" }));
  const patch = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
  const updateSource = patch(
    '*** Update File: services/backend/src/Main.java',
    '@@',
    '-old',
    '+new',
  );
  ok('规划未裁决 → 拦截 apply_patch 更新源码区',
    !!exec('apply_patch', { input: updateSource }));
  ok('规划未裁决 → 拦截 apply_patch 删除源码区', !!exec('apply_patch', {
    input: patch('*** Delete File: services/backend/src/Main.java'),
  }));
  ok('规划未裁决 → 拦截 apply_patch 移到源码区', !!exec('apply_patch', {
    input: patch(
      '*** Update File: .harness/deliverables/g1/bugfix.md',
      '*** Move to: services/backend/src/Main.java',
      '@@',
      '-old',
      '+new',
    ),
  }));
  ok('规划未裁决 → 多文件补丁只要一个目标在源码区也拦截', !!exec('apply_patch', {
    input: patch(
      '*** Update File: .harness/deliverables/g1/bugfix.md',
      '@@',
      '-old',
      '+new',
      '*** Add File: services/backend/src/New.java',
      '+class New {}',
    ),
  }));
  ok('规划未裁决 → 放行只改 .harness 的 apply_patch', !exec('apply_patch', {
    input: patch('*** Add File: .harness/deliverables/g1/notes.md', '+ok'),
  }));
  ok('apply_patch 正文里的 *** 标题不误判为目标路径', !exec('apply_patch', {
    input: patch('*** Add File: .harness/deliverables/g1/example.md',
      '+*** Update File: services/backend/src/Main.java'),
  }));
  ok('规划未裁决 → 放行非保护区', !exec('edit', { file_path: '.harness/deliverables/g1/bugfix.md' }));
  fs.appendFileSync(path.join(ws, '.harness/deliverables/g1/bugfix.md'), '\n\n裁决：轻量\n');
  ok('裁决后 → 放行源码区', !exec('edit', { file_path: 'services/backend/src/Main.java' }));
  ok('裁决后 → 放行 apply_patch 更新源码区',
    !exec('apply_patch', { input: updateSource }));
}

// ---------------------------------------------------------------- 规划锁按成员作用域
section('规划锁：按成员作用域，别人的草稿不再全局锁死');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws); // slug: tester
  fake(ws, '.harness/tasks/liqiao/board.md', '| liqiao-task | PENDING | standard | — | 2026-12-03 09:46 | — |\n');
  fake(ws, '.harness/deliverables/liqiao-task/proposal.md', '---\n---\n\n# 别人的方案\n');
  const kit = readKitJson(ws);
  ok('别人分片的 planning 任务不锁本机', lockedSourcePaths(ws, kit, { member: 'tester' }).length === 0);
  ok('同一个任务对 liqiao 本人仍然锁', lockedSourcePaths(ws, kit, { member: 'liqiao' }).length > 0);
  ok('不给成员名 → 保守全量锁', lockedSourcePaths(ws, kit).length > 0 && planningTasks(ws).length === 1);
  fake(ws, '.harness/tasks/tester/board.md', '| mine | PENDING | standard | — | 2026-12-03 10:00 | — |\n');
  fake(ws, '.harness/deliverables/mine/proposal.md', '---\n---\n\n# 本机方案\n');
  ok('本机自己的 planning 任务照锁', lockedSourcePaths(ws, kit, { member: 'tester' }).length > 0);
  let guardFn;
  installGuards({ tools: { guard: (fn) => { guardFn = fn; } } }, null);
  const blocked = guardFn({ name: 'edit', arguments: { file_path: 'services/backend/src/A.java' }, agent: agentFor(ws) });
  ok('拦截时报错点名卡住的任务', !!blocked && blocked.includes('mine') && blocked.includes('审批 1') && blocked.includes('services/backend'));
  fake(ws, '.harness/deliverables/mine/proposal.md', '# 本机方案\n\n审批 1：通过\n');
  ok('本机任务记录审批后放行源码区', !guardFn({ name: 'edit', arguments: { file_path: 'services/backend/src/A.java' }, agent: agentFor(ws) }));
  fake(ws, '.harness/deliverables/orphan/proposal.md', '# 没有看板行\n');
  ok('归属不明（没有看板行）→ 保守锁', lockedSourcePaths(ws, kit, { member: 'tester' }).length > 0);
}

// ------------------------------------------------- 规划锁：认领记录早于看板同步
section('规划锁：claims 认领也算归属，跨机器任务不再锁别人');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws); // slug: tester
  const kit = readKitJson(ws);
  // 别人新建的任务：分片行还没同步到本机，只有 claims 认领（2026-12-11 R6 事故现场）
  fake(ws, '.harness/tasks/claims.json', '{"task":"theirs","by":"liangjingjie","ts":"2026-12-10T01:49:40.637Z"}\n');
  fake(ws, '.harness/deliverables/theirs/bugfix.md', '# 别人的修复\n\n- 质量门裁决：（人裁决后填写：轻量 或 --full）\n');
  ok('只有他人认领、没有分片行 → 不锁本机', lockedSourcePaths(ws, kit, { member: 'tester' }).length === 0);
  ok('同一任务对该认领人仍然锁', lockedSourcePaths(ws, kit, { member: 'liangjingjie' }).length > 0);
  let guardFn;
  installGuards({ tools: { guard: (fn) => { guardFn = fn; } } }, null);
  ok('他人认领的规划任务不再拦源码写入', !guardFn({ name: 'edit', arguments: { file_path: 'services/backend/src/A.java' }, agent: agentFor(ws) }));
  // 认领名是 git user.name（与成员 slug 不同名）时同样认得出本机
  fake(ws, '.harness/.git/config', '[user]\n\tname = leo\n');
  fake(ws, '.harness/tasks/claims.json', '{"task":"theirs","by":"liangjingjie"}\n{"task":"mine2","by":"leo","ts":"2026-12-11T02:00:00.000Z"}\n');
  fake(ws, '.harness/deliverables/mine2/bugfix.md', '# 我的修复\n\n- 质量门裁决：（人裁决后填写：轻量 或 --full）\n');
  ok('claims 的 git user.name 认得成本机成员', planningTasks(ws, { member: 'tester' }).includes('mine2'));
  const blocked = guardFn({ name: 'edit', arguments: { file_path: 'services/backend/src/A.java' }, agent: agentFor(ws) });
  ok('拦截只点名本机任务、不点名他人', !!blocked && blocked.includes('mine2') && !blocked.includes('theirs'));
  // by=null 释放后回到「归属不明」，仍保守锁（避免无主任务偷偷解锁源码区）
  fake(ws, '.harness/tasks/claims.json', '{"task":"mine2","by":"leo"}\n{"task":"mine2","by":null,"ts":"2026-12-11T02:30:00.000Z"}\n');
  ok('认领被释放 → 归属不明保守锁', lockedSourcePaths(ws, kit, { member: 'tester' }).length > 0);
}

// ---------------------------------------------------------------- hk-doctor
section('hk-doctor 体检');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '--assets init', ws);
  const res = await run('hk-doctor', '', ws);
  ok('体检成功', res.kind === 'success');
  ok('含资产仓库/角色/init资产/python3 行', res.text.includes('资产仓库') && res.text.includes('角色注册表') && res.text.includes('初始化资产') && res.text.includes('Python 3'));
  ok('含全流程定义与模型映射行', res.text.includes('standard ✅') && res.text.includes('_router ✅') && res.text.includes('模型映射'));
  ok('初始化资产全量对账齐全', res.text.includes('初始化资产：✅') && !res.text.includes('初始化资产：❌'));
  ok('看板契约 7 列 ✅', res.text.includes('看板契约：✅'));
  ok('doctor 含成员配置行', res.text.includes('成员配置：'));
  // 归档指标采集服务：取不到 sessionQuery 时归档会写出空壳（2026-12-01 实测），体检必须点名
  ok('doctor 提示 sessionQuery 不可用（无服务时）', res.text.includes('归档指标采集：') && res.text.includes('sessionQuery 不可用'));
  {
    const withServices = new Map();
    registerCommands({
      commands: { register: (d) => withServices.set(d.name, d.handler) },
      get: (n) => (n === 'sessionQuery' ? { readSession() {}, traceSession() {} } : n === 'tokenMeter' ? {} : n === 'sessions' ? { get() {} } : undefined),
    });
    const doc = await withServices.get('hk-doctor')({ agent: agentFor(ws), rawInput: '' });
    ok('doctor 提示 sessionQuery 可用（服务就绪时）', doc.text.includes('sessionQuery 可用') && doc.text.includes('sessions ✅'));
  }
  ok('运行时脚本与 pack 一致 ✅', res.text.includes('运行时脚本：✅'));
  // 手改 scripts → 报「本地改动」且不覆盖（能区分插件写入 vs 人工改）；恢复原样后一致
  const verifyPy = path.join(ws, '.harness/scripts/verify.py');
  fs.appendFileSync(verifyPy, '\n# hand tweak\n');
  const resDrift = await run('hk-doctor', '', ws);
  ok('scripts 手改被点名（本地改动）', resDrift.text.includes('运行时脚本：') && resDrift.text.includes('verify.py') && resDrift.text.includes('本地改动'));
  await run('hk-doctor', '--fix', ws);
  ok('doctor --fix 保留本地改过的脚本', fs.readFileSync(verifyPy, 'utf8').includes('# hand tweak'));
  fs.copyFileSync(path.join(bundleRoot, 'packs/ai-coding/assets/scripts/verify.py'), verifyPy);
  const resFresh = await run('hk-doctor', '', ws);
  ok('恢复原样后运行时脚本一致', resFresh.text.includes('运行时脚本：✅'));
  // 缺件与旧看板格式应被点名
  fs.rmSync(path.join(ws, '.harness/scripts/spec_lint.py'));
  fs.rmSync(path.join(ws, '.harness/rules'), { recursive: true, force: true });
  fs.writeFileSync(path.join(ws, '.harness/tasks/board.md'), '# 看板\n\n| 任务 | 状态 | 负责 | 更新 |\n|---|---|---|---|\n');
  const res2 = await run('hk-doctor', '', ws);
  ok('缺件被点名（spec_lint/rules）', res2.text.includes('初始化资产：❌') && res2.text.includes('spec_lint.py') && res2.text.includes('rules/code-standards.md'));
  ok('4 列旧看板被警告', res2.text.includes('看板契约：⚠️'));
  const resFix = await run('hk-doctor', '--fix', ws);
  ok('doctor --fix 补齐脚本/规范', resFix.kind === 'success' && fs.existsSync(path.join(ws, '.harness/scripts/spec_lint.py')) && fs.existsSync(path.join(ws, '.harness/rules/code-standards.md')));
  ok('doctor --fix 修复看板并复检通过', resFix.text.includes('看板已按 7 列契约修复') && fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8').includes('| 任务名 | 状态 | Profile |'));
  // 上下文压缩体检：设置 + 最近一次检查原因（0 次压缩必须可见，不能静默）
  fake(ws, '.harness/deliverables/t-ctx/proposal.md', '# 提案\n');
  fake(ws, '.harness/local/context.json', JSON.stringify({ turnStartCompact: true }));
  fake(ws, '.harness/local/context-compact.json', JSON.stringify({
    't-ctx': { lastAttempt: { kind: 'idle', reason: 'busy', before: 406_000, budget: 209_715, at: '2026-11-30T21:35:00.000Z' } },
  }));
  const resCtx = await run('hk-doctor', '', ws);
  ok('doctor 上下文压缩行给出设置与最近检查原因',
    resCtx.text.includes('上下文压缩：自动开') && resCtx.text.includes('轮首压缩开')
    && resCtx.text.includes('会话一直是忙的') && resCtx.text.includes('40.6 万'));
  fs.rmSync(path.join(ws, '.harness/local/context-compact.json'));
}
{
  // Windows 非法路径体检：Mac 上能提交，但 Windows 队友拉取时 git 索引会重建中断
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '--assets init', ws);
  const hd = path.join(ws, '.harness');
  fs.mkdirSync(path.join(hd, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(hd, 'docs/趋势 : 置信区间.md'), '# x\n');
  git('add -A && git commit -qm badpath', hd);
  const res = await run('hk-doctor', '', ws);
  ok('doctor 点名 Windows 非法路径', res.text.includes('资产路径：❌') && res.text.includes('Windows 非法路径') && res.text.includes('置信区间'));
}

// ---------------------------------------------------------------- 本机状态目录
section('本机状态统一到 .harness/local/');
{
  const { readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskSessions } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/tasks/worktrees.json', JSON.stringify({ version: 2, slots: { backend: { 'slot-1': { task: 't1' } } }, tasks: { t1: { repos: {} } } }));
  fake(ws, '.harness/tasks/sessions.json', JSON.stringify({ tasks: { t1: { sessionId: 's1', at: 'now' } } }));
  const ledger = readWorkspaces(ws);
  ok('旧 worktrees.json 自动迁入 local/', fs.existsSync(path.join(ws, '.harness/local/worktrees.json')) && !fs.existsSync(path.join(ws, '.harness/tasks/worktrees.json')) && !!ledger.tasks.t1);
  const sessions = readTaskSessions(ws);
  ok('旧 sessions.json 自动迁入 local/', fs.existsSync(path.join(ws, '.harness/local/sessions.json')) && !fs.existsSync(path.join(ws, '.harness/tasks/sessions.json')) && sessions.t1?.sessionId === 's1');
  ok('迁移时补 .gitignore local/', fs.readFileSync(path.join(ws, '.harness/.gitignore'), 'utf8').split('\n').some((l) => l.trim() === 'local/'));
}
// ---------------------------------------------------------------- /hk 统一入口
section('/hk 统一入口：init / task / close / doctor');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'ref: refs/heads/dev');
  const help = await run('hk', '', ws);
  ok('/hk 无参数返回入口说明', help.kind === 'success' && help.text.includes('/hk init') && help.text.includes('/hk close'));
  const init = await run('hk', 'init', ws);
  ok('/hk init 等价初始化', init.kind === 'success' && fs.existsSync(path.join(ws, '.harness/kit.json')));
  await setMember(ws);
  const task = await run('hk', 'task unified-one 统一入口立项', ws, []);
  ok('/hk task 等价 /hk-new', task.kind === 'success' && fs.existsSync(path.join(ws, '.harness/deliverables/unified-one/proposal.md')));
  const doctor = await run('hk', 'doctor', ws);
  ok('/hk doctor 等价体检', doctor.kind === 'success' && doctor.text.includes('Harness Kit 体检'));
  const fix = await run('hk', 'task --fix quick-one 一句话修复', ws, []);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/quick-one/bugfix.md'), '\n\n裁决：轻量\n');
  const close = await run('hk', 'close quick-one', ws);
  ok('/hk close 等价归档并写统计', fix.kind === 'success' && close.kind === 'success' && !fs.existsSync(path.join(ws, '.harness/deliverables/quick-one')) && fs.existsSync(path.join(ws, '.harness/deliverables/_archive/quick-one/metrics/R0.json')));
  const unknown = await run('hk', 'nope', ws);
  ok('/hk 未知子命令给指引', unknown.kind === 'error' && unknown.text.includes('init / task / close / doctor'));
}
// ---------------------------------------------------------------- hk-new
section('hk-new Bootstrap 脚手架');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  fake(ws, 'req.md', '# 需求：设备接入');
  fake(ws, 'docs/proto/home.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  fake(ws, 'docs/proto/login.html', '<main>登录原型</main>');
  fake(ws, 'docs/space name.md', '# 带空格的文件名');
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  const res = await run('hk-new', 'device-onboard 新增设备接入 --file req.md --file docs/proto --file "docs/space name.md"', ws, steered);
  const taskDir = path.join(ws, '.harness/deliverables/device-onboard');
  ok('proposal.md 脚手架 + 多参考材料拷入 inputs/',
    res.kind === 'success' &&
    fs.existsSync(path.join(taskDir, 'proposal.md')) &&
    fs.existsSync(path.join(taskDir, 'inputs/req.md')) &&
    fs.existsSync(path.join(taskDir, 'inputs/proto/home.png')) &&
    fs.existsSync(path.join(taskDir, 'inputs/proto/login.html')) &&
    fs.existsSync(path.join(taskDir, 'inputs/space name.md')) &&
    fs.existsSync(path.join(taskDir, 'inputs/INDEX.md')));
  const proposal = fs.readFileSync(path.join(taskDir, 'proposal.md'), 'utf8');
  ok('提案含任务名/描述/状态 draft', proposal.includes('device-onboard') && proposal.includes('新增设备接入') && /\*\*状态\*\*：draft/.test(proposal));
  ok('提案链接参考材料索引并统计图片', proposal.includes('inputs/INDEX.md') && proposal.includes('4 个文件') && proposal.includes('图片 1'));
  const newClaim = fs.readFileSync(path.join(ws, '.harness/tasks/claims.json'), 'utf8').trim().split('\n')
    .map((x) => JSON.parse(x)).find((x) => x.task === 'device-onboard');
  ok('立项即写入任务所属（不必等 propose）', newClaim && typeof newClaim.by === 'string' && newClaim.by.length > 0);
  const index = fs.readFileSync(path.join(taskDir, 'inputs/INDEX.md'), 'utf8');
  ok('索引列出文件/图片并提示 read_image', index.includes('proto/home.png') && index.includes('space name.md') && index.includes('图片 1') && index.includes('read_image'));
  ok('立项即生成 handoff（含任务名/读取清单）', (() => { const t = fs.readFileSync(path.join(taskDir, 'handoff.md'), 'utf8'); return t.includes('Handoff — device-onboard') && t.includes('读取清单'); })());
  ok('看板登记 PENDING（7 列契约）', (() => { const t = fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8'); return t.includes('| device-onboard | PENDING |') && t.includes('| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |') && t.includes('状态机'); })());
  ok('steer bootstrap 剧本（路由表/反问/定稿）', steered.length === 1 && steered[0].includes('路由表') && steered[0].includes('ask_user_question'));
  ok('steer 指向参考材料索引并提示看图', steered[0].includes('inputs/INDEX.md') && steered[0].includes('read_image'));
  ok('steer 内嵌 Worker 工具纪律（含派发时必须原样内嵌）',
    steered[0].includes('## Worker 工具纪律（派发时必须原样内嵌）') &&
    steered[0].includes('原样追加到 prompt 末尾') &&
    steered[0].includes('wait_ready.py') &&
    steered[0].includes('禁止裸 `| head -N`'));
  ok('Worker 工具纪律排在 PM 运行时纪律之前', steered[0].indexOf('## Worker 工具纪律') < steered[0].indexOf('## 运行时纪律'));
  ok('Worker 工具纪律含收工回报上限（三段式）',
    steered[0].includes('## 8. 收工回报') && steered[0].includes('1500 字符')
    && steered[0].includes('证据指针') && steered[0].includes('待裁决'));
  ok('裁决项超 3 条不丢信息（计数 + 指针 + 阻塞项不省略）',
    steered[0].includes('另 N 条') && steered[0].includes('BLOCK：N 项')
    && steered[0].includes('不得被字数上限吞掉'));
  ok('3 条上限只约束 Worker→PM，明示人不适用',
    steered[0].includes('只约束 Worker → PM') && steered[0].includes('不能拿「另 N 条」打发人'));
  const dup = await run('hk-new', 'device-onboard 重复', ws, []);
  ok('任务目录已存在 → 拒绝重复', dup.kind === 'error');
  const badFile = await run('hk-new', 't-x 描述 --file nope.md', ws, []);
  ok('需求文件缺失 → FAIL 且不残留目录', badFile.kind === 'error' && !fs.existsSync(path.join(ws, '.harness/deliverables/t-x')));
  // 空目录残留（上次中断/手动清理后只剩空壳）→ 复用重建而不是报撞名
  fs.rmSync(taskDir, { recursive: true, force: true });
  fs.mkdirSync(taskDir, { recursive: true });
  const retry = await run('hk-new', 'device-onboard 清理残留后重试', ws, []);
  ok('空目录残留 → 复用重建成功', retry.kind === 'success' && fs.existsSync(path.join(taskDir, 'proposal.md')));
  const apostrophe = await run('hk-new', "quote-desc John's login page", ws, []);
  const apostropheDoc = path.join(ws, '.harness/deliverables/quote-desc/proposal.md');
  ok('描述中的撇号不被当成引号吞参数', apostrophe.kind === 'success' && fs.readFileSync(apostropheDoc, 'utf8').includes("John's login page"));
  // handoff 模板同样走「内置 + template-overrides 覆写」
  fake(ws, '.harness/template-overrides/handoff.md', '# Handoff — {{task}}\n\n## 当前阶段\n项目定制头部\n');
  const custom = await run('hk-new', 'handoff-override 验证覆写', ws, []);
  ok('新任务 handoff 采用 template-overrides 覆写',
    custom.kind === 'success'
    && fs.readFileSync(path.join(ws, '.harness/deliverables/handoff-override/handoff.md'), 'utf8').includes('项目定制头部'));
}

// ---------------------------------------------------------------- memory hot/cold
section('memory hot/cold 索引与自动降温');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  const memory = path.join(ws, '.harness/memory');
  const script = path.join(ws, '.harness/scripts/memory_index.py');
  fake(ws, '.harness/memory/entries/2026-08-01_backend_old.md', [
    '---', 'id: M-20260801-backend-old', 'date: 2026-08-01', 'scope: backend',
    'tags: [RecordSet, old]', 'pinned: false', '---', '', '# 旧条目：RecordSet 空集', '',
  ].join('\n'));
  fake(ws, '.harness/memory/entries/2026-08-01_backend_pinned.md', [
    '---', 'id: M-20260801-backend-pinned', 'date: 2026-08-01', 'scope: backend',
    'tags: [Kafka, pinned]', 'pinned: true', '---', '', '# 高风险旧条目：Kafka 认证', '',
  ].join('\n'));
  fake(ws, '.harness/memory/entries/2026-11-01_frontend_new.md', [
    '---', 'id: M-20261101-frontend-new', 'date: 2026-11-01', 'scope: frontend',
    'tags: [Vue, new]', 'pinned: false', '---', '', '# 新条目：Vue 响应式', '',
  ].join('\n'));
  const py = (args) => execSync(`python3 ${script} ${args}`, { cwd: ws, encoding: 'utf8' });
  const view = (scope) => fs.readFileSync(path.join(memory, `views/${scope}.md`), 'utf8');
  py('sync');
  const router1 = fs.readFileSync(path.join(memory, 'index.md'), 'utf8');
  const cold1 = fs.readFileSync(path.join(memory, 'cold.md'), 'utf8');
  ok('memory sync：按域生成视图（backend 2 / frontend 1）',
    view('backend').includes('entries/2026-08-01_backend_old.md') && view('backend').includes('entries/2026-08-01_backend_pinned.md')
    && view('frontend').includes('entries/2026-11-01_frontend_new.md') && !cold1.includes('entries/2026-08-01_backend_old.md'));
  ok('index.md 是路由表：含通用法则与按域入口，不铺条目表',
    router1.includes('通用法则') && router1.includes('views/backend.md') && !router1.includes('| scope | tags |'));
  const cool = py('cool --days 60 --apply');
  const cold2 = fs.readFileSync(path.join(memory, 'cold.md'), 'utf8');
  ok('自动降温：未 pin 旧条目进 cold', cool.includes('applied') && !view('backend').includes('entries/2026-08-01_backend_old.md') && cold2.includes('entries/2026-08-01_backend_old.md'));
  ok('自动降温：pinned 旧条目保持 hot', view('backend').includes('entries/2026-08-01_backend_pinned.md') && !cold2.includes('entries/2026-08-01_backend_pinned.md'));
  const touch = py('touch M-20260801-backend-old');
  ok('touch：cold 条目提升回 hot', touch.includes('touched') && view('backend').includes('entries/2026-08-01_backend_old.md'));
  ok('memory check 通过', py('check').includes('PASS'));

  // Windows 上 PowerShell 重定向/Add-Content 写出的 markdown 不是 UTF-8：check 必须点名文件，而不是抛 traceback
  const pyStdin = (code) => execSync('python3 -', { input: code, cwd: ws, encoding: 'utf8' });
  const checkFail = (args) => {
    try {
      return { code: 0, out: execSync(`python3 ${script} ${args}`, { cwd: ws, encoding: 'utf8' }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` };
    }
  };
  pyStdin([
    'from pathlib import Path',
    "p = Path('.harness/memory/entries/2026-12-03_backend_gbk.md')",
    "p.write_bytes(('---\\nid: M-20261203-backend-gbk\\ndate: 2026-12-03\\nscope: backend\\ntags: [gbk]\\n---\\n\\n# 中文条目\\n').encode('gbk'))",
    '',
  ].join('\n'));
  const gbkCheck = checkFail('check');
  ok('非 UTF-8 entry → check 失败并点名文件', gbkCheck.code === 1 && gbkCheck.out.includes('非 UTF-8 编码') && gbkCheck.out.includes('gbk.md'));
  ok('check 失败不抛 traceback（给结论 + 修复命令）', !gbkCheck.out.includes('Traceback') && gbkCheck.out.includes('memory_index.py encode'));
  const enc = py('encode');
  ok('encode：GBK entry 转成 UTF-8', enc.includes('normalized:') && enc.includes('gbk.md') && fs.readFileSync(path.join(memory, 'entries/2026-12-03_backend_gbk.md'), 'utf8').includes('中文条目'));
  py('sync');
  ok('转码后 check 通过', py('check').includes('PASS'));
  pyStdin([
    'from pathlib import Path',
    "Path('.harness/memory/entries/2026-12-03_backend_binary.md').write_bytes(b'\\xff\\xff\\xff\\xff')",
    '',
  ].join('\n'));
  const binCheck = checkFail('check');
  ok('无法解码的文件 → 指出文件且提示用 UTF-8 保存', binCheck.code === 1 && binCheck.out.includes('无法解码') && binCheck.out.includes('binary.md') && !binCheck.out.includes('Traceback'));
  fs.rmSync(path.join(memory, 'entries/2026-12-03_backend_binary.md'));
  py('sync');
  ok('删除坏文件后 check 恢复 PASS', py('check').includes('PASS'));
  // 无 frontmatter 的裸笔记（手工丢进 entries/）：能解析但无法检索/排序 → check 只警告，不阻断归档
  fake(ws, '.harness/memory/entries/2026-12-09_frontend_raw-note.md', '# 裸笔记：没有 frontmatter\n\n- 一段随手记\n');
  py('sync');
  const rawCheck = py('check');
  const rawStats = JSON.parse(py('stats --json'));
  ok('缺 frontmatter → check 警告且不 FAIL', rawCheck.includes('PASS') && rawCheck.includes('缺 frontmatter'));
  ok('stats 统计缺 frontmatter 的条目', rawStats.contractGaps.missingFrontmatter === 1);
  fs.rmSync(path.join(memory, 'entries/2026-12-09_frontend_raw-note.md'));
  py('sync');
  ok('移走裸笔记后契约缺口归零', JSON.parse(py('stats --json')).contractGaps.missingFrontmatter === 0);

  // hot 超限（归档时漏跑 cool）：报错必须给出降温命令，而不是只报数字
  for (let i = 0; i < 31; i += 1) {
    fake(ws, `.harness/memory/entries/2026-12-01_backend_bulk-${i}.md`, [
      '---', `id: M-20261201-backend-bulk-${i}`, 'date: 2026-12-01', 'scope: backend',
      `tags: [bulk${i}]`, 'pinned: false', '---', '', `# 批量条目 ${i}`, '',
    ].join('\n'));
  }
  py('sync');
  const over = checkFail('check');
  ok('hot 超配额 → check 点名并给出 cool 命令', over.code === 1 && /hot \d+ > quota 12/.test(over.out) && over.out.includes('cool --apply'));
  py('cool --apply');
  ok('降温后 check 通过', py('check').includes('PASS'));
}

section('memory 写入口：查重 / 默认 cold / 读后升 hot / 检索');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  const memory = path.join(ws, '.harness/memory');
  const script = path.join(ws, '.harness/scripts/memory_index.py');
  const py = (args) => execSync(`python3 ${script} ${args}`, { cwd: ws, encoding: 'utf8' });
  const pyFail = (args) => {
    try { return { code: 0, out: execSync(`python3 ${script} ${args}`, { cwd: ws, encoding: 'utf8' }) }; }
    catch (e) { return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; }
  };
  let draftSeq = 0;
  const draft = (extra = '') => {
    draftSeq += 1;
    const file = path.join(ws, `draft-${draftSeq}.md`);
    fs.writeFileSync(file, [
      '---',
      `id: M-20261209-backend-phm-dup${draftSeq}`,
      'date: 2026-12-09',
      'scope: backend',
      'tags: [phm, feature-tree, dup]',
      'areas: [services/backend/phm/**]',
      'symptoms: ["getFeatureTreeForSensor returns null"]',
      ...(extra ? [extra] : []),
      '---',
      '',
      `# PHM 特征树返回 null ${draftSeq}`,
      '',
    ].join('\n'));
    return file;
  };
  const made = py(`add --file ${draft()}`);
  ok('add：默认 cold 且重建视图', made.includes('created') && made.includes('status=cold')
    && !fs.readFileSync(path.join(memory, 'views/backend.md'), 'utf8').includes('phm-dup')
    && fs.readFileSync(path.join(memory, 'cold.md'), 'utf8').includes('2026-12-09_backend_phm-dup1.md'));

  const dup = pyFail(`add --file ${draft('symptom_key: phm-feature-tree')}`);
  ok('add：同症状的疑似重复被拦下（给合并建议）', dup.code === 1 && dup.out.includes('疑似重复'));
  const forced = py(`add --file ${draft('symptom_key: phm-feature-tree-2')} --force --task phm-x`);
  ok('add：--force 放行并记 source_task', forced.includes('created') && fs.readdirSync(path.join(memory, 'entries')).some((f) => f.startsWith('2026-12-09_backend_') && fs.readFileSync(path.join(memory, 'entries', f), 'utf8').includes('source_task: phm-x')));

  fs.mkdirSync(path.join(ws, '.harness/local'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.harness/local/memory-reads.jsonl'),
    `${JSON.stringify({ file: '2026-12-09_backend_phm-dup1.md', at: new Date().toISOString() })}\n`);
  const touched = py('touch --from-reads --days 3');
  ok('touch --from-reads：读过的 cold 条目升 hot 并进视图', touched.includes('touched') && fs.readFileSync(path.join(memory, 'views/backend.md'), 'utf8').includes('2026-12-09_backend_phm-dup1.md'));

  const found = py('search --terms getFeatureTree --scope backend');
  ok('search：命中条目并给读取路径', found.includes('backend') && found.includes('read .harness/memory/entries/'));
  const stats = JSON.parse(py('stats --json'));
  ok('stats：配额/使用/重复/索引字符齐全', stats.entries.total >= 2 && stats.quota.backend === 12
    && typeof stats.use.zeroUse30d === 'number' && typeof stats.index.chars === 'number'
    && typeof stats.dup.suspects === 'number' && stats.quotaUsage.backend.hot <= 12);
}

// ---------------------------------------------------------------- 任务名：ASCII / --auto
section('任务名：ASCII 限制与 --auto');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  const cn = await run('hk-new', '设备接入优化 中文任务名描述', ws, []);
  ok('中文任务名 → 拒绝（提示英文命名）', cn.kind === 'error');
  const auto1 = await run('hk-new', '--auto 纯中文描述没有英文词', ws, []);
  ok('hk-new --auto 纯中文 → 时间戳名', auto1.kind === 'success' && /auto-\d{8}-\d{4}/.test(auto1.text) && auto1.text.includes('自动生成'));
  const auto2 = await run('hk-fix', '--auto fix login timeout retry', ws, []);
  ok('hk-fix --auto → 英文词 kebab 名', auto2.kind === 'success' && fs.existsSync(path.join(ws, '.harness/deliverables/fix-login-timeout-retry/bugfix.md')));
  ok('hk-fix 登记看板 PENDING', fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8').includes('| fix-login-timeout-retry | PENDING |'));
  const bad = await run('hk-new', '-x 描述', ws, []);
  ok('非法任务名（符号开头）→ 拒绝', bad.kind === 'error');
  const autoDup = await run('hk-fix', '--auto fix login timeout retry', ws, []);
  ok('--auto 撞名自动加序号', autoDup.kind === 'success' && autoDup.text.includes('fix-login-timeout-retry-2'));
}

// ------------------------------------------------- 全流程：propose/apply/archive
section('全流程 propose/apply/archive');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  await run('hk-new', 'feat-x 新增能力 X', ws, steered);
  const taskDir = path.join(ws, '.harness/deliverables/feat-x');

  // red line: proposal without approval 1 locks source paths
  let guardFn;
  installGuards({ tools: { guard: (fn) => { guardFn = fn; } } }, null);
  const exec = (name, args) => guardFn({ name, arguments: args, agent: agentFor(ws) });
  ok('审批 1 未记录 → 红线锁定源码区', !!exec('edit', { file_path: 'services/backend/src/A.java' }));

  // propose requires approved proposal
  const notApproved = await run('hk-propose', 'feat-x', ws, []);
  ok('proposal draft → propose 拒绝', notApproved.kind === 'error' && notApproved.text.includes('未定稿'));
  // 定稿：/hk approve proposal 写状态行 + 门禁记录
  const draftText = fs.readFileSync(path.join(taskDir, 'proposal.md'), 'utf8');
  const ap = await run('hk', 'approve proposal --task feat-x --note "定稿 2026-11-10"', ws);
  ok('定稿用 /hk approve proposal：状态行改 approved', draftText.includes('**状态**：draft')
    && fs.readFileSync(path.join(taskDir, 'proposal.md'), 'utf8').includes('**状态**：approved'));
  ok('定稿写入门禁记录（proposal=APPROVED，by=成员 slug）', ap.kind === 'success'
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('"gate":"proposal"')
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('"verdict":"APPROVED"')
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('"by":"human:tester"'));
  const apAgain = await run('hk', 'approve proposal --task feat-x', ws);
  ok('重复定稿不重复写记录', apAgain.kind === 'success' && apAgain.text.includes('已批准过')
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').trim().split('\n').length === 1);
  // 记录优先：把正文状态行改回 draft，propose 仍可启动（门禁只读记录）
  fs.writeFileSync(path.join(taskDir, 'proposal.md'),
    fs.readFileSync(path.join(taskDir, 'proposal.md'), 'utf8').replace('**状态**：approved', '**状态**：draft'), 'utf8');
  const p1 = await run('hk-propose', 'feat-x', ws, steered);
  ok('approved → propose 启动（默认 standard）', p1.kind === 'success' && p1.text.includes('profile=standard'));
  // M4b 自动认领
  {
    const claimsFile = path.join(ws, '.harness/tasks/claims.json');
    const lines = fs.existsSync(claimsFile) ? fs.readFileSync(claimsFile, 'utf8').trim().split('\n') : [];
    const entry = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    ok('propose 自动认领写 claims.json', !!entry && entry.task === 'feat-x' && typeof entry.by === 'string' && !!entry.ts);
    ok('propose 返回含认领提示', p1.text.includes('自动认领'));
  }
  ok('propose 剧本只含 propose 阶段且带模型路由',
    steered[steered.length - 1].includes('需求分析') &&
    steered[steered.length - 1].includes('就绪评审') &&
    !steered[steered.length - 1].includes('### 阶段 5') &&
    steered[steered.length - 1].includes('模型路由'));
  ok('propose 剧本同样内嵌 Worker 工具纪律', steered[steered.length - 1].includes('## Worker 工具纪律（派发时必须原样内嵌）'));
  ok('看板转 IN_PROGRESS', fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8').includes('| feat-x | IN_PROGRESS |'));
  // 模拟 PM 维护看板：补 Profile/分支列，验证后续状态迁移保留这些列
  {
    const bp = path.join(ws, '.harness/tasks/tester/board.md');
    fs.writeFileSync(bp, fs.readFileSync(bp, 'utf8').replace(/^\| feat-x \|.*$/m,
      '| feat-x | IN_PROGRESS | standard | — | feat/harness-feat-x (backend) | 2026-11-10 | Dev 进行中 |'), 'utf8');
  }

  // apply requires approval 1 + readiness PASS
  const noAp1 = await run('hk-apply', 'feat-x', ws, []);
  ok('审批 1 未记录 → apply 拒绝', noAp1.kind === 'error' && noAp1.text.includes('审批 1'));
  const orderGuard = await run('hk', 'approve approval-1 --task t-order --note "未定稿先批审批 1"', (() => {
    const t = mkws();
    cleanups.push(t);
    fs.mkdirSync(path.join(t, '.harness'), { recursive: true });
    fs.writeFileSync(path.join(t, '.harness/kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
    fs.mkdirSync(path.join(t, '.harness/deliverables/t-order'), { recursive: true });
    fs.writeFileSync(path.join(t, '.harness/deliverables/t-order/proposal.md'), '# p\n\n> **状态**：draft\n');
    return t;
  })());
  ok('未定稿先批准审批 1 → 拒绝并指引定稿命令', orderGuard.kind === 'error' && orderGuard.text.includes('/hk approve proposal'));
  const appr1 = await run('hk', 'approve approval-1 --task feat-x --note "审批 1 通过 2026-11-10"', ws);
  ok('审批 1 用 /hk approve：追加正文行 + 记录', appr1.kind === 'success'
    && fs.readFileSync(path.join(taskDir, 'proposal.md'), 'utf8').includes('审批 1：通过（')
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('"gate":"approval-1"')
    && fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('"by":"human:tester"'));
  const noReady = await run('hk-apply', 'feat-x', ws, []);
  ok('缺 readiness-report → 就绪预检 FAIL', noReady.kind === 'error' && noReady.text.includes('就绪预检 FAIL'));
  fake(ws, '.harness/deliverables/feat-x/readiness-report.md', '# 就绪评审\n\n## 结论\n\nBLOCK：方案有坑\n');
  const blocked = await run('hk-apply', 'feat-x', ws, []);
  ok('结论 BLOCK → 就绪预检 FAIL', blocked.kind === 'error');
  fake(ws, '.harness/deliverables/feat-x/readiness-report.md', '# 就绪评审\n\n## 结论\n\n结论：PASS\n');
  const a1 = await run('hk-apply', 'feat-x 续接：先补单测', ws, steered);
  ok('PASS → apply 启动且携带反馈', a1.kind === 'success' && a1.text.includes('续接反馈'));
  ok('apply 剧本只含 apply 阶段（Dev/CR/TE）',
    steered[steered.length - 1].includes('代码审查') &&
    !steered[steered.length - 1].includes('需求分析'));
  ok('apply 剧本同样内嵌 Worker 工具纪律', steered[steered.length - 1].includes('## Worker 工具纪律（派发时必须原样内嵌）'));
  ok('审批 1 已记录 → 红线解锁源码区', !exec('edit', { file_path: 'services/backend/src/A.java' }));

  // archive requires test-report PASS
  const noTr = await run('hk-archive', 'feat-x', ws, []);
  ok('缺 test-report → 归档预检 FAIL', noTr.kind === 'error' && noTr.text.includes('test-report.md'));
  fake(ws, '.harness/deliverables/feat-x/test-report.md', '# 测试报告\n\n## 结论\n\nBLOCK\n');
  const blkTr = await run('hk-archive', 'feat-x', ws, []);
  ok('BLOCK 结论提示人工验收写 PASS 而非手工归档', blkTr.kind === 'error' && blkTr.text.includes('人工') && blkTr.text.includes('不要手工复制'));
  // 门禁记录：记录优先——正文仍是 BLOCK，人工验收写 PASS 记录即可放行
  const badVerdict = await run('hk', 'verdict test-report MAYBE --task feat-x', ws);
  ok('/hk verdict 拒绝非法判定', badVerdict.kind === 'error' && badVerdict.text.includes('PASS 或 BLOCK'));
  const humanGateViaVerdict = await run('hk', 'verdict proposal PASS --task feat-x', ws);
  ok('/hk verdict 拒绝人工门（引导 /hk approve）', humanGateViaVerdict.kind === 'error'
    && humanGateViaVerdict.text.includes('/hk approve'));
  const humanPass = await run('hk', 'verdict test-report PASS --task feat-x --by human --note "人工验收 2026-12-09，环境阻塞已接受" --evidence test-report.md,/Users/secret/x.json --quote "客户已验收"', ws);
  ok('/hk verdict 写入人工放行记录（成员 slug 自动带）', humanPass.kind === 'success'
    && humanPass.text.includes('human:tester') && humanPass.text.includes('verdicts.jsonl'));
  ok('记录与正文结论不一致时给出提示', humanPass.text.includes('不一致'));
  const recLine = fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).pop();
  ok('共享记录只留判定元数据（无 session/quote、绝对路径已剔除）', recLine.verdict === 'PASS'
    && !('session' in recLine) && !('quote' in recLine)
    && JSON.stringify(recLine.evidence) === JSON.stringify(['test-report.md']));
  ok('人工原话只进本机审计', fs.readFileSync(path.join(ws, '.harness/local/verdicts-audit.jsonl'), 'utf8').includes('客户已验收')
    && !fs.readFileSync(path.join(taskDir, 'verdicts.jsonl'), 'utf8').includes('客户已验收'));
  fake(ws, '.harness/deliverables/feat-x/requirements.md', '# 需求\n\n## §7 Spec Delta\n\nADDED: 能力X\n');
  // spec 门禁内核化：specs 有违规（同码 Requirement）→ 归档被内核拦截；修复后放行
  fake(ws, '.harness/specs/test.md',
    '---\ndomain: test\nsummary: x\nentities: []\napi_prefixes: []\nprefix: TST\nid_max_r: 2\nid_max_s: 0\nretired: []\nlast_updated: 2026-11-11\n---\n\n' +
    '### Requirement: 一 (TST-R-1)\n系统 SHALL 做一。\n\n#### Scenario: 一 (TST-S-1)\n- GIVEN a WHEN b THEN c\n\n' +
    '### Requirement: 二 (TST-R-1)\n系统 SHALL 做二。\n\n#### Scenario: 二 (TST-S-2)\n- GIVEN a WHEN b THEN c\n');
  const lintBlocked = await run('hk-archive', 'feat-x', ws, []);
  ok('spec 门禁违规 → 归档内核拦截', lintBlocked.kind === 'error' && lintBlocked.text.includes('spec 编号门禁'));
  fs.rmSync(path.join(ws, '.harness/specs/test.md'));
  const arch = await run('hk-archive', 'feat-x', ws, steered);
  ok('全流程归档成功 + 收尾剧本 steer',
    arch.kind === 'success' &&
    steered[steered.length - 1].includes('Spec Merge') &&
    fs.existsSync(path.join(ws, '.harness/deliverables/_archive/feat-x/proposal.md')) &&
    !fs.existsSync(taskDir));
  ok('门禁记录随活目录删除，不进 _archive', !fs.existsSync(path.join(ws, '.harness/deliverables/_archive/feat-x/verdicts.jsonl')));
  ok('归档写入运行统计快照',
    fs.existsSync(path.join(ws, '.harness/deliverables/_archive/feat-x/metrics/R0.json')));
  // 空壳不再静默：采集不到 usage 时归档结果直接给 unavailable + 原因（2026-12-01 实测）
  ok('归档结果直说未采到运行统计', arch.text.includes('运行统计：') && arch.text.includes('unavailable') && arch.text.includes('运行统计未采到'));
  ok('空壳快照标记 unavailable 而非 partial', (() => { const m = JSON.parse(fs.readFileSync(path.join(ws, '.harness/deliverables/_archive/feat-x/metrics/R0.json'), 'utf8')); return m.coverage === 'unavailable'; })());
  ok('收尾剧本锚定 spec/memory 格式契约模板',
    steered[steered.length - 1].includes('spec-template.md') &&
    steered[steered.length - 1].includes('memory/templates/entry.md') &&
    steered[steered.length - 1].includes('流程优化排除'));
  ok('看板转 DONE（保留 Profile/分支等既有列）', (() => { const t = fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8'); return t.includes('| feat-x | DONE |') && t.includes('| feat-x | DONE | standard | — | feat/harness-feat-x (backend) |'); })());
  ok('看板上次活动为分钟级时间戳', /\| feat-x \| DONE \| standard \| — \| feat\/harness-feat-x \(backend\) \| \d{4}-\d{2}-\d{2} \d{2}:\d{2} \|/.test(fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8')));

  // 2026-12-09：归档命令落错窗口（老 PM 会话）时，收尾剧本必须改发主会话，且不改绑主会话。
  {
    const { recordTaskSession, readTaskSessions } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
    const setup = (task) => {
      fake(ws, `.harness/deliverables/${task}/proposal.md`, '# p\n\n审批 1：通过（2026-12-09）\n');
      fake(ws, `.harness/deliverables/${task}/test-report.md`, '# 测试报告\n\n## 结论\n\nPASS\n');
    };
    setup('t-mismatch');
    recordTaskSession(ws, 't-mismatch', 's-bound');
    const wrongSteered = [];
    const boundSteered = [];
    const wrongAgent = { session: { id: 's-other', header: { id: 's-other', cwd: ws }, events: [] }, steer: (m) => wrongSteered.push(m.content[0].text) };
    const boundAgent = { session: { id: 's-bound', header: { id: 's-bound', cwd: ws } }, steer: (m) => boundSteered.push(m.content[0].text) };
    liveAgents.set('s-bound', boundAgent);
    const res = await handlers.get('hk-archive')({ agent: wrongAgent, rawInput: 't-mismatch --no-merge' });
    ok('错窗口归档：结果明确提示本窗口不是主会话',
      res.kind === 'success' && res.text.includes('不是该任务的主会话') && res.text.includes('已改发到主会话'));
    ok('错窗口归档：收尾剧本改发主会话，不留在错窗口',
      boundSteered.some((x) => x.includes('Spec Merge')) && !wrongSteered.some((x) => x.includes('Spec Merge')));
    ok('错窗口归档：任务主会话不被改绑', readTaskSessions(ws)['t-mismatch'].sessionId === 's-bound');
    // 主会话不在线：不能静默把剧本留在错窗口，剧本带醒目前缀、结果提示先打开主会话
    setup('t-mismatch-dead');
    recordTaskSession(ws, 't-mismatch-dead', 's-bound-dead');
    const deadSteered = [];
    const deadAgent = { session: { id: 's-other2', header: { id: 's-other2', cwd: ws }, events: [] }, steer: (m) => deadSteered.push(m.content[0].text) };
    const res2 = await handlers.get('hk-archive')({ agent: deadAgent, rawInput: 't-mismatch-dead --no-merge' });
    ok('主会话未打开：结果提示先打开主会话',
      res2.kind === 'success' && res2.text.includes('当前未打开'));
    ok('主会话未打开：剧本留在本窗口但带醒目前缀',
      deadSteered.some((x) => x.startsWith('⚠️') && x.includes('Spec Merge')));
    const clientSrc = fs.readFileSync(path.join(bundleRoot, 'client.js'), 'utf8');
    ok('面板任务动作不再回落到当前窗口（先打开绑定会话再执行）',
      !clientSrc.includes('if (!directed) { run(line); return; }')
      && clientSrc.includes('先打开绑定会话再执行'));
    liveAgents.delete('s-bound');
  }
}

// ---------------------------------------------------------------- 看板防漂移（破列容错）
section('看板防漂移（破列容错）');
{
  const { updateBoard } = await import(path.join(bundleRoot, 'kernel/commands.js'));
  const { parseBoard } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const ws = mkws();
  cleanups.push(ws);
  // 历史漂移现场复刻：续接提示混入 |（15 列）+ 状态列夹带括注 + 超长填充
  fake(ws, '.harness/tasks/board.md', [
    '# 任务看板',
    '',
    '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |',
    '|--------|------|---------|-----------|------|---------|----------|',
    '| kafka-forward-sasl | DONE | refactor | R1 完成 | feat/sasl (backend) | 2026-09-25 | TE PASS | 待人归档 | 残留 | 多余 | 列 |',
    '| feat-y | PENDING | standard | — | — | 2026-11-10 | — |',
    '',
  ].join('\n'));
  const before = parseBoard(fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8'));
  ok('parseBoard 破列容错：溢出并入续接提示，前列不错位', (() => {
    const r = before.rows.find((x) => x.task === 'kafka-forward-sasl');
    return r && r.status === 'DONE' && r.branch === 'feat/sasl (backend)' && r.hint === 'TE PASS / 待人归档 / 残留 / 多余 / 列';
  })());
  updateBoard(ws, 'kafka-forward-sasl', 'AWAITING_ARCHIVE');
  const after = parseBoard(fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8'));
  ok('updateBoard 破列行状态写入正确列且其余列不丢', (() => {
    const r = after.rows.find((x) => x.task === 'kafka-forward-sasl');
    return r && r.status === 'AWAITING_ARCHIVE' && r.branch === 'feat/sasl (backend)' && r.hint.includes('TE PASS / 待人归档');
  })());
  ok('updateBoard 不影响其他行', after.rows.find((x) => x.task === 'feat-y')?.status === 'PENDING');
  // 新行必须插进表格（尾部引用块之后不得出现任务行）——2026-11-13 cluster-monitor 落表格外事故
  const tail = ['', '> **续接提示编写规范**：一句话说明「现在卡在哪、下一步做什么」。', '> 例如："等待 CR 审查 feedback"', ''];
  fake(ws, '.harness/tasks/board.md', [
    '# 任务看板', '',
    '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |',
    '|--------|------|---------|-----------|------|---------|----------|',
    '| feat-y | PENDING | standard | — | — | 2026-11-10 | — |',
    ...tail,
  ].join('\n'));
  updateBoard(ws, 'brand-new-task', 'IN_PROGRESS');
  const lines = fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8').split('\n');
  const newIdx = lines.findIndex((l) => l.startsWith('| brand-new-task '));
  const quoteIdx = lines.findIndex((l) => l.startsWith('>'));
  ok('updateBoard 新行插入表格内（引用块之前）', newIdx > 0 && quoteIdx > 0 && newIdx < quoteIdx);
  ok('updateBoard 新行紧随最后表格行', lines[newIdx - 1].startsWith('| feat-y '));
  const nb = parseBoard(lines.join('\n'));
  ok('updateBoard 新行可被 parseBoard 读回', nb.rows.some((x) => x.task === 'brand-new-task' && x.status === 'IN_PROGRESS'));
  // 成员分片：设置成员名后 updateBoard 写入 tasks/<slug>/board.md；面板聚合遗留+分片
  await setMember(ws, '测试员', 'tester');
  updateBoard(ws, 'member-task', 'PENDING', { profile: 'fix-light', apply: 'R1：质量门▶ Dev… CR— TE— 验证…' });
  const memberBoard = path.join(ws, '.harness/tasks/tester/board.md');
  ok('设置成员后新行写入成员分片', fs.existsSync(memberBoard) && fs.readFileSync(memberBoard, 'utf8').includes('| member-task | PENDING | fix-light |'));
  const { workspaceState } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const st = workspaceState(ws);
  ok('面板聚合遗留看板与成员分片', st.tasks.some((x) => x.task === 'brand-new-task') && st.tasks.some((x) => x.task === 'member-task' && x.ownerSlug === 'tester' && x.member === '测试员'));
  ok('本机成员信息随状态返回', st.member?.slug === 'tester' && st.member?.display === '测试员');
  ok('未上传头像时 member.avatar=false 且 avatars 为空', st.member?.avatar === false && Object.keys(st.avatars ?? {}).length === 0);
  const { saveAvatar: saveAv } = await import(path.join(bundleRoot, 'kernel/members.js'));
  saveAv(ws, 'tester', Buffer.from('89504e470d0a1a0a', 'hex'));
  const stAv = workspaceState(ws);
  ok('上传后状态带 avatars 表与 member.avatar', stAv.member?.avatar === true && stAv.avatars?.tester?.ext === 'png');
  // ② 泳道：本人第一行、未分配垫底；认领候选来自遗留看板 + 本机证据
  ok('泳道本人第一行', st.lanes[0]?.slug === 'tester' && st.lanes[0]?.mine === true);
  ok('未分配泳道垫底', st.lanes[st.lanes.length - 1]?.slug === null && st.lanes[st.lanes.length - 1]?.unassigned === true);
  // 三行固定结构：其他成员合并为一行（不按成员各占一行）
  fake(ws, '.harness/tasks/alice/board.md', '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| alice-task | IN_PROGRESS | standard | — | — | 2026-11-27 12:00 | — |\n');
  fake(ws, '.harness/tasks/bob/board.md', '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| bob-task | PENDING | — | — | — | 2026-11-27 13:00 | — |\n');
  const st3 = workspaceState(ws);
  const otherLanes = st3.lanes.filter((l) => l.kind === 'others');
  ok('其他成员合并为一行', otherLanes.length === 1 && otherLanes[0].tasks.some((t) => t.task === 'alice-task') && otherLanes[0].tasks.some((t) => t.task === 'bob-task'));
  ok('三行顺序：本人 → 其他人 → 未分配', st3.lanes[0]?.kind === 'mine' && st3.lanes[1]?.kind === 'others' && st3.lanes[st3.lanes.length - 1]?.kind === 'unassigned');
  ok('其他人行显示成员数量', otherLanes[0].display.includes('2'));
  fs.rmSync(path.join(ws, '.harness/tasks/alice'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, '.harness/tasks/bob'), { recursive: true, force: true });
  fake(ws, '.harness/tasks/claims.json', '{"task":"brand-new-task","by":"Tester","ts":"2026-11-27T00:00:00Z"}\n');
  const st2 = workspaceState(ws);
  ok('认领候选只含遗留进行中任务', st2.claimCandidates.some((x) => x.task === 'brand-new-task') && !st2.claimCandidates.some((x) => x.task === 'member-task'));
  fake(ws, '.harness/tasks/other/board.md', fs.readFileSync(memberBoard, 'utf8'));
  const stDup = workspaceState(ws);
  ok('重复归属进 panel 状态并出注意力', stDup.boardDuplicates.some((d) => d.task === 'member-task') && stDup.attention.some((i) => i.kind === 'board-duplicate' && i.task === 'member-task'));
  // 同一分钟内的重复行：展示成员分片（当前唯一写入目标），不显示遗留看板的旧状态
  const legacyRow = parseBoard(fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8')).rows.find((r) => r.task === 'brand-new-task');
  const testerBoardText = fs.readFileSync(memberBoard, 'utf8');
  fake(ws, '.harness/tasks/tester/board.md', `${testerBoardText}| brand-new-task | PENDING | — | — | — | ${legacyRow.updated} | — |\n`);
  const stTie = workspaceState(ws);
  ok('重复行同一分钟时展示成员分片状态', (() => {
    const row = stTie.tasks.find((t) => t.task === 'brand-new-task');
    return row?.status === 'PENDING' && row?.ownerSlug === 'tester';
  })());
  fake(ws, '.harness/tasks/tester/board.md', testerBoardText); // 还原，避免影响后续看板体检断言
  fs.rmSync(path.join(ws, '.harness/tasks/other'), { recursive: true, force: true });
  // update_board.py 存在且语法可解析（列格式契约强校验的唯一写入门禁）
  ok('update_board.py 随包分发且可编译', (() => {
    const p = path.join(bundleRoot, 'packs/ai-coding/assets/scripts/update_board.py');
    execSync(`python3 -c "import ast; ast.parse(open('${p}').read())"`);
    return true;
  })());
  ok('init 资产清单含 update_board.py', fs.readFileSync(path.join(bundleRoot, 'kernel/commands.js'), 'utf8').includes("'scripts/update_board.py'"));
  // update_board.py --member 与 local/member.json 路由
  const ub = `python3 ${path.join(bundleRoot, 'packs/ai-coding/assets/scripts/update_board.py')}`;
  execSync(`${ub} member-task --status IN_PROGRESS --member tester`, { cwd: ws, stdio: 'pipe' });
  ok('update_board.py --member 写成员分片', fs.readFileSync(memberBoard, 'utf8').includes('| member-task | IN_PROGRESS |'));
  execSync(`${ub} legacy-task --status PENDING`, { cwd: ws, stdio: 'pipe' });
  ok('无 --member 时按 local/member.json 写分片', fs.readFileSync(memberBoard, 'utf8').includes('| legacy-task | PENDING |'));
  ok('--check 聚合遗留与分片且无重复', (() => {
    try { execSync(`${ub} --check`, { cwd: ws, stdio: 'pipe' }); return true; } catch { return false; }
  })());
  // 重复任务行（契约：一任务一行）：--check 检出、--repair 合并（保留非 DONE 行）、写入拒绝
  const boardFile = path.join(ws, '.harness/tasks/board.md');
  fs.appendFileSync(boardFile, '| kafka-forward-sasl | PENDING | — | — | — | 2026-11-12 | 延期尾巴 |\n| kafka-forward-sasl | PENDING | — | — | — | 2026-11-12 | 重复二号 |\n');
  ok('--check 检出重复任务行', (() => {
    try { execSync(`${ub} --check`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 1; }
  })());
  ok('--repair 合并重复行（保留非 DONE 行）', (() => {
    execSync(`${ub} --repair --write`, { cwd: ws, stdio: 'pipe' });
    const rows = parseBoard(fs.readFileSync(boardFile, 'utf8')).rows.filter((r) => r.task === 'kafka-forward-sasl');
    return rows.length === 1 && rows[0].status === 'PENDING';
  })());
  ok('写入走成员分片，不受遗留重复行影响', (() => {
    fs.appendFileSync(boardFile, '| feat-y | PENDING | — | — | — | 2026-11-12 | 重复 |\n');
    execSync(`${ub} feat-y --status IN_PROGRESS`, { cwd: ws, stdio: 'pipe' });
    const shard = fs.readFileSync(memberBoard, 'utf8');
    execSync(`${ub} --repair --write`, { cwd: ws, stdio: 'pipe' });
    return shard.includes('| feat-y | IN_PROGRESS |');
  })());
  // 跨看板重复（遗留 board.md + 成员分片）：--check 检出；--repair 保留分片、补列、删遗留行
  fs.appendFileSync(boardFile, '| xdup | PENDING | refactor | R1：影响面… propose… 审批1… Dev… CR… TE… 审批2… 验证… | feat/x (frontend) | 2026-11-30 17:50 | 影响面待开始 |\n');
  fs.appendFileSync(memberBoard, '| xdup | IN_PROGRESS | — | — | — | 2026-11-30 17:50 | — |\n');
  ok('跨看板重复 --check 检出', (() => {
    try { execSync(`${ub} --check`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 1 && String(e.stdout).includes('任务名重复'); }
  })());
  ok('跨看板重复 --repair 合并到分片并删遗留行', (() => {
    execSync(`${ub} --repair --write`, { cwd: ws, stdio: 'pipe' });
    const shard = parseBoard(fs.readFileSync(memberBoard, 'utf8')).rows.filter((r) => r.task === 'xdup');
    const legacy = parseBoard(fs.readFileSync(boardFile, 'utf8')).rows.filter((r) => r.task === 'xdup');
    return legacy.length === 0 && shard.length === 1 && shard[0].status === 'IN_PROGRESS'
      && shard[0].profile === 'refactor' && shard[0].hint.includes('影响面');
  })());
  ok('跨看板重复修复后 --check PASS', (() => {
    try { execSync(`${ub} --check`, { cwd: ws, stdio: 'pipe' }); return true; } catch { return false; }
  })());
  // v4：链必须完整等于 profile 固定流程模板（省略即违规；— 仅 fix 直通轻量 CR/TE）
  ok('省略阶段的链写入被拒（standard 缺 propose/审批1）', (() => {
    try { execSync(`${ub} vt1 --status IN_PROGRESS --profile standard --apply 'R2：Dev✅ 验证▶'`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 2 && String(e.stdout).includes('完整覆盖'); }
  })());
  ok('standard 链 CR 标 — 被拒（仅 fix 直通轻量允许）', (() => {
    execSync(`${ub} vt1 --status IN_PROGRESS --profile standard --apply 'R1：propose✅ 审批1✅ Dev▶ CR… TE… 审批2… 验证…'`, { cwd: ws, stdio: 'pipe' });
    try { execSync(`${ub} vt1 --apply 'R2：propose✅ 审批1✅ Dev▶ CR— TE… 审批2… 验证…'`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 2 && String(e.stdout).includes('不允许标'); }
  })());
  ok('fix-light 轻量链（CR— TE—）合法；fix-full / 裸 fix 拒绝 —', (() => {
    execSync(`${ub} vt2 --status IN_PROGRESS --profile fix-light --apply 'R1：质量门✅ Dev✅ CR— TE— 验证▶'`, { cwd: ws, stdio: 'pipe' });
    const legal = !!parseBoard(fs.readFileSync(memberBoard, 'utf8')).rows.find((r) => r.task === 'vt2')?.apply.includes('CR— TE—');
    let fullRejected = false;
    try { execSync(`${ub} vt2b --status PENDING --profile fix-full --apply 'R1：质量门▶ Dev… CR— TE— 验证…'`, { cwd: ws, stdio: 'pipe' }); }
    catch (e) { fullRejected = e.status === 2 && String(e.stdout).includes('不允许标'); }
    let bareRejected = false;
    try { execSync(`${ub} vt2c --status PENDING --profile fix --apply 'R1：质量门▶ Dev… CR— TE— 验证…'`, { cwd: ws, stdio: 'pipe' }); }
    catch (e) { bareRejected = e.status === 2; }
    return legal && fullRejected && bareRejected;
  })());
  ok('bugfix=全流程模板校验（直通链被拒）', (() => {
    try { execSync(`${ub} vt3 --status IN_PROGRESS --profile bugfix --apply 'R1：质量门✅ Dev▶ CR… TE… 验证…'`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 2 && String(e.stdout).includes('完整覆盖'); }
  })());
  ok('越序链写入被拒（▶ 前有 … 待做）', (() => {
    try { execSync(`${ub} vt4 --status IN_PROGRESS --profile quick --apply 'R1：propose✅ 审批1✅ Dev✅ CR… TE… 审批2… 验证▶'`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 2 && String(e.stdout).includes('待做阶段之后'); }
  })());
  ok('⛔ 在 … 之后同样被拒', (() => {
    try { execSync(`${ub} vt5 --status IN_PROGRESS --profile quick --apply 'R1：propose✅ 审批1✅ Dev… CR⛔ TE… 审批2… 验证…'`, { cwd: ws, stdio: 'pipe' }); return false; }
    catch (e) { return e.status === 2 && String(e.stdout).includes('待做阶段之后'); }
  })());
  ok('repair 遗留 fix 三态消解（proposal→bugfix；--full→fix-full；轻量→fix-light；无→fix）', (() => {
    fake(ws, '.harness/deliverables/inf1/proposal.md', '# p\n');
    fake(ws, '.harness/deliverables/inf2/bugfix.md', '## R0\n- 质量门裁决：--full\n');
    fake(ws, '.harness/deliverables/inf3/bugfix.md', '## R0\n- 质量门裁决：轻量\n');
    fs.appendFileSync(boardFile, [
      '| inf1 | IN_PROGRESS | fix | R1：质量门✅ Dev▶ CR… TE… 验证… | — | 2026-11-12 | x |',
      '| inf2 | IN_PROGRESS | fix | R1：质量门✅ Dev▶ CR… TE… 验证… | — | 2026-11-12 | x |',
      '| inf3 | IN_PROGRESS | fix | R1：质量门✅ Dev▶ CR… TE… 验证… | — | 2026-11-12 | x |',
      '| inf4 | PENDING | fix | — | — | 2026-11-12 | x |',
      '',
    ].join('\n'));
    execSync(`${ub} --repair --write`, { cwd: ws, stdio: 'pipe' });
    const rows = parseBoard(fs.readFileSync(boardFile, 'utf8')).rows;
    const g = (n) => rows.find((r) => r.task === n);
    return g('inf1')?.profile === 'bugfix' && !!g('inf1')?.apply.startsWith('R1：propose✅ 审批1✅ Dev▶')
      && g('inf2')?.profile === 'fix-full' && g('inf3')?.profile === 'fix-light'
      && g('inf4')?.profile === 'fix' && g('inf4')?.apply === 'R1：质量门… Dev… CR… TE… 验证…';
  })());
  ok('repair 规范化为固定模板（缺省补齐、非法 — 重推导）', (() => {
    fs.appendFileSync(boardFile, '| vt4 | IN_PROGRESS | standard | R2：Dev✅ 验证▶ | — | 2026-11-12 | x |\n');
    fs.appendFileSync(boardFile, '| vt5 | PENDING | quick | — | — | 2026-11-12 | y |\n');
    execSync(`${ub} --repair --write`, { cwd: ws, stdio: 'pipe' });
    const rows = parseBoard(fs.readFileSync(boardFile, 'utf8')).rows;
    const r4 = rows.find((r) => r.task === 'vt4')?.apply;
    const r5 = rows.find((r) => r.task === 'vt5')?.apply;
    return r4 === 'R2：propose✅ 审批1✅ Dev✅ CR… TE… 审批2… 验证▶'
      && r5 === 'R1：propose… 审批1… Dev… CR… TE… 审批2… 验证…';
  })());
}

// ---------------------------------------------------------------- 看板解析唯一实现
section('看板解析：唯一实现 + JS/Python 对拍');
{
  const { splitBoardRow, parseBoardTable, isBoardHeaderOrSeparator } =
    await import(path.join(bundleRoot, 'kernel/board.js'));

  ok('超列并入续接提示', JSON.stringify(splitBoardRow('| t | DONE | std | — | b | 2026-01-01 | a | b | c |'))
    === JSON.stringify(['t', 'DONE', 'std', '—', 'b', '2026-01-01', 'a / b / c']));
  ok('不足 7 格补 —', JSON.stringify(splitBoardRow('| t | PENDING |'))
    === JSON.stringify(['t', 'PENDING', '—', '—', '—', '—', '—']));
  ok('表头/分隔线识别', isBoardHeaderOrSeparator(splitBoardRow('|---|---|---|---|---|---|---|'))
    && isBoardHeaderOrSeparator(splitBoardRow('| 任务名 | 状态 |')));

  // 2026-12-09 回归：无表头的分片（成员分片/旧数据）以前被当成“表头”整张丢掉，
  // 导致别人的 planning 任务被误锁本机。
  const noHead = parseBoardTable('| liqiao-task | PENDING | standard | — | 2026-12-03 09:46 | — |\n');
  ok('无表头分片仍解析数据行', noHead.rows.length === 1 && noHead.rows[0].task === 'liqiao-task');
  const withHead = parseBoardTable('| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n'
    + '|---|---|---|---|---|---|---|\n| x | PENDING | — | — | — | 2026-01-01 | — |\n');
  ok('有表头时跳过表头/分隔线', withHead.rows.length === 1 && withHead.headers[0] === '任务名');

  // 源码级：读取方都走唯一实现，防止再复制
  const src = (f) => fs.readFileSync(path.join(bundleRoot, 'kernel', f), 'utf8');
  ok('panel/advance/worktree/state/sync 共用 board.js',
    ['panel.js', 'advance.js', 'worktree.js', 'state.js', 'sync.js'].every((f) => src(f).includes("from './board.js'")));

  // JS/Python 对拍：同一批行，update_board.py parse_row 与 splitBoardRow 输出必须一致
  const py = path.join(bundleRoot, 'packs/ai-coding/assets/scripts/update_board.py');
  const rows = [
    '| t | DONE | std | R1：Dev✅ | feat/x | 2026-01-01 | a | b |',
    '| t2 | PENDING |',
    '| t3 | IN_PROGRESS | fix-light | — | — | 2026-01-02 | 提示 |',
    '|---|---|---|---|---|---|---|',
  ];
  const out = execFileSync('python3', ['-c', [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location("ub", ${JSON.stringify(py)})`,
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    `rows = json.loads(${JSON.stringify(JSON.stringify(rows))})`,
    'print(json.dumps([m.parse_row(r) for r in rows], ensure_ascii=False))',
  ].join('\n')], { encoding: 'utf8' });
  ok('JS/Python parse_row 对拍一致', out.trim() !== '' && JSON.stringify(JSON.parse(out)) === JSON.stringify(rows.map((r) => splitBoardRow(r))));
}

// ---------------------------------------------------------------- hk-fix --full 一致性
section('hk-archive fix --full 一致性预检');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 'fb 描述 --full', ws);
  const dir = path.join(ws, '.harness/deliverables/fb');
  fs.appendFileSync(path.join(dir, 'bugfix.md'), '\n\n裁决：--full\n');
  const fail = await run('hk-archive', 'fb', ws, []);
  ok('--full 缺 CR/TE 文档 → FAIL', fail.kind === 'error' && fail.text.includes('code-review.md'));
  fake(ws, '.harness/deliverables/fb/code-review.md', '# CR\nPASS\n');
  fake(ws, '.harness/deliverables/fb/test-report.md', '# TE\nPASS\n');
  const done = await run('hk-archive', 'fb', ws, []);
  ok('--full 文档齐备 → 归档成功', done.kind === 'success');
}

// ---------------------------------------------------------------- 质量门裁决记录化
section('质量门裁决：/hk approve quality-gate');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 'qg 描述', ws); // 未预声明 → 裁决未定
  const dir = path.join(ws, '.harness/deliverables/qg');
  let guardFn;
  installGuards({ tools: { guard: (fn) => { guardFn = fn; } } }, null);
  const exec = (name, args) => guardFn({ name, arguments: args, agent: agentFor(ws) });
  ok('质量门未裁决 → 锁源码区', !!exec('edit', { file_path: 'services/backend/src/M.java' }));
  const noFlag = await run('hk', 'approve quality-gate --task qg', ws);
  ok('缺 --light/--full → 拒绝（无默认值）', noFlag.kind === 'error' && noFlag.text.includes('无默认值'));
  const light = await run('hk', 'approve quality-gate --task qg --light --note "人裁决：轻量 2026-12-09"', ws);
  ok('轻量裁决 → 记录 + 文档裁决行', light.kind === 'success'
    && fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8').includes('"gate":"quality-gate"')
    && fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8').includes('"verdict":"LIGHT"')
    && fs.readFileSync(path.join(dir, 'bugfix.md'), 'utf8').includes('质量门裁决：轻量'));
  ok('记录后放行源码区（不再看正文）', !exec('edit', { file_path: 'services/backend/src/M.java' }));
  // 记录优先：把正文裁决行改成 --full，归档仍按记录 LIGHT（不要求 CR/TE）
  fs.writeFileSync(path.join(dir, 'bugfix.md'),
    fs.readFileSync(path.join(dir, 'bugfix.md'), 'utf8').replace('质量门裁决：轻量', '质量门裁决：--full'), 'utf8');
  const arch = await run('hk-archive', 'qg', ws, []);
  ok('正文改成 --full 但记录 LIGHT → 归档不要求 CR/TE', arch.kind === 'success');
}
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  await run('hk-fix', 'qf 描述', ws);
  const dir = path.join(ws, '.harness/deliverables/qf');
  const full = await run('hk', 'approve quality-gate --task qf --full --note "人裁决：--full"', ws);
  ok('--full 裁决写记录 FULL', full.kind === 'success'
    && fs.readFileSync(path.join(dir, 'verdicts.jsonl'), 'utf8').includes('"verdict":"FULL"'));
  const fail = await run('hk-archive', 'qf', ws, []);
  ok('记录 FULL 缺 CR/TE → 归档 FAIL', fail.kind === 'error' && fail.text.includes('code-review.md'));
  // hk-fix 预声明也落记录（人的明确选择）
  const ws2 = mkws();
  cleanups.push(ws2);
  fake(ws2, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws2);
  await setMember(ws2);
  await run('hk-fix', 'qp 描述 --light', ws2);
  const rec = fs.readFileSync(path.join(ws2, '.harness/deliverables/qp/verdicts.jsonl'), 'utf8');
  ok('/hk-fix --light 预声明落门禁记录', rec.includes('"gate":"quality-gate"') && rec.includes('"verdict":"LIGHT"'));
}

// ---------------------------------------------------------------- 模型路由
section('模型路由解析');
{
  const { modelDisplayName } = await import(path.join(bundleRoot, 'kernel/models.js'));
  ok('模型展示名：非空名称优先、空名回退模型 id',
    modelDisplayName({ id: 'm1', name: '  Friendly  ' }) === 'Friendly'
    && modelDisplayName({ id: 'm1', name: '   ' }) === 'm1'
    && modelDisplayName({ id: 'm1' }) === 'm1');
}
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  // write logical model mapping into kit.json
  const kitFile = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitFile, 'utf8'));
  kit.models = { reasoning: { provider: 'p1', model: 'm-reason' }, fast: { provider: 'p2', model: 'm-fast' } };
  fs.writeFileSync(kitFile, JSON.stringify(kit, null, 2));
  const steered = [];
  await run('hk-new', 'mx 测试模型路由', ws, []);
  let proposal = fs.readFileSync(path.join(ws, '.harness/deliverables/mx/proposal.md'), 'utf8');
  fs.writeFileSync(path.join(ws, '.harness/deliverables/mx/proposal.md'), proposal.replace('**状态**：draft', '**状态**：approved'), 'utf8');
  await run('hk-propose', 'mx', ws, steered);
  const prompt = steered[steered.length - 1];
  ok('SA(reasoning) 映射为 p1/m-reason', prompt.includes('reasoning → provider=p1, model=m-reason'));
  ok('未映射逻辑模型标注会话默认', prompt.includes('会话默认'));
  ok('含 list_subagent_models 校验指令', prompt.includes('list_subagent_models'));
}
{
  // 角色级映射优先于逻辑模型名；dispatchSection 标注命中来源
  const { resolveWorkerModel, describeWorkerModel, dispatchSection } = await import(path.join(bundleRoot, 'kernel/models.js'));
  const kit = { models: { reasoning: { model: 'm-reason' }, 'solution-architect': { provider: 'p9', model: 'm-sa' } } };
  ok('角色映射优先于逻辑名', (() => {
    const r = resolveWorkerModel(kit, 'solution-architect', 'reasoning');
    return r.via === 'role' && r.entry.model === 'm-sa' && r.entry.provider === 'p9';
  })());
  ok('无角色映射时回落逻辑名', (() => {
    const r = resolveWorkerModel(kit, 'developer', 'reasoning');
    return r.via === 'logical' && r.entry.model === 'm-reason';
  })());
  ok('都未映射返回 null', resolveWorkerModel(kit, 'developer', 'fast') === null && resolveWorkerModel(kit, 'developer', null) === null);
  ok('describeWorkerModel 标注命中来源', describeWorkerModel(kit, 'solution-architect', 'reasoning').includes('角色映射 solution-architect') && describeWorkerModel(kit, 'developer', 'reasoning').includes('逻辑模型 reasoning'));
  ok('缺 provider 的映射 → 指引为不传参数（成对校验规避）', describeWorkerModel(kit, 'developer', 'reasoning').includes('会话默认') && !describeWorkerModel(kit, 'developer', 'reasoning').includes('provider=（会话默认 provider）'));
  // 子智能体路由授权收集（kit.json models → 去重路由）
  const { collectModelRoutes } = await import(path.join(bundleRoot, 'kernel/models.js'));
  ok('路由收集去重（同路由多角色只授权一次）', (() => {
    const routes = collectModelRoutes({ models: { a: { provider: 'p1', model: 'm1' }, b: { provider: 'p1', model: 'm1' }, c: { provider: 'p2', model: 'm2' }, d: { model: 'no-provider' } } });
    return routes.length === 2 && routes.some((r) => r.provider === 'p1' && r.model === 'm1') && routes.some((r) => r.provider === 'p2' && r.model === 'm2');
  })());
  ok('路由收集：空/坏映射容忍', collectModelRoutes(null).length === 0 && collectModelRoutes({ models: { x: { provider: '', model: 'm' }, y: { provider: 'p' } } }).length === 0);
  const sec = dispatchSection(kit, [{ role: 'solution-architect', logical: 'reasoning' }, { role: 'developer', logical: 'reasoning' }]);
  ok('dispatchSection 含两级键说明与来源标注', sec.includes('两级键') && sec.includes('角色映射 solution-architect') && sec.includes('逻辑模型 reasoning'));
  ok('dispatchSection 明示 reasoning_effort 不可单独传',
    sec.includes('只写 `reasoning_effort`') && sec.includes('要么都写、要么都不写'));
}
{
  // 本机覆盖：local 角色 > team 角色 > local 逻辑 > team 逻辑 > 会话默认
  const { resolveWorkerModel, describeWorkerModel, collectModelRoutes } = await import(path.join(bundleRoot, 'kernel/models.js'));
  const team = { models: {
    reasoning: { provider: 'team', model: 'm-reason' },
    'solution-architect': { provider: 'team', model: 'm-sa' },
    developer: { provider: 'team', model: 'm-dev' },
  } };
  const local = {
    'solution-architect': { provider: 'local', model: 'l-sa' },
    reasoning: { provider: 'local', model: 'l-reason' },
  };
  const sa = resolveWorkerModel(team, 'solution-architect', 'reasoning', local);
  ok('本机角色覆盖团队角色', sa.via === 'local-role' && sa.entry.provider === 'local' && sa.entry.model === 'l-sa');
  const dev = resolveWorkerModel(team, 'developer', 'reasoning', local);
  ok('团队角色优先于本机逻辑', dev.via === 'role' && dev.entry.model === 'm-dev');
  const te = resolveWorkerModel(team, 'test-engineer', 'reasoning', local);
  ok('无团队角色时本机逻辑覆盖', te.via === 'local-logical' && te.entry.model === 'l-reason');
  const unknown = resolveWorkerModel(team, 'code-reviewer', 'fast', local);
  ok('都未映射返回 null', unknown === null);
  const desc = describeWorkerModel(team, 'solution-architect', 'reasoning', local);
  ok('本机覆盖标注来源', desc.includes('本机角色映射') && desc.includes('provider=local'));
  ok('本机逻辑覆盖标注来源', describeWorkerModel(team, 'test-engineer', 'reasoning', local).includes('本机逻辑模型 reasoning'));
  const routes = collectModelRoutes(team, local);
  ok('路由授权合并团队+本机', routes.some((r) => r.provider === 'local' && r.model === 'l-sa')
    && routes.some((r) => r.provider === 'team' && r.model === 'm-dev'));
}

// ------------------------------------------------- DSH Host 子智能体模型路由设置
section('DSH Host 子智能体模型路由设置');
{
  const { mergeSubagentModelRoutes, ensureSubagentModelRoutes } = await import(
    path.join(bundleRoot, 'kernel/subagent-routes.js')
  );
  const merged = mergeSubagentModelRoutes(
    [{ provider: 'keep', model: 'k' }],
    [{ provider: 'p', model: 'm' }, { provider: 'keep', model: 'k' }, { provider: '', model: 'bad' }],
  );
  ok('路由合并先去重并保留已有项', merged.length === 2
    && merged.some((r) => r.provider === 'keep' && r.model === 'k')
    && merged.some((r) => r.provider === 'p' && r.model === 'm'));

  let descriptor = {
    ns: 'include:subagent-model-selection-settings',
    revision: 5,
    value: { enabled: false, allowedModels: [{ provider: 'keep', model: 'k' }] },
    user: {},
  };
  const calls = [];
  const settings = {
    describe: () => [descriptor],
    async update(ns, patch, revision) {
      calls.push({ ns, patch, revision });
      descriptor = {
        ...descriptor,
        revision: descriptor.revision + 1,
        value: { ...descriptor.value, ...patch },
      };
    },
  };
  const ctx = { get: (name) => (name === 'settings' ? settings : undefined) };
  const first = await ensureSubagentModelRoutes(ctx, [
    { provider: 'p', model: 'm' }, { provider: 'keep', model: 'k' }, { provider: 'p', model: 'm' },
  ]);
  ok('并入 Host 设置：保留已有路由、补新路由并启用',
    first.changed === true && calls.length === 1
    && calls[0].ns === 'include:subagent-model-selection-settings'
    && calls[0].revision === 5
    && calls[0].patch.enabled === true
    && calls[0].patch.allowedModels.length === 2
    && calls[0].patch.allowedModels.some((r) => r.provider === 'p' && r.model === 'm'));
  const again = await ensureSubagentModelRoutes(ctx, [{ provider: 'p', model: 'm' }]);
  ok('路由已授权时不重复写设置', again.changed === false && again.reason === 'already-allowed' && calls.length === 1);
  descriptor = {
    ...descriptor,
    value: { enabled: true, allowedModels: [{ provider: 'p', model: 'm' }] },
    user: { enabled: false },
  };
  const disabled = await ensureSubagentModelRoutes(ctx, [{ provider: 'other', model: 'model' }]);
  ok('用户显式关闭 Host 设置时不强行打开', disabled.changed === false
    && disabled.reason === 'disabled-by-user' && calls.length === 1);
  const noSettings = await ensureSubagentModelRoutes(
    { get: () => undefined }, [{ provider: 'p', model: 'm' }],
  );
  ok('老版无 settings 服务时返回不可用而不抛错',
    noSettings.changed === false && noSettings.reason === 'settings-unavailable');

  const indexSrc = fs.readFileSync(path.join(bundleRoot, 'index.js'), 'utf8');
  ok('Host 路由同步接入 agent/created 与轮首 pre-step',
    indexSrc.includes("ctx.on('agent/created'")
    && indexSrc.includes('ensureSubagentModelRoutes(ctx, routes)')
    && indexSrc.includes('await authorizeModelRoutes(live ?? payload.agent)'));
  ok('新版存在 subagentModelSelection 服务时不再写已废弃的授权事件',
    indexSrc.includes("typeof selection?.allowedRoutes === 'function'")
    && indexSrc.includes("session?.append?.('subagent/model-selection-policy'"));
}
{
  // 本机模型文件：路径、忽略、读写、坏数据容错
  const { writeLocalModels, readLocalModels, localModelsPath } = await import(path.join(bundleRoot, 'kernel/local-models.js'));
  const ws = mkws();
  cleanups.push(ws);
  const p = localModelsPath(ws);
  ok('本机模型文件路径', p === path.join(ws, '.harness/local/models.json'));
  writeLocalModels(ws, { developer: { provider: 'p', model: 'm', reasoning_effort: 'high' } });
  ok('本机模型写入/读取', readLocalModels(ws).developer?.model === 'm' && readLocalModels(ws).developer?.reasoning_effort === 'high');
  const gi = fs.readFileSync(path.join(ws, '.harness/.gitignore'), 'utf8');
  ok('local/ 自动加入 gitignore', gi.split('\n').some((l) => l.trim() === 'local/'));
  fake(ws, '.harness/local/models.json', '{bad json');
  ok('坏本机模型文件容错为空', Object.keys(readLocalModels(ws)).length === 0);
}

// ---------------------------------------------------------------- 并行 worktree
section('池化工作区（主树优先 + slot 池）');
{
{
  // hk-apply 端到端（真实 git 仓）：单任务分配主工作树 + 剧本注入「并行工作区」节
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  await run('hk-new', 'wt-e2e 池化工作区集成', ws, steered);
  const proposalPath = path.join(ws, '.harness/deliverables/wt-e2e/proposal.md');
  fs.writeFileSync(proposalPath, fs.readFileSync(proposalPath, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  await run('hk-propose', 'wt-e2e', ws, steered);
  fs.appendFileSync(proposalPath, '\n\n审批 1：通过（2026-11-14）\n');
  fake(ws, '.harness/deliverables/wt-e2e/readiness-report.md', '# 就绪\n\n## 结论\n\nPASS\n');
  const r = await run('hk-apply', 'wt-e2e', ws, steered);
  ok('hk-apply 返回工作区分配摘要', r.kind === 'success' && r.text.includes('工作区分配') && r.text.includes('主工作树') && r.text.includes('feat/harness-wt-e2e'));
  const prompt = steered[steered.length - 1];
  ok('剧本注入并行工作区节（主树模式）', prompt.includes('并行工作区') && prompt.includes('主工作树') && prompt.includes('feat/harness-wt-e2e'));
  ok('单任务不建 slot（仅有分析镜像目录）', !fs.existsSync(path.join(ws, '.worktrees/backend/slot-1')));
}

  const { ensureTaskWorkspaces, releaseTaskWorkspaces, clearTaskWorkspaces, renderWorkspaceNotice, readWorkspaces, reconcileArchivedWorktrees } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  const slotDir = (n) => path.join(ws, `.worktrees/backend/slot-${n}`);
  const currentBranchOf = (dir) => git('branch --show-current', dir).trim();

  // 场景1：单任务 → 主工作树，不建任何 slot
  const a = await ensureTaskWorkspaces(ws, kit, 'task-a');
  ok('单任务 → 主工作树分配（原模式）', a.assigned.length === 1 && a.assigned[0].placement === 'main' && a.refused.length === 0);
  ok('主树模式不建 slot 目录', !fs.existsSync(path.join(ws, '.worktrees')));

  // 场景2：并发第二任务 → 建 slot-1
  const b = await ensureTaskWorkspaces(ws, kit, 'task-b');
  ok('并发第二任务 → 创建 slot-1', b.assigned[0].placement === 'slot-1' && fs.existsSync(path.join(slotDir(1), 'app.txt')) && b.assigned[0].branch === 'feat/harness-task-b');
  ok('slot-1 绑定台账', readWorkspaces(ws).slots.backend['slot-1'].task === 'task-b');
  const b2 = await ensureTaskWorkspaces(ws, kit, 'task-b');
  ok('幂等：重入复用 slot-1', b2.assigned[0].reused === true && b2.assigned[0].placement === 'slot-1');

  // 场景3：B 提交改动 → 冲突前置检测 + slot-2
  fake(ws, '.worktrees/backend/slot-1/app.txt', 'v2-by-b');
  git('add .', slotDir(1));
  git('commit -m b-change', slotDir(1));
  const c = await ensureTaskWorkspaces(ws, kit, 'task-c');
  ok('三并发 → 创建 slot-2', c.assigned[0].placement === 'slot-2' && fs.existsSync(slotDir(2)));
  ok('冲突前置检测：C 检出 B 的改动文件', c.overlaps.some((o) => o.task === 'task-b' && o.files.includes('app.txt')));
  ok('notice 含 slot 红线与重叠警告', renderWorkspaceNotice(c, 'task-c').includes('slot-2') && renderWorkspaceNotice(c, 'task-c').includes('task-b'));

  // 场景4：B 归档（未合入但树干净）→ 解绑台账、本地分支保留
  const relB1 = await releaseTaskWorkspaces(ws, kit, 'task-b');
  ok('未合入也解绑：slot-1 释放、本地分支保留', relB1.released.some((r) => r.placement === 'slot-1')
    && !readWorkspaces(ws).slots.backend['slot-1']
    && git('branch --list feat/harness-task-b', repo).includes('feat/harness-task-b'));
  const d = await ensureTaskWorkspaces(ws, kit, 'task-d');
  ok('释放后的 slot-1 可复用（D 落 slot-1）', d.assigned[0].placement === 'slot-1');

  // 场景5：主工作树任务（未合入但树干净）→ 切回基线、解绑、分支保留
  git('checkout -b feat/harness-task-a', repo);
  fake(ws, 'services/backend/feat-a.txt', 'a-work');
  git('add .', repo);
  git('commit -m a-work', repo);
  const relA1 = await releaseTaskWorkspaces(ws, kit, 'task-a');
  ok('主工作树任务未合入也解绑（切回基线、分支保留）',
    relA1.released.some((r) => r.placement === 'main') && currentBranchOf(repo) === 'dev'
    && !readWorkspaces(ws).tasks['task-a']
    && git('branch --list feat/harness-task-a', repo).includes('feat/harness-task-a'));

  // 场景6：脏 slot 不替人丢改动 → 保留并标 stale；清理后释放
  fake(ws, '.worktrees/backend/slot-1/junk.txt', 'leftover');
  const relD1 = await releaseTaskWorkspaces(ws, kit, 'task-d');
  ok('脏 slot → 保留台账并标 stale', relD1.stale.some((s) => s.reason.includes('未提交改动')) && !!readWorkspaces(ws).slots.backend['slot-1']);
  fs.rmSync(path.join(slotDir(1), 'junk.txt'));
  const relD2 = await releaseTaskWorkspaces(ws, kit, 'task-d');
  ok('清理脏改动后释放 slot-1，分支保留', relD2.released.some((r) => r.placement === 'slot-1')
    && !readWorkspaces(ws).slots.backend['slot-1']
    && git('branch --list feat/harness-task-d', repo).includes('feat/harness-task-d'));

  // 场景7：主树未知占用（非台账任务的开发分支 checkout 着）→ 拒绝
  git('checkout -b random-branch', repo);
  const h = await ensureTaskWorkspaces(ws, kit, 'task-h');
  ok('主树未知占用 → 拒绝给人工指引', h.refused.some((r) => r.reason.includes('非本工作区台账任务')));
  git('checkout dev', repo);
  git('branch -D random-branch', repo);

  // 场景8：主树任务（已合入）→ 同样解绑、分支保留；不再删分支
  const m = await ensureTaskWorkspaces(ws, kit, 'task-m');
  ok('主树空闲 → M 回主工作树', m.assigned[0].placement === 'main');
  git('checkout -b feat/harness-task-m', repo);
  fake(ws, 'services/backend/feat-m.txt', 'm-work');
  git('add .', repo);
  git('commit -m m-work', repo);
  git('checkout dev', repo);
  git('merge feat/harness-task-m', repo);
  git('checkout feat/harness-task-m', repo);
  const relM = await releaseTaskWorkspaces(ws, kit, 'task-m');
  ok('主树任务释放：切回基线，本地分支保留',
    relM.released.some((r) => r.placement === 'main') && currentBranchOf(repo) === 'dev'
    && git('branch --list feat/harness-task-m', repo).includes('feat/harness-task-m')
    && !readWorkspaces(ws).tasks['task-m']);

  // 场景9：对账：归档任务的主树脏 → 保留；清理后解绑（不看是否合入）
  git('checkout dev', repo);
  await ensureTaskWorkspaces(ws, kit, 'task-r');
  git('checkout -b feat/harness-task-r', repo);
  fake(ws, 'services/backend/r-work.txt', 'r-work');
  git('add .', repo);
  git('commit -m r-work', repo);
  fs.mkdirSync(path.join(ws, '.harness/deliverables/_archive/task-r'), { recursive: true });
  fake(ws, 'services/backend/uncommitted.txt', 'keep-me');
  const recR1 = await reconcileArchivedWorktrees(ws, kit);
  ok('归档任务主树脏 → 对账保留台账', recR1.stale.some((r) => r.task === 'task-r') && !!readWorkspaces(ws).tasks['task-r']);
  fs.rmSync(path.join(repo, 'uncommitted.txt'));
  const recR2 = await reconcileArchivedWorktrees(ws, kit);
  ok('清理后对账解绑（未合入也解绑、分支保留）', recR2.released.some((r) => r.task === 'task-r')
    && !readWorkspaces(ws).tasks['task-r']
    && git('branch --list feat/harness-task-r', repo).includes('feat/harness-task-r'));

  // 场景10：clearTaskWorkspaces 清残留（不阻塞）
  ok('clearTaskWorkspaces 幂等（无绑定）', (await clearTaskWorkspaces(ws, kit, 'task-none')).cleared === 0);
  const clrC = await clearTaskWorkspaces(ws, kit, 'task-c');
  ok('clearTaskWorkspaces 释放绑定', clrC.cleared >= 1 && !readWorkspaces(ws).tasks['task-c']);

  // 场景11：非 git 仓 → 退回主工作树原模式
  const ws2 = mkws();
  cleanups.push(ws2);
  fake(ws2, 'services/backend/.git/HEAD', 'ref: refs/heads/dev');
  const kit2 = { sources: [{ name: 'backend', path: 'services/backend' }] };
  const ng = await ensureTaskWorkspaces(ws2, kit2, 't');
  ok('非 git 仓 → 主工作树原模式（不拒绝）', ng.assigned[0].placement === 'main' && ng.refused.length === 0);
  ok('非 git 仓 notice 标注', renderWorkspaceNotice(ng, 't').includes('非 git 仓'));

  // 场景12（2026-11-14 人工裁决补充）：脏基线是决策点，--slot 是用户裁决的表达方式
  const ws3 = mkws();
  cleanups.push(ws3);
  const repo3 = path.join(ws3, 'services/backend');
  fs.mkdirSync(repo3, { recursive: true });
  git('init -b dev', repo3);
  fake(ws3, 'services/backend/app.txt', 'v1');
  git('add .', repo3);
  git('commit -m init', repo3);
  fake(ws3, 'services/backend/dirty.txt', '手工改动未提交');
  const kit3 = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  const refused = await ensureTaskWorkspaces(ws3, kit3, 'task-r1');
  ok('脏基线 → 拒绝并给决策提示（含 --slot）', refused.refused.length === 1 && refused.assigned.length === 0 && refused.refused[0].reason.includes('未提交改动') && refused.refused[0].reason.includes('--slot'));
  const forced = await ensureTaskWorkspaces(ws3, kit3, 'task-r1', { forceSlot: true });
  ok('--slot 裁决 → 隔离 slot 开发（不碰脏主树）', forced.assigned[0].placement.startsWith('slot-') && forced.refused.length === 0);
  ok('本机状态本地化：.gitignore 排除 local/', fs.readFileSync(path.join(ws3, '.harness/.gitignore'), 'utf8').split('\n').some((l) => l.trim() === 'local/'));
  // 场景13：主树空闲时 --slot 也强制进 slot（用户主动隔离）
  const ws4 = mkws();
  cleanups.push(ws4);
  const repo4 = path.join(ws4, 'services/backend');
  fs.mkdirSync(repo4, { recursive: true });
  git('init -b dev', repo4);
  fake(ws4, 'services/backend/app.txt', 'v1');
  git('add .', repo4);
  git('commit -m init', repo4);
  const forcedFree = await ensureTaskWorkspaces(ws4, { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] }, 'task-r2', { forceSlot: true });
  ok('主树空闲 + --slot → 也进 slot（主动隔离）', forcedFree.assigned[0].placement === 'slot-1');
}

// ---------------------------------------------------------------- 未改动仓归档
section('归档：后端任务不被未改动的前端仓阻断');
{
  const { ensureTaskWorkspaces, mergeTaskBranches, releaseTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const backend = path.join(ws, 'services/backend');
  const frontend = path.join(ws, 'services/frontend');
  fs.mkdirSync(backend, { recursive: true });
  fs.mkdirSync(frontend, { recursive: true });
  git('init -b dev', backend);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', backend);
  git('commit -m init', backend);
  git('init -b test', frontend);
  fake(ws, 'services/frontend/page.txt', 'v1');
  git('add .', frontend);
  git('commit -m init', frontend);
  const kit = { sources: [
    { name: 'backend', path: 'services/backend', branch: 'dev' },
    { name: 'frontend', path: 'services/frontend', branch: 'dev' },
  ] };
  const a = await ensureTaskWorkspaces(ws, kit, 'task-p', { forceSlot: true });
  ok('两仓各分配 slot，前端基线回退为 HEAD', a.refused.length === 0 && a.assigned.length === 2
    && a.assigned.find((x) => x.source === 'frontend')?.base === 'HEAD');
  const bslot = a.assigned.find((x) => x.source === 'backend')?.path;
  fake(ws, '.worktrees/backend/slot-1/app.txt', 'v2');
  git('add .', bslot);
  git('commit -m backend-change', bslot);
  const mg = await mergeTaskBranches(ws, kit, 'task-p', {}, { syncTarget: 'off' });
  ok('未改动仓跳过合入而不阻断', mg.refused.length === 0 && mg.merged.some((m) => m.repo === 'backend')
    && mg.unchanged.some((u) => u.repo === 'frontend'));
  const rel = await releaseTaskWorkspaces(ws, kit, 'task-p');
  ok('未改动 slot 直接释放（不标 stale）', rel.stale.length === 0 && rel.released.length === 2 && !readWorkspaces(ws).tasks['task-p']);
  ok('未改动前端任务分支保留（释放不删分支）', git('branch --list feat/harness-task-p', frontend).trim() !== '');
  // 反向：只改前端、后端未改动；前端基线仍是 HEAD（本地无 dev），合入目标回退当前分支 test。
  const q = await ensureTaskWorkspaces(ws, kit, 'task-q', { forceSlot: true });
  const fslot = q.assigned.find((x) => x.source === 'frontend')?.path;
  fake(ws, '.worktrees/frontend/slot-1/page.txt', 'v2');
  git('add .', fslot);
  git('commit -m frontend-change', fslot);
  const mgq = await mergeTaskBranches(ws, kit, 'task-q', {}, { syncTarget: 'off' });
  ok('只改前端时后端未改动仓跳过', mgq.refused.length === 0 && mgq.merged.some((m) => m.repo === 'frontend')
    && mgq.unchanged.some((u) => u.repo === 'backend'));
  const relq = await releaseTaskWorkspaces(ws, kit, 'task-q');
  ok('只改前端也能释放两个 slot（含 HEAD 回退 test）', relq.stale.length === 0 && relq.released.length === 2 && !readWorkspaces(ws).tasks['task-q']);
}

// ---------------------------------------------------------------- slot 本地配置
section('slot 本地配置复制');
{
  const { discoverSource, writeLocalFiles, readLocalFiles } = await import(path.join(bundleRoot, 'kernel/local-files.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/.gitignore', 'target/\napplication-local.properties\ndbcp-local.properties\nconfig/local.yml\n');
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  fake(ws, 'services/backend/application-local.properties', 'local');
  fake(ws, 'services/backend/dbcp-local.properties', 'dbcp');
  fake(ws, 'services/backend/config/local.yml', 'local: true');
  fake(ws, 'services/backend/target/classes/application-local.properties', 'build-output');
  fake(ws, 'services/backend/notes.txt', 'not-config');
  const source = { name: 'backend', path: 'services/backend' };
  const found = await discoverSource(ws, source);
  ok('发现 ignored 本地配置候选', found.some((f) => f.path === 'application-local.properties') && found.some((f) => f.path === 'dbcp-local.properties') && found.some((f) => f.path === 'config/local.yml'));
  ok('过滤 build/target 与非配置文本', !found.some((f) => f.path.includes('target/')) && !found.some((f) => f.path === 'notes.txt'));
  writeLocalFiles(ws, { sources: { backend: { approved: ['application-local.properties'] } } });
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  const notes = await (await import(path.join(bundleRoot, 'kernel/local-files.js'))).provisionLocalFiles(ws, source, slot);
  ok('确认项复制、未确认项只提示', fs.readFileSync(path.join(slot, 'application-local.properties'), 'utf8') === 'local' && !fs.existsSync(path.join(slot, 'dbcp-local.properties')) && notes.some((n) => n.includes('本机配置文件')));
  ok('manifest 落本机 local/local-files.json', fs.existsSync(path.join(ws, '.harness/local/local-files.json')) && readLocalFiles(ws).sources.backend.approved.includes('application-local.properties'));
}
{
  const { ensureTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  fake(ws, 'services/backend/application-local.properties', 'local-config');
  fake(ws, 'services/backend/dbcp-local.properties', 'dbcp-config');
  const kit = { sources: [{
    name: 'backend', path: 'services/backend', branch: 'dev',
    localFiles: ['application-local.properties', 'dbcp-local.properties'],
  }] };
  const r = await ensureTaskWorkspaces(ws, kit, 'local-task', { forceSlot: true });
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  ok('slot 自动复制 ignored 本地配置', r.assigned[0]?.placement === 'slot-1'
    && fs.readFileSync(path.join(slot, 'application-local.properties'), 'utf8') === 'local-config'
    && fs.readFileSync(path.join(slot, 'dbcp-local.properties'), 'utf8') === 'dbcp-config');
  fs.writeFileSync(path.join(slot, 'application-local.properties'), 'slot-local', 'utf8');
  await ensureTaskWorkspaces(ws, kit, 'local-task', { forceSlot: true });
  ok('slot 复用不覆盖已有本地配置', fs.readFileSync(path.join(slot, 'application-local.properties'), 'utf8') === 'slot-local');
}
{
  // 选了开发基线 + 干净主树在注册基线：apply 分配时应从所选基线切任务分支，而不是卡在 dev 裁决点
  const { ensureTaskWorkspaces, renderWorkspaceNotice, clearTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  git('checkout -b feature/x', repo);
  fake(ws, 'services/backend/feat.txt', 'feature');
  git('add .', repo);
  git('commit -m feature', repo);
  const featSha = git('rev-parse feature/x', repo).trim();
  git('checkout dev', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  fake(ws, '.harness/deliverables/task-base/analysis-base.json', JSON.stringify({ backend: 'feature/x' }));
  const r = await ensureTaskWorkspaces(ws, kit, 'task-base');
  ok('选了开发基线 + 主树在 dev → 自动切任务分支', r.assigned[0]?.placement === 'main' && git('branch --show-current', repo).trim() === 'feat/harness-task-base');
  ok('任务分支从所选基线创建', git('rev-parse HEAD', repo).trim() === featSha && fs.existsSync(path.join(repo, 'feat.txt')));
  ok('分配摘要标注已切好并给出提示', r.assigned[0]?.ready === true && r.notes.some((n) => n.includes('切到任务分支')) && renderWorkspaceNotice(r, 'task-base').includes('内核已切好'));
  let upstream = null;
  try { upstream = git('rev-parse --abbrev-ref "feat/harness-task-base@{upstream}"', repo).trim(); } catch { /* no upstream */ }
  ok('任务分支不跟踪所选基线（防误 push）', !upstream);
  // 未指定 --base 时，主树在外来分支仍拒绝，不静默切别人的分支（先清掉主树 ledger 占用）
  await clearTaskWorkspaces(ws, kit, 'task-base');
  git('checkout dev', repo);
  git('checkout -b random', repo);
  const r2 = await ensureTaskWorkspaces(ws, kit, 'task-foreign');
  ok('未指定 --base + 外来分支 → 仍拒绝并给 --slot', r2.refused.length === 1 && r2.refused[0].reason.includes('非本工作区台账任务') && r2.refused[0].reason.includes('--slot'));
  git('checkout dev', repo);
}
{
  // 显式 --base + 干净主树停在外来普通分支：自动切到任务基线、fetch 最新、建任务分支
  const { ensureTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'base.txt'), 'base\n');
  git('init -q -b feat/x && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);

  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  git(`clone -q ${bare} ${repo}`, tmp);
  git('config user.email t@t && git config user.name t', repo);
  git('checkout -q -b test', repo); // 干净的外来普通分支

  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'remote.txt'), 'latest\n');
  git('add -A && git commit -qm remote-advance && git push -q origin feat/x', other);

  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  fake(ws, '.harness/deliverables/task-latest/analysis-base.json', JSON.stringify({ backend: 'feat/x' }));
  const r = await ensureTaskWorkspaces(ws, kit, 'task-latest');
  ok('显式 --base + 干净外来分支 → 自动切任务分支', r.refused.length === 0 && r.assigned[0]?.placement === 'main' && git('branch --show-current', repo).trim() === 'feat/harness-task-latest');
  ok('自动切换前 fetch 最新基点（任务分支含远端新提交）', fs.existsSync(path.join(repo, 'remote.txt')) && r.notes.some((n) => n.includes('已使用远端最新基点 origin/feat/x')));
  ok('任务分支记录创建时指定基线（归档合入目标）', r.assigned[0]?.base === 'feat/x' && JSON.parse(fs.readFileSync(path.join(ws, '.harness/local/worktrees.json'), 'utf8')).tasks['task-latest'].repos.backend.base === 'feat/x');
}
{
  // M2 面板透出：workspaceState 行内工作区分配 + slot 池概览 + stale 注意力项
  const { workspaceState, attentionItems } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const { ensureTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] }));
  fake(ws, '.harness/tasks/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| tk-a | IN_PROGRESS | standard | — | — | 2026-11-15 | — |\n');
  await ensureTaskWorkspaces(ws, JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8')), 'tk-a');
  const st = workspaceState(ws);
  ok('workspaceState 行透出工作区分配', st.tasks[0].workspace?.backend?.placement === 'main' && st.tasks[0].workspace?.backend?.branch === 'feat/harness-tk-a');
  ok('workspaceState slot 池概览字段存在', st.slots && typeof st.slots === 'object');
  // stale slot → 注意力 warn（纯函数）
  const items = attentionItems([], null, [], [{ repo: 'backend', slot: 'slot-1', task: 'tk-x', branch: 'feat/harness-tk-x' }]);
  ok('stale slot 入注意力（warn+释放指引）', items.some((i) => i.kind === 'workspace-stale' && i.level === 'warn' && i.text.includes('slot-1') && i.text.includes('hk-archive')));
}

// ---------------------------------------------------------------- TE 环境串行租约
section('TE 环境串行排队（租约）');
{
  const { readTestEnv, acquireTestEnv, releaseTestEnv, reconcileTestEnv } = await import(path.join(bundleRoot, 'kernel/te.js'));
  const { attentionItems } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  const rows = (chains) => Object.entries(chains).map(([task, apply]) => ({ task, status: 'IN_PROGRESS', apply }));
  // 授权/自持/排队
  const a1 = acquireTestEnv(ws, 't-a');
  ok('空闲 acquire → 授权', a1.granted === true && readTestEnv(ws).holder === 't-a');
  const a2 = acquireTestEnv(ws, 't-a');
  ok('自持 acquire → 提示已持有', a2.granted === true && a2.queued === false);
  const a3 = acquireTestEnv(ws, 't-b');
  ok('他持 acquire → 排队（带位次与暂停指引）', a3.granted === false && a3.queued === true && a3.position === 1 && a3.text.includes('不要派发 TE Worker'));
  acquireTestEnv(ws, 't-c');
  ok('排队去重不重复入队', readTestEnv(ws).queue.join(',') === 't-b,t-c');
  // 释放与晋升
  const r1 = releaseTestEnv(ws, 't-b');
  ok('排队任务 release = 退队', r1.text.includes('退出 TE 排队') && readTestEnv(ws).queue.join(',') === 't-c');
  const r2 = releaseTestEnv(ws, 't-a');
  ok('持有者 release → 空闲', r2.released === true && readTestEnv(ws).holder === null);
  // 对账：holder 越过 TE → 自动释放 + 晋升队首
  acquireTestEnv(ws, 't-a');
  acquireTestEnv(ws, 't-b');
  const rc1 = reconcileTestEnv(ws, rows({ 't-a': 'R1：Dev✅ CR✅ TE✅ 验证…', 't-b': 'R1：Dev✅ CR✅ TE▶ 验证…' }));
  ok('holder TE✅ → 自动释放并晋升队首', rc1.released.join(',') === 't-a' && rc1.promoted === 't-b' && readTestEnv(ws).holder === 't-b');
  // 对账：排队任务自己越过 TE → 自动出队（无晋升）
  acquireTestEnv(ws, 't-a');
  const rc2 = reconcileTestEnv(ws, rows({ 't-b': 'R1：Dev✅ CR✅ TE▶ 验证…', 't-a': 'R1：Dev✅ CR✅ TE— 验证…' }));
  ok('排队任务 TE—（跳过）→ 出队不占晋升', rc2.promoted === null && readTestEnv(ws).queue.length === 0 && readTestEnv(ws).holder === 't-b');
  // 对账：holder 链还没写 TE▶（先 acquire 后写板宽限）→ 不释放
  const rc3 = reconcileTestEnv(ws, rows({ 't-b': 'R1：Dev✅ CR… TE… 验证…' }));
  ok('holder 未到 TE 阶段（宽限）→ 保持持有', rc3.released.length === 0 && readTestEnv(ws).holder === 't-b');
  // 对账：任务归档 → 释放
  const rc4 = reconcileTestEnv(ws, rows({ 't-b': 'R1：Dev✅ CR✅ TE✅ 验证✅', 't-b2': 'x' }) .map((r) => r.task === 't-b' ? { ...r, status: 'DONE' } : r));
  ok('任务 DONE → 释放', rc4.released.join(',') === 't-b' && readTestEnv(ws).holder === null);
  // 命令入口
  const st = await run('hk-te', 'status', ws);
  ok('/hk-te status 空闲文案', st.kind === 'success' && st.text.includes('空闲'));
  const acq = await run('hk-te', 'acquire t-z', ws);
  ok('/hk-te acquire 授权', acq.kind === 'success' && acq.text.includes('已授权'));
  // 台账本地化排除
  ok('test-env.json 进 .gitignore（本机状态）', fs.readFileSync(path.join(ws, '.harness/.gitignore'), 'utf8').split('\n').some((l) => l.trim() === 'local/'));
  // 注意力：有排队时提示
  acquireTestEnv(ws, 't-y');
  const items2 = attentionItems([], null, [], [], readTestEnv(ws));
  ok('TE 排队入注意力（warn，含持有者+队列）', items2.some((i) => i.kind === 'te-queued' && i.level === 'warn' && i.text.includes('t-z') && i.text.includes('t-y')));
  // workspaceState 行透出 teHolder
  fake(ws, '.harness/tasks/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t-z | IN_PROGRESS | standard | — | — | 2026-11-15 | — |\n');
  const { workspaceState } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const st2 = workspaceState(ws);
  ok('workspaceState 行透出 teHolder', st2.tasks[0].teHolder === true && st2.te?.holder === 't-z');
}

// ---------------------------------------------------------------- 基线分析镜像
section('基线分析镜像（设计期只读）');
{
  const { ensureBaselineMirrors, renderAnalysisNotice, ensureTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const currentBranchOf = (dir) => git('branch --show-current', dir).trim();
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  const m1 = await ensureBaselineMirrors(ws, kit);
  const mirror = path.join(ws, '.worktrees/backend/_baseline');
  ok('镜像创建：detached 在基线提交且含工作区文件', m1.created.length === 1 && fs.existsSync(path.join(mirror, 'app.txt')) && (await currentBranchOf(mirror)) === '');
  ok('镜像清单含基线与 sha', m1.mirrors[0].base === 'dev' && !!m1.mirrors[0].sha);
  const m2 = await ensureBaselineMirrors(ws, kit);
  ok('幂等：干净且基线未前进 → 复用', m2.reused.length === 1 && m2.updated.length === 0);
  // 基线前进 → 镜像跟随
  fake(ws, 'services/backend/app2.txt', 'v2');
  git('add .', repo);
  git('commit -m advance', repo);
  const m3 = await ensureBaselineMirrors(ws, kit);
  ok('基线前进 → 镜像跟随更新', m3.updated.length === 1 && fs.existsSync(path.join(mirror, 'app2.txt')));
  // 脏镜像 → 不切换，提示人工
  fake(ws, '.worktrees/backend/_baseline/junk.txt', 'x');
  const m4 = await ensureBaselineMirrors(ws, kit);
  ok('脏镜像 → 提示人工不切换', m4.notes.some((n) => n.includes('未提交改动')));
  ok('notice 含只读红线与镜像路径', (() => {
    fs.rmSync(path.join(mirror, 'junk.txt'));
    const n = renderAnalysisNotice(m3);
    return n.includes('只读') && n.includes('_baseline') && n.includes('基线分支');
  })());
  // --base 任务：专属区优先，该仓共享镜像标注"不适用"（防止按仓库基线分析跨版本任务）
  {
    const mk = (src, base, sha) => ({ source: src, path: `/ws/.worktrees/${src}/_baseline`, base, baseName: base, sha });
    const only = renderAnalysisNotice(
      { mirrors: [mk('backend', 'dev', 'aaa')] },
      { worktrees: [{ source: 'backend', path: '/ws/.worktrees/backend/_task-t1', branch: 'release/1.2', sha: 'ccc' }] },
    );
    ok('专属区标注"以此为准"且排在前面', only.includes('本任务以此为准') && only.indexOf('_task-t1') > 0);
    ok('被 --base 覆盖的仓不列共享镜像路径', !only.includes('backend/_baseline'));
    ok('共享镜像标注"不用于本任务"并给出两侧分支', only.includes('共享镜像不用于本任务') && only.includes('release/1.2') && only.includes('`dev`'));
    ok('只有专属区时不再提示调整共享镜像', !only.includes('若需调整共享镜像'));
    const mixed = renderAnalysisNotice(
      { mirrors: [mk('backend', 'dev', 'aaa'), mk('frontend', 'dev', 'bbb')] },
      { worktrees: [{ source: 'backend', path: '/ws/.worktrees/backend/_task-t1', branch: 'release/1.2', sha: 'ccc' }] },
    );
    ok('未覆盖的仓仍列共享镜像', mixed.includes('frontend/_baseline') && !mixed.includes('backend/_baseline'));
    ok('混合场景保留"调整共享镜像"指引', mixed.includes('若需调整共享镜像'));
  }
  // 镜像不占 slot：主树被占后新任务仍从 slot-1 开始
  await ensureTaskWorkspaces(ws, kit, 'task-a');           // 主树
  git('checkout -b feat/other', repo);                      // 主树被"别人"占用
  await ensureTaskWorkspaces(ws, kit, 'task-b');            // slot-1
  await ensureTaskWorkspaces(ws, kit, 'task-c');            // slot-2（_baseline 不得被当成 slot 复用/计数干扰）
  ok('_baseline 不参与 slot 分配（task-c 落 slot-2 而非复用镜像）', fs.existsSync(path.join(ws, '.worktrees/backend/slot-2')));
  // propose 端到端：剧本注入镜像节
  const ws2 = mkws();
  cleanups.push(ws2);
  const repo2 = path.join(ws2, 'services/backend');
  fs.mkdirSync(repo2, { recursive: true });
  git('init -b dev', repo2);
  fake(ws2, 'services/backend/app.txt', 'v1');
  git('add .', repo2);
  git('commit -m init', repo2);
  await run('hk-init', '', ws2);
  await setMember(ws2);
  const steered = [];
  await run('hk-new', 'mir-e2e 镜像集成', ws2, steered);
  const pp = path.join(ws2, '.harness/deliverables/mir-e2e/proposal.md');
  fs.writeFileSync(pp, fs.readFileSync(pp, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  await run('hk-propose', 'mir-e2e', ws2, steered);
  const prompt = steered[steered.length - 1];
  ok('propose 剧本含只读分析镜像节（路径+基线+红线）', prompt.includes('源码分析基线') && prompt.includes('_baseline') && prompt.includes('禁止修改'));
}

// ---------------------------------------------------------------- 任务专属分析基点（--base）
section('任务专属分析基点（--base 按仓指定）');
{
  const { ensureTaskAnalysisWorktrees, removeTaskAnalysisWorktrees, parseBaseSpec } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  // 旗标解析
  ok('parseBaseSpec 多仓解析', (() => {
    const s = parseBaseSpec('backend:release/1.2, frontend:dev');
    return s.backend === 'release/1.2' && s.frontend === 'dev';
  })());
  ok('parseBaseSpec 坏段忽略', JSON.stringify(parseBaseSpec('bad,nocolon,x:')) === JSON.stringify({}));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  git('checkout -b release/1.2', repo);
  fake(ws, 'services/backend/rel.txt', 'rel-only');
  git('add .', repo);
  git('commit -m rel', repo);
  git('checkout dev', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  const t1 = await ensureTaskAnalysisWorktrees(ws, kit, 'task-x', { backend: 'release/1.2' });
  const dir = path.join(ws, '.worktrees/backend/_task-task-x');
  ok('--base 建任务专属工作区且停在指定分支内容', t1.created.length === 1 && fs.existsSync(path.join(dir, 'rel.txt')) && t1.worktrees[0].branch === 'release/1.2');
  ok('spec 落盘（重跑幂等重建）', fs.existsSync(path.join(ws, '.harness/deliverables/task-x/analysis-base.json')));
  const t2 = await ensureTaskAnalysisWorktrees(ws, kit, 'task-x', null);
  ok('重跑不传 --base → 按落盘 spec 复用', t2.reused.length === 1 && t2.created.length === 0);
  // 换基点 → 任务独占直接切换（无需锁）
  const t3 = await ensureTaskAnalysisWorktrees(ws, kit, 'task-x', { backend: 'dev' });
  ok('改 --base → 任务独占工作区直接切换', t3.switched.length === 1 && !fs.existsSync(path.join(dir, 'rel.txt')) && fs.existsSync(path.join(dir, 'app.txt')));
  // 分支不存在 → 提示
  const t4 = await ensureTaskAnalysisWorktrees(ws, kit, 'task-y', { backend: 'no-such-branch' });
  ok('分支不存在 → 提示且不建目录', t4.notes.some((n) => n.includes('不存在')) && !fs.existsSync(path.join(ws, '.worktrees/backend/_task-task-y')));
  // 回收
  const rm = await removeTaskAnalysisWorktrees(ws, kit, 'task-x');
  ok('归档回收任务分析工作区', rm.removed === 1 && !fs.existsSync(dir));
  // 远端分支回退（origin/<branch>）
  const remote = mkws();
  cleanups.push(remote);
  git('init -q --bare r.git', remote);
  git(`clone -q ${path.join(remote, 'r.git')} seed`, remote);
  fake(remote, 'seed/f.txt', 'x');
  git('add -A && git commit -qm i && git push -q origin HEAD:main', path.join(remote, 'seed'));
  git('checkout -b topic', path.join(remote, 'seed'));
  fake(remote, 'seed/topic.txt', 't');
  git('add -A && git commit -qm t && git push -q origin topic', path.join(remote, 'seed'));
  git(`remote add origin ${path.join(remote, 'r.git')}`, repo);
  git('fetch -q origin', repo);
  const ws2 = mkws();
  cleanups.push(ws2);
  fs.mkdirSync(path.join(ws2, 'services/backend'), { recursive: true });
  fs.cpSync(repo, path.join(ws2, 'services/backend'), { recursive: true });
  const t5 = await ensureTaskAnalysisWorktrees(ws2, { sources: [{ name: 'backend', path: 'services/backend' }] }, 'task-z', { backend: 'topic' });
  ok('仅远端分支（origin/<branch>）也可用', t5.worktrees[0]?.branch === 'topic' && fs.existsSync(path.join(ws2, '.worktrees/backend/_task-task-z/topic.txt')));
  // e2e：hk-propose --base 注入剧本
  const ws3 = mkws();
  cleanups.push(ws3);
  const repo3 = path.join(ws3, 'services/backend');
  fs.mkdirSync(repo3, { recursive: true });
  git('init -b dev', repo3);
  fake(ws3, 'services/backend/app.txt', 'v1');
  git('add .', repo3);
  git('commit -m init', repo3);
  git('branch release/1.2', repo3);
  await run('hk-init', '', ws3);
  await setMember(ws3);
  const steered = [];
  await run('hk-new', 'base-e2e 专属基点', ws3, steered);
  const pp = path.join(ws3, '.harness/deliverables/base-e2e/proposal.md');
  fs.writeFileSync(pp, fs.readFileSync(pp, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  await run('hk-propose', 'base-e2e --base backend:release/1.2', ws3, steered);
  const prompt = steered[steered.length - 1];
  ok('propose --base 剧本含专属分析区（路径+指定分支）', prompt.includes('专属') && prompt.includes('_task-base-e2e') && prompt.includes('release/1.2'));
}
{
  // 面板新建任务：分支清单 + /hk-new --base（立项即建分析区，propose 幂等复用）
  const { listGitBranches, listAllGitBranches } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  git('checkout -b release/1.2', repo);
  git('checkout dev', repo);
  const branches = await listGitBranches(ws, { name: 'backend', path: 'services/backend' });
  ok('分支清单含本地分支', branches.includes('dev') && branches.includes('release/1.2'));
  const all = await listAllGitBranches(ws, { sources: [{ name: 'backend', path: 'services/backend' }] });
  ok('全仓分支清单按键归仓', Array.isArray(all.backend) && all.backend.length === branches.length);  // /hk-new --base：spec 落盘 + 立即建分析区 + 返回文本提示
  await run('hk-init', '', ws);
  await setMember(ws);
  const r = await run('hk-new', 'ui-task 面板选分支 --base backend:release/1.2', ws, []);
  ok('hk-new --base 返回分析基点摘要', r.kind === 'success' && r.text.includes('release/1.2') && r.text.includes('分析基点'));
  ok('hk-new --base 立项即建任务专属分析区', fs.existsSync(path.join(ws, '.worktrees/backend/_task-ui-task')));
  ok('spec 落盘供 propose 幂等复用', JSON.parse(fs.readFileSync(path.join(ws, '.harness/deliverables/ui-task/analysis-base.json'), 'utf8')).backend === 'release/1.2');
  // propose 不带 --base → 复用落盘 spec（不重建不切换）
  const pp = path.join(ws, '.harness/deliverables/ui-task/proposal.md');
  fs.writeFileSync(pp, fs.readFileSync(pp, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  const steered = [];
  await run('hk-propose', 'ui-task', ws, steered);
  ok('propose 复用落盘 spec：专属分析区进剧本', steered[steered.length - 1].includes('_task-ui-task') && steered[steered.length - 1].includes('release/1.2'));
}

// ---------------------------------------------------------------- 台账前在途任务（真实场景回填）
section('台账前在途任务占用：自动 slot + 台账回填');
{
  const { ensureTaskWorkspaces, releaseTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const currentBranchOf = (dir) => git('branch --show-current', dir).trim();
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  // 模拟台账机制前的在途任务：主树 checkout feat/harness-legacy，台账无记录，看板有行
  git('checkout -b feat/harness-legacy', repo);
  fake(ws, 'services/backend/legacy.txt', 'legacy-work');
  git('add .', repo);
  git('commit -m legacy', repo);
  fake(ws, '.harness/tasks/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| legacy | IN_PROGRESS | standard | — | feat/harness-legacy (backend) | 2026-11-16 | — |\n');
  const r = await ensureTaskWorkspaces(ws, kit, 'new-task');
  ok('harness 分支占用（台账无记录）→ 自动 slot 不拒绝', r.assigned[0].placement === 'slot-1' && r.refused.length === 0);
  ok('占用者台账回填（后续归档可正确释放主树）', readWorkspaces(ws).tasks['legacy']?.repos?.backend?.placement === 'main');
  // legacy 合入后归档 → 主树正确释放
  git('checkout dev', repo);
  git('merge feat/harness-legacy', repo);
  git('checkout feat/harness-legacy', repo);
  const rel = await releaseTaskWorkspaces(ws, kit, 'legacy');
  ok('回填任务归档 → 主树切回基线、清台账、分支保留', rel.released.some((x) => x.placement === 'main') && currentBranchOf(repo) === 'dev' && git('branch --list feat/harness-legacy', repo).includes('feat/harness-legacy') && !readWorkspaces(ws).tasks['legacy']);
  // 外来分支 → 仍拒绝（决策点保留）
  git('checkout -b some-random-branch', repo);
  const r2 = await ensureTaskWorkspaces(ws, kit, 'another-task');
  ok('外来分支仍拒绝（人决策点保留）', r2.refused.length === 1 && r2.refused[0].reason.includes('--slot') && r2.assigned.length === 0);
  git('checkout dev', repo);
  git('branch -D some-random-branch', repo);
  // 看板外的 harness 分支 → 自动 slot 但不回填台账
  git('checkout -b feat/harness-ghost', repo);
  const r3 = await ensureTaskWorkspaces(ws, kit, 'third-task');
  ok('看板外 harness 分支 → slot 但不回填', r3.assigned.length === 1 && r3.refused.length === 0 && !readWorkspaces(ws).tasks['ghost']);
}

// ---------------------------------------------------------------- 结构化决策点（B+C）
section('结构化决策点（外来占用 → 可点选项 + 引擎停重试）');
{
  const { readDecisions, recordDecision, clearDecision, describeMainWorktree } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { attentionItems } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  // 决策点台账读写
  const ws0 = mkws();
  cleanups.push(ws0);
  fake(ws0, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  recordDecision(ws0, 't1', { code: 'workspace-foreign', text: 'x', options: [{ label: 'a', line: '/hk-apply t1 --slot' }] });
  ok('决策点记录/读取', readDecisions(ws0).t1?.code === 'workspace-foreign' && readDecisions(ws0).t1.options.length === 1);
  ok('决策点台账本机化（gitignore）', fs.readFileSync(path.join(ws0, '.harness/.gitignore'), 'utf8').split('\n').some((l) => l.trim() === 'local/'));
  clearDecision(ws0, 't1');
  ok('决策点清除', readDecisions(ws0).t1 === undefined);
  // hk-apply 外来分支 → 结构化 decision（含现场详情与选项）
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  await setMember(ws);
  const steered = [];
  await run('hk-new', 'dec-task 决策点测试', ws, steered);
  const pp = path.join(ws, '.harness/deliverables/dec-task/proposal.md');
  fs.writeFileSync(pp, fs.readFileSync(pp, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  await run('hk-propose', 'dec-task', ws, steered);
  fs.appendFileSync(pp, '\n\n审批 1：通过（2026-11-16）\n');
  fake(ws, '.harness/deliverables/dec-task/readiness-report.md', '# R\n\n## 结论\nPASS\n');
  git('checkout -b foreign-branch', repo);
  fake(ws, 'services/backend/mystery.txt', '???');
  git('add .', repo);
  git('commit -m mystery', repo);
  const r = await run('hk-apply', 'dec-task', ws, steered);
  ok('外来分支 → error（DSH 只接受 success/error，不能返回 decision）', r.kind === 'error' && r.code === 'workspace-foreign');
  ok('决策文本含主树现场（分支+工作区状态）', r.text.includes('foreign-branch') && r.text.includes('工作区干净') && r.text.includes('不自动开工'));
  ok('错误文本携带可执行选项', r.text.includes('可选操作') && r.text.includes('/hk-apply dec-task --slot'));
  ok('选项含 --slot 重跑行', r.options?.some((o) => o.line === '/hk-apply dec-task --slot'));
  ok('决策点落盘（注意力/引擎可见）', readDecisions(ws)['dec-task']?.code === 'workspace-foreign');
  // 注意力项渲染数据
  const items = attentionItems([], null, [], [], null, readDecisions(ws));
  ok('决策点入注意力（block+options+jump）', items.some((i) => i.kind === 'workspace-decision' && i.level === 'block' && i.options.length === 2 && i.jump === true));
  // describeMainWorktree 详情
  const detail = await describeMainWorktree(ws, { name: 'backend', path: 'services/backend' });
  ok('主树现场详情含基线与分支状态行', detail.includes('foreign-branch') && detail.includes('基线：`dev`'));
  // 裁决后重跑成功 → 决策点清除
  git('checkout dev', repo);
  git('branch -D foreign-branch', repo);
  const r2 = await run('hk-apply', 'dec-task', ws, steered);
  ok('裁决后重跑成功并清决策点', r2.kind === 'success' && readDecisions(ws)['dec-task'] === undefined);
}
{
  // 收尾链：归档只归档文档；工作树由 --finish 统一解绑，本地任务分支保留（2026-12-04）
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskArchiveFinalize } = await import(path.join(bundleRoot, 'kernel/archive-finalize.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  // 造两个任务：A 占主树 → B 落 slot-1（模拟 phm 场景）
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  kit.worktree = { autoClose: false };
  fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify(kit, null, 2) + '\n');
  await ensureTaskWorkspaces(ws, kit, 'task-a');
  await ensureTaskWorkspaces(ws, kit, 'task-b');
  ok('前置：B 落 slot-1', readWorkspaces(ws).tasks['task-b']?.repos?.backend?.placement === 'slot-1');
  fake(ws, '.worktrees/backend/slot-1/work.txt', 'b-work');
  git('add .', path.join(ws, '.worktrees/backend/slot-1'));
  git('commit -m b-work', path.join(ws, '.worktrees/backend/slot-1'));
  fake(ws, '.harness/deliverables/task-b/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-b/test-report.md', '# t\n\n## 结论\nPASS\n');
  const arch1 = await run('hk-archive', 'task-b', ws);
  ok('归档后工作树仍绑定（收尾等 --finish）', arch1.kind === 'success' && !!readWorkspaces(ws).tasks['task-b'] && arch1.text.includes('--finish'));
  ok('老报告无记录 → 正文 PASS 采纳并提示补记录', arch1.text.includes('旧格式采纳'));
  ok('活目录已清（文档归档完成）', !fs.existsSync(path.join(ws, '.harness/deliverables/task-b')));
  const again1 = await run('hk-archive', 'task-b', ws);
  ok('重跑归档 → 指向 --finish，不再"再归档一次"', again1.kind === 'error' && again1.text.includes('--finish'));
  const fin = await run('hk-archive', 'task-b --finish', ws);
  ok('--finish：解绑槽位、清收尾记录、本地分支保留', fin.kind === 'success'
    && !readWorkspaces(ws).tasks['task-b']
    && git('branch --list feat/harness-task-b', repo).includes('feat/harness-task-b')
    && !readTaskArchiveFinalize(ws, 'task-b'));
}
{
  // --finish 的唯一阻塞态：工作树有未提交改动；清理后重跑成功（分支保留）
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskArchiveFinalize } = await import(path.join(bundleRoot, 'kernel/archive-finalize.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  kit.worktree = { autoClose: false };
  fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify(kit, null, 2) + '\n');
  await ensureTaskWorkspaces(ws, kit, 'task-w');
  git('checkout -b feat/harness-task-w', repo);
  fake(ws, 'services/backend/w.txt', 'w-work');
  git('add .', repo);
  git('commit -m w-work', repo);
  fake(ws, '.harness/deliverables/task-w/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-w/test-report.md', '# t\n\n## 结论\nPASS\n');
  const a = await run('hk-archive', 'task-w', ws);
  ok('归档成功但台账仍未释放（等 finish）', a.kind === 'success' && !!readWorkspaces(ws).tasks['task-w'] && !!readTaskArchiveFinalize(ws, 'task-w'));
  fake(ws, '.harness/local/finish-ready/task-w', '');
  fake(ws, 'services/backend/junk.txt', 'keep');
  const f1 = await run('hk-archive', 'task-w --finish', ws);
  ok('finish 被脏工作树挡住并点名文件', f1.kind === 'error' && f1.text.includes('未提交改动') && f1.text.includes('junk.txt')
    && readTaskArchiveFinalize(ws, 'task-w')?.waiting === 'worktree');
  fs.rmSync(path.join(repo, 'junk.txt'));
  const f2 = await run('hk-archive', 'task-w --finish', ws);
  ok('清理后 finish 成功、记录清除、分支保留', f2.kind === 'success' && !readTaskArchiveFinalize(ws, 'task-w')
    && !readWorkspaces(ws).tasks['task-w'] && git('branch --list feat/harness-task-w', repo).includes('feat/harness-task-w'));
  ok('finish 清掉 finish-ready 信号（不重复接力）', !fs.existsSync(path.join(ws, '.harness/local/finish-ready/task-w')));
}
{
  // 目标基线 = 创建时指定的基线（--base），不是默认基线（2026-11-17）
  const { ensureTaskWorkspaces, releaseTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  // release/1.2 分支上有独占提交（与 dev 分叉）
  git('checkout -b release/1.2', repo);
  fake(ws, 'services/backend/rel.txt', 'rel-only');
  git('add .', repo);
  git('commit -m rel', repo);
  git('checkout dev', repo);
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  await ensureTaskWorkspaces(ws, kit, 'task-a'); // 主树被占 → task-r 落 slot-1
  // 任务创建时指定 backend:release/1.2（hk-new --base 的落盘形态）
  fake(ws, '.harness/deliverables/task-r/analysis-base.json', JSON.stringify({ backend: 'release/1.2' }));
  const r = await ensureTaskWorkspaces(ws, kit, 'task-r');
  const wt = path.join(ws, '.worktrees/backend/slot-1');
  ok('指定基线优先：开发分支从 release/1.2 拉（含 rel-only）', r.assigned[0].base === 'release/1.2' && fs.existsSync(path.join(wt, 'rel.txt')));
  ok('台账记录指定基线为合入目标', readWorkspaces(ws).tasks['task-r']?.repos?.backend?.base === 'release/1.2');
  // 分支提交后：未合入 → stale；合入指定基线 release/1.2 → 释放
  fake(ws, '.worktrees/backend/slot-1/w.txt', 'work');
  git('add .', wt);
  git('commit -m work', wt);
  const rel1 = await releaseTaskWorkspaces(ws, kit, 'task-r');
  ok('未合入也解绑：slot 释放、分支保留', rel1.released.some((x) => x.placement === 'slot-1')
    && !readWorkspaces(ws).tasks['task-r']
    && git('branch --list feat/harness-task-r', repo).includes('feat/harness-task-r'));
}
{
  // 基线中途变更（2026-11-17 phm 事故）：任务按 dev 分配，人把 kit 基线改成新分支且代码已推到那里
  // → 归档合入检测必须认「当前基线」，否则永远误报未合入
  const { ensureTaskWorkspaces, releaseTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  const kitDev = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  await ensureTaskWorkspaces(ws, kitDev, 'task-a');       // 主树
  await ensureTaskWorkspaces(ws, kitDev, 'task-x');       // slot-1，台账 base=dev
  fake(ws, '.worktrees/backend/slot-1/feat.txt', 'phm-work');
  git('add .', path.join(ws, '.worktrees/backend/slot-1'));
  git('commit -m phm', path.join(ws, '.worktrees/backend/slot-1'));
  // 人改基线到新分支，并把新分支指向任务分支 tip（等价于"已合入"）
  const kitNew = { sources: [{ name: 'backend', path: 'services/backend', branch: 'feat_phm' }] };
  git('branch feat_phm feat/harness-task-x', repo);
  const rel = await releaseTaskWorkspaces(ws, kitNew, 'task-x');
  ok('释放不再做合入判定，基线中途变更也照常解绑', rel.released.some((x) => x.source === 'backend') && !readWorkspaces(ws).tasks['task-x']);
  ok('槽位目录保留（可复用）', fs.existsSync(path.join(ws, '.worktrees/backend/slot-1')));
}
{
  // --merge：人显式确认后本地合入目标基线（不推送），再释放槽位（B 方案，2026-11-17）
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  kit.worktree = { autoClose: false };
  fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify(kit, null, 2) + '\n');
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  await ensureTaskWorkspaces(ws, kit, 'task-m1'); // 主树
  await ensureTaskWorkspaces(ws, kit, 'task-m2'); // slot-1
  // slot 分支上开发出未合入提交
  fake(ws, '.worktrees/backend/slot-1/feat.txt', 'm2-work');
  git('add .', path.join(ws, '.worktrees/backend/slot-1'));
  git('commit -m m2', path.join(ws, '.worktrees/backend/slot-1'));
  fake(ws, '.harness/deliverables/task-m2/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-m2/test-report.md', '# t\n\n## 结论\nPASS\n');
  // --merge：归档时本地合入基线（不推送）；工作树由 --finish 解绑
  const a1 = await run('hk-archive', 'task-m2 --merge', ws);
  ok('--merge 本地合入基线（不推送）', a1.kind === 'success' && a1.text.includes('已本地合入') && a1.text.includes('未推送'));
  ok('目标基线 dev 已含合入内容（本地）', fs.existsSync(path.join(repo, 'feat.txt')));
  const a2 = await run('hk-archive', 'task-m2 --finish', ws);
  ok('--finish 收尾：解绑槽位并清记录', a2.kind === 'success' && !readWorkspaces(ws).tasks['task-m2']);
  // 冲突场景：dev 与任务分支改同一文件 → 中止回滚，不污染基线
  const ws2 = mkws();
  cleanups.push(ws2);
  const repo2 = path.join(ws2, 'services/backend');
  fs.mkdirSync(repo2, { recursive: true });
  git('init -b dev', repo2);
  fake(ws2, 'services/backend/same.txt', 'base');
  git('add .', repo2);
  git('commit -m init', repo2);
  await run('hk-init', '', ws2);
  const kit2 = JSON.parse(fs.readFileSync(path.join(ws2, '.harness/kit.json'), 'utf8'));
  kit2.worktree = { autoClose: false };
  fs.writeFileSync(path.join(ws2, '.harness/kit.json'), JSON.stringify(kit2, null, 2) + '\n');
  await ensureTaskWorkspaces(ws2, kit2, 'task-c1');
  await ensureTaskWorkspaces(ws2, kit2, 'task-c2');
  fake(ws2, '.worktrees/backend/slot-1/same.txt', 'from-task');
  git('add .', path.join(ws2, '.worktrees/backend/slot-1'));
  git('commit -m task-change', path.join(ws2, '.worktrees/backend/slot-1'));
  fake(ws2, 'services/backend/same.txt', 'from-dev');
  git('add .', repo2);
  git('commit -m dev-change', repo2);
  fake(ws2, '.harness/deliverables/task-c2/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws2, '.harness/deliverables/task-c2/test-report.md', '# t\n\n## 结论\nPASS\n');
  const c2 = await run('hk-archive', 'task-c2 --merge', ws2);
  ok('冲突 → 归档前置失败并报冲突文件', c2.kind === 'error' && c2.text.includes('same.txt') && (c2.text.includes('归档被') || c2.text.includes('合并冲突')));
  const c2abort = await run('hk-archive', 'task-c2 --abort', ws2);
  ok('残留收尾冲突也可中止清理', c2abort.kind === 'success');
  ok('冲突后基线未污染（dev 保持原提交）', git('log --oneline -1', repo2).includes('dev-change') && fs.readFileSync(path.join(repo2, 'same.txt'), 'utf8').trim() === 'from-dev');
  ok('冲突后槽位仍保留', !!readWorkspaces(ws2).tasks['task-c2']);
}

section('归档冲突：add/add 建议与手动恢复');
{
  // 同类真实场景：两边都新增同一文件；任务侧只是基线编译补丁。
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskArchiveConflict } = await import(path.join(bundleRoot, 'kernel/archive-conflict.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kitPath = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
  kit.worktree = { integration: 'push', targetSync: 'off' };
  fs.writeFileSync(kitPath, JSON.stringify(kit, null, 2) + '\n');
  // 任务分支先从“还没有该文件”的 feat_phm 切出
  git('branch feat_phm', repo);
  fake(ws, '.harness/deliverables/task-r/analysis-base.json', JSON.stringify({ backend: 'feat_phm' }));
  await ensureTaskWorkspaces(ws, kit, 'task-r');
  // 任务侧新增该文件，提交说明是基线编译修复
  fake(ws, 'services/backend/Type.java', 'public enum Type { A; public static Type of(String code){ return null; } }\n');
  git('add .', repo);
  git('commit -m "feat: task" -m "补齐基线缺失的 Type 枚举（基线编译失败）"', repo);
  // 目标分支随后也补同一文件（真实 case 的 b1c0d34 形态）；用临时工作树避免切走任务分支
  const targetWt = path.join(ws, '.worktrees/backend/_target-seed');
  git(`worktree add "${targetWt}" feat_phm`, repo);
  fs.writeFileSync(path.join(targetWt, 'Type.java'), 'public enum Type { A; public static String labelOrCode(){ return ""; } }\n');
  git('add .', targetWt);
  git('commit -m "缺失文件提交"', targetWt);
  git(`worktree remove "${targetWt}"`, repo);
  fake(ws, '.harness/deliverables/task-r/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-r/test-report.md', '# t\n\n## 结论\nPASS\n');
  const conflict = await run('hk-archive', 'task-r --merge', ws);
  const held = readTaskArchiveConflict(ws, 'task-r');
  ok('add/add 冲突被识别并保留现场', conflict.kind === 'error' && !!held);
  ok('基线编译补丁给出保留目标版本建议', conflict.text.includes('建议：保留目标版本'));
  ok('决策提供按建议继续选项', conflict.text.includes('--resolve recommended'));
  const resolved = await run('hk-archive', 'task-r --resolve recommended', ws);
  ok('按建议继续后归档成功', resolved.kind === 'success' && !readTaskArchiveConflict(ws, 'task-r'));
  const finR = await run('hk-archive', 'task-r --finish', ws);
  ok('按建议继续后 finish 完成收尾', finR.kind === 'success');
  ok('按建议继续后目标文件仍是目标版本', fs.readFileSync(path.join(repo, 'Type.java'), 'utf8').includes('labelOrCode'));
  ok('按建议继续后目标分支有合并提交', git('log --oneline -1', repo).includes('harness: 合入'));
  ok('按建议继续后槽位释放、分支保留', !readWorkspaces(ws).tasks['task-r']
    && git('branch --list feat/harness-task-r', repo).includes('feat/harness-task-r'));
}
{
  // --abort 清理现场；--resolve ours 一键保留目标版本并继续
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskArchiveConflict } = await import(path.join(bundleRoot, 'kernel/archive-conflict.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/same.txt', 'base');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kitPath = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
  kit.worktree = { integration: 'push', targetSync: 'off' };
  fs.writeFileSync(kitPath, JSON.stringify(kit, null, 2) + '\n');
  await ensureTaskWorkspaces(ws, kit, 'task-o1');
  await ensureTaskWorkspaces(ws, kit, 'task-o2');
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/same.txt', 'from-task');
  git('add .', slot);
  git('commit -m task-change', slot);
  fake(ws, 'services/backend/same.txt', 'from-dev');
  git('add .', repo);
  git('commit -m dev-change', repo);
  fake(ws, '.harness/deliverables/task-o2/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-o2/test-report.md', '# t\n\n## 结论\nPASS\n');
  const c = await run('hk-archive', 'task-o2 --merge', ws);
  ok('冲突决策：保留现场并给出恢复命令', c.kind === 'error' && c.text.includes('--resolve') && c.text.includes('--abort'));
  const held = readTaskArchiveConflict(ws, 'task-o2');
  ok('冲突决策：状态文件含冲突文件与建议字段', !!held && held.repos[0].files[0].path === 'same.txt' && 'recommendation' in held.repos[0].files[0]);
  const aborted = await run('hk-archive', 'task-o2 --abort', ws);
  ok('--abort：清理现场且目标不变', aborted.kind === 'success' && !readTaskArchiveConflict(ws, 'task-o2') && git('log --oneline -1', repo).includes('dev-change') && fs.readFileSync(path.join(repo, 'same.txt'), 'utf8').trim() === 'from-dev');
  const c2 = await run('hk-archive', 'task-o2 --merge', ws);
  ok('--abort 后可重新进入冲突处理', c2.kind === 'error' && !!readTaskArchiveConflict(ws, 'task-o2'));
  const resolved = await run('hk-archive', 'task-o2 --resolve ours', ws);
  ok('--resolve ours：保留目标版本并继续归档', resolved.kind === 'success' && !readTaskArchiveConflict(ws, 'task-o2'));
  ok('--resolve ours：目标文件为目标版本', fs.readFileSync(path.join(repo, 'same.txt'), 'utf8').trim() === 'from-dev');
  ok('--resolve ours：目标分支有合并提交', git('log --oneline -1', repo).includes('harness: 合入'));
  const finO = await run('hk-archive', 'task-o2 --finish', ws);
  ok('--resolve ours：finish 后槽位释放', finO.kind === 'success' && !readWorkspaces(ws).tasks['task-o2']);
}

{
  // 手动解决：保留现场 → 编辑 → --continue 校验并继续归档
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const { readTaskArchiveConflict } = await import(path.join(bundleRoot, 'kernel/archive-conflict.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/same.txt', 'base');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kitPath = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
  kit.worktree = { integration: 'push', targetSync: 'off' };
  fs.writeFileSync(kitPath, JSON.stringify(kit, null, 2) + '\n');
  await ensureTaskWorkspaces(ws, kit, 'task-m1');
  await ensureTaskWorkspaces(ws, kit, 'task-m2');
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/same.txt', 'from-task');
  git('add .', slot);
  git('commit -m task-change', slot);
  fake(ws, 'services/backend/same.txt', 'from-dev');
  git('add .', repo);
  git('commit -m dev-change', repo);
  fake(ws, '.harness/deliverables/task-m2/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-m2/test-report.md', '# t\n\n## 结论\nPASS\n');
  const conflict = await run('hk-archive', 'task-m2 --merge', ws);
  ok('手动场景：冲突先保留现场', conflict.kind === 'error' && !!readTaskArchiveConflict(ws, 'task-m2'));
  const manual = await run('hk-archive', 'task-m2 --resolve manual', ws);
  ok('手动场景：--resolve manual 返回继续/中止选项', manual.kind === 'error' && manual.text.includes('--continue') && manual.text.includes('--abort'));
  const held = readTaskArchiveConflict(ws, 'task-m2');
  const worktree = held.repos[0].worktree;
  fs.writeFileSync(path.join(worktree, 'same.txt'), 'from-dev + from-task\n');
  const continued = await run('hk-archive', 'task-m2 --continue', ws);
  ok('手动场景：--continue 提交合并并继续归档', continued.kind === 'success' && !readTaskArchiveConflict(ws, 'task-m2'));
  ok('手动场景：目标分支包含人工解决内容', fs.readFileSync(path.join(repo, 'same.txt'), 'utf8').includes('from-dev + from-task'));
  const finM = await run('hk-archive', 'task-m2 --finish', ws);
  ok('手动场景：finish 后槽位释放', finM.kind === 'success' && !readWorkspaces(ws).tasks['task-m2']);
}
// ---------------------------------------------------------------- 零人工收尾（0.2.0）
section('零人工收尾：目标快进、重复收尾、失败前置、dry-run/--no-merge');
{
  // 远端目标落后 + autoClose：一条归档命令完成快进、合入、释放，且不推送
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const remote = mkws();
  cleanups.push(remote);
  const bare = path.join(remote, 'r.git');
  git('init -q --bare r.git', remote);
  git('init -q -b dev seed', remote);
  const seed = path.join(remote, 'seed');
  fake(remote, 'seed/app.txt', 'v1');
  git('add -A && git commit -qm init', seed);
  git(`remote add origin ${bare}`, seed);
  git('push -q -u origin dev', seed);
  git('symbolic-ref HEAD refs/heads/dev', bare);

  const ws = mkws();
  cleanups.push(ws);
  fs.mkdirSync(path.join(ws, 'services'), { recursive: true });
  git(`clone -q ${bare} services/backend`, ws);
  await run('hk-init', '', ws);
  const repo = path.join(ws, 'services/backend');
  const kitPath = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
  kit.worktree = { integration: 'push', targetSync: 'safe' };
  fs.writeFileSync(kitPath, JSON.stringify(kit, null, 2) + '\n');

  await ensureTaskWorkspaces(ws, kit, 'task-a');
  await ensureTaskWorkspaces(ws, kit, 'task-b');
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/work.txt', 'task-work');
  git('add .', slot);
  git('commit -m task-work', slot);
  fake(ws, '.harness/deliverables/task-b/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-b/test-report.md', '# t\n\n## 结论\nPASS\n');

  // 远端前进一个提交，本地 dev 仍停在旧提交
  git('checkout dev', seed);
  fake(remote, 'seed/remote.txt', 'remote');
  git('add -A && git commit -qm remote && git push -q origin dev', seed);
  const remoteBefore = git('rev-list --count refs/heads/dev', bare).trim();

  const dry = await run('hk-archive', 'task-b --merge --dry-run', ws);
  ok('dry-run 只出预演，不归档不合入', dry.kind === 'success' && dry.text.includes('预演') && fs.existsSync(path.join(ws, '.harness/deliverables/task-b/proposal.md')) && !!readWorkspaces(ws).tasks['task-b']);

  const r = await run('hk-archive', 'task-b --merge', ws);
  ok('autoClose 自动快进目标并本地合入', r.kind === 'success' && r.text.includes('已快进') && r.text.includes('已本地合入'));
  ok('归档不再自动释放槽位、本地分支保留', !!readWorkspaces(ws).tasks['task-b'] && git('branch --list feat/harness-task-b', repo).includes('feat/harness-task-b'));
  ok('autoClose 不推送远端', git('rev-list --count refs/heads/dev', bare).trim() === remoteBefore);
  ok('本地 dev 同时含远端提交与任务提交', git('show dev:remote.txt', repo).trim() === 'remote' && git('show dev:work.txt', repo).trim() === 'task-work');
  const finB = await run('hk-archive', 'task-b --finish', ws);
  ok('--finish 释放槽位（本地分支保留）', finB.kind === 'success' && !readWorkspaces(ws).tasks['task-b']
    && git('branch --list feat/harness-task-b', repo).includes('feat/harness-task-b'));

  // 本地 dev 现在领先 origin（未推送的收尾提交）；远端再次前进 → 下一次收尾必须仍可自动进行
  const cAssign = await ensureTaskWorkspaces(ws, kit, 'task-c');
  ok('finish 后 slot-1 可复用', cAssign.assigned[0]?.placement === 'slot-1');
  const slot2 = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/work2.txt', 'task-work-2');
  git('add .', slot2);
  git('commit -m task-work-2', slot2);
  fake(ws, '.harness/deliverables/task-c/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-c/test-report.md', '# t\n\n## 结论\nPASS\n');
  git('checkout dev', seed);
  fake(remote, 'seed/remote2.txt', 'remote-2');
  git('add -A && git commit -qm remote-2 && git push -q origin dev', seed);
  const remote2Before = git('rev-list --count refs/heads/dev', bare).trim();
  const r2 = await run('hk-archive', 'task-c --merge', ws);
  ok('本地领先 + 远端再前进仍可 safe 收尾', r2.kind === 'success' && r2.text.includes('已并入 origin') && r2.text.includes('已本地合入'));
  ok('重复收尾仍不推送远端', git('rev-list --count refs/heads/dev', bare).trim() === remote2Before);
  ok('重复收尾保留两轮远端提交与任务提交', git('show dev:remote2.txt', repo).trim() === 'remote-2' && git('show dev:work2.txt', repo).trim() === 'task-work-2');
  await run('hk-archive', 'task-c --finish', ws);
}
{
  // 冲突：归档前置失败，任务保持活跃、文档仍在；--no-merge 可退化为只归档
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/same.txt', 'base');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kitPath = path.join(ws, '.harness/kit.json');
  const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
  kit.worktree = { integration: 'push', targetSync: 'safe' };
  fs.writeFileSync(kitPath, JSON.stringify(kit, null, 2) + '\n');
  await ensureTaskWorkspaces(ws, kit, 'task-a');
  await ensureTaskWorkspaces(ws, kit, 'task-b');
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/same.txt', 'from-task');
  git('add .', slot);
  git('commit -m task-change', slot);
  // 在 dev 上制造冲突提交（ensureTaskWorkspaces 只登记主树，不会替任务切分支，当前仍在 dev）
  fake(ws, 'services/backend/same.txt', 'from-dev');
  git('add .', repo);
  git('commit -m dev-change', repo);
  fake(ws, '.harness/deliverables/task-b/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-b/test-report.md', '# t\n\n## 结论\nPASS\n');
  const c = await run('hk-archive', 'task-b --merge', ws);
  ok('冲突 → 归档前置失败并报冲突文件', c.kind === 'error' && c.text.includes('same.txt') && (c.text.includes('归档被') || c.text.includes('归档未执行')));
  ok('冲突后任务仍活跃、文档未归档', fs.existsSync(path.join(ws, '.harness/deliverables/task-b/proposal.md')) && !!readWorkspaces(ws).tasks['task-b']);
  const nm = await run('hk-archive', 'task-b --no-merge', ws);
  ok('--no-merge 只归档文档并保留 stale 槽位', nm.kind === 'success' && nm.text.includes('已归档') && !fs.existsSync(path.join(ws, '.harness/deliverables/task-b')) && !!readWorkspaces(ws).tasks['task-b']);
}
// ---------------------------------------------------------------- push 模式（0.4 默认）
section('归档：push 模式推任务分支（默认）');
{
  const { ensureTaskWorkspaces, readWorkspaces, resolveIntegration, guessMrUrl } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  // 模式解析与迁移：autoClose 不再有约束力，显式关过的人按 off 处理
  ok('集成模式默认 push', resolveIntegration({}) === 'push' && resolveIntegration({ worktree: { autoClose: true } }) === 'push');
  ok('老配置 autoClose:false 迁移为 off（不替人推送）', resolveIntegration({ worktree: { autoClose: false } }) === 'off');
  ok('旧 local 已移除 → 按 push 处理', resolveIntegration({ worktree: { integration: 'push', autoClose: true } }) === 'push');
  // MR 链接兜底
  ok('github 远端拼 compare 链接', guessMrUrl('git@github.com:o/r.git', 'dev', 'feat/x') === 'https://github.com/o/r/compare/dev...feat/x?expand=1');
  ok('自建 git 服务（scp 形态）拼 compare 链接', guessMrUrl('git@192.168.1.5:g/r.git', 'dev', 'feat/x') === 'https://192.168.1.5/g/r/compare/dev...feat/x');
  ok('https + 端口的远端也能拼', guessMrUrl('http://192.168.1.5:3000/g/r.git', 'dev', 'feat/x') === 'https://192.168.1.5/g/r/compare/dev...feat/x');
  ok('无远端可表达的形态不编链接', guessMrUrl('/srv/git/r.git', 'dev', 'feat/x') === null && guessMrUrl('file:///srv/r.git', 'dev', 'feat/x') === null);

  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'r.git');
  git('init -q --bare r.git', tmp);
  git('init -q -b dev seed', tmp);
  const seed = path.join(tmp, 'seed');
  fake(tmp, 'seed/app.txt', 'v1');
  git('add -A && git commit -qm init', seed);
  git(`remote add origin ${bare}`, seed);
  git('push -q -u origin dev', seed);
  git('symbolic-ref HEAD refs/heads/dev', bare);

  const ws = mkws();
  cleanups.push(ws);
  fs.mkdirSync(path.join(ws, 'services'), { recursive: true });
  git(`clone -q ${bare} services/backend`, ws);
  await run('hk-init', '', ws);
  const repo = path.join(ws, 'services/backend');
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  ok('hk-init 默认写 integration=push', kit.worktree?.integration === 'push');
  await ensureTaskWorkspaces(ws, kit, 'task-p1', { forceSlot: true });
  const slot = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/feat.txt', 'work');
  git('add .', slot);
  git('commit -m task-work', slot);
  fake(ws, '.harness/deliverables/task-p1/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-p1/test-report.md', '# t\n\n## 结论\nPASS\n');
  const r = await run('hk-archive', 'task-p1', ws);
  ok('默认 push：归档成功并提示已推送', r.kind === 'success' && r.text.includes('已推送') && r.text.includes('feat/harness-task-p1'));
  ok('默认 push：远端有任务分支', git('branch --list feat/harness-task-p1', bare).trim() !== '');
  ok('默认 push：本地基线没被合入', !git('log --oneline dev', repo).includes('task-work'));
  ok('默认 push：本地任务分支保留', git('branch --list feat/harness-task-p1', repo).trim() !== '');
  const finP = await run('hk-archive', 'task-p1 --finish', ws);
  ok('--finish 后台账释放、本地分支保留', finP.kind === 'success' && !readWorkspaces(ws).tasks['task-p1']
    && git('branch --list feat/harness-task-p1', repo).trim() !== '');
  ok('默认 push：文档照常归档', !fs.existsSync(path.join(ws, '.harness/deliverables/task-p1')) && fs.existsSync(path.join(ws, '.harness/deliverables/_archive/task-p1/proposal.md')));
}
{
  // 推送失败 → 中止归档（任务保持活跃、文档不归档）
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const tmp = mkws();
  cleanups.push(tmp);
  git('init -q --bare r.git', tmp);
  git('init -q -b dev seed', tmp);
  const seed = path.join(tmp, 'seed');
  fake(tmp, 'seed/app.txt', 'v1');
  git('add -A && git commit -qm init', seed);
  const bare = path.join(tmp, 'r.git');
  git(`remote add origin ${bare}`, seed);
  git('push -q -u origin dev', seed);
  const ws = mkws();
  cleanups.push(ws);
  fs.mkdirSync(path.join(ws, 'services'), { recursive: true });
  git(`clone -q ${bare} services/backend`, ws);
  await run('hk-init', '', ws);
  const repo = path.join(ws, 'services/backend');
  git('remote set-url origin /nonexistent/hk-missing.git', repo);
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  await ensureTaskWorkspaces(ws, kit, 'task-p2', { forceSlot: true });
  const slot2 = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/feat.txt', 'work');
  git('add .', slot2);
  git('commit -m task-work', slot2);
  fake(ws, '.harness/deliverables/task-p2/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-p2/test-report.md', '# t\n\n## 结论\nPASS\n');
  const r = await run('hk-archive', 'task-p2', ws);
  ok('推送失败 → 中止归档并保持任务活跃', r.kind === 'error' && r.text.includes('推送失败') && fs.existsSync(path.join(ws, '.harness/deliverables/task-p2/proposal.md')) && !!readWorkspaces(ws).tasks['task-p2']);
}
{
  // 无 origin 的仓：退回本地合入，不阻断归档
  const { ensureTaskWorkspaces, readWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/app.txt', 'v1');
  git('add .', repo);
  git('commit -m init', repo);
  await run('hk-init', '', ws);
  const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  await ensureTaskWorkspaces(ws, kit, 'task-p3', { forceSlot: true });
  const slot3 = path.join(ws, '.worktrees/backend/slot-1');
  fake(ws, '.worktrees/backend/slot-1/feat.txt', 'work');
  git('add .', slot3);
  git('commit -m task-work', slot3);
  fake(ws, '.harness/deliverables/task-p3/proposal.md', '# p\n\n审批 1：通过\n');
  fake(ws, '.harness/deliverables/task-p3/test-report.md', '# t\n\n## 结论\nPASS\n');
  const r = await run('hk-archive', 'task-p3', ws);
  ok('无远端仓退回本地合入', r.kind === 'success' && r.text.includes('已本地合入') && !!readWorkspaces(ws).tasks['task-p3']);
  ok('无远端仓合并进基线', fs.existsSync(path.join(repo, 'feat.txt')));
  const finP3 = await run('hk-archive', 'task-p3 --finish', ws);
  ok('无远端仓 finish 后解绑、分支保留', finP3.kind === 'success' && !readWorkspaces(ws).tasks['task-p3']
    && git('branch --list feat/harness-task-p3', repo).includes('feat/harness-task-p3'));
}

// ---------------------------------------------------------------- 分析/开发基点（fetch 基线）
section('分析/开发基点：propose/apply 先 fetch 基线分支');
{
  const { refreshBaseRef, ensureBaselineMirrors, ensureTaskWorkspaces } = await import(path.join(bundleRoot, 'kernel/worktree.js'));
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'r.git');
  git('init -q --bare r.git', tmp);
  git('init -q -b dev seed', tmp);
  const seed = path.join(tmp, 'seed');
  fake(tmp, 'seed/app.txt', 'v1');
  git('add -A && git commit -qm init', seed);
  git(`remote add origin ${bare}`, seed);
  git('push -q -u origin dev', seed);
  git('symbolic-ref HEAD refs/heads/dev', bare);

  const ws = mkws();
  cleanups.push(ws);
  fs.mkdirSync(path.join(ws, 'services'), { recursive: true });
  git(`clone -q ${bare} services/backend`, ws);
  const repo = path.join(ws, 'services/backend');
  const kit = { sources: [{ name: 'backend', path: 'services/backend', branch: 'dev' }] };
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: kit.sources }));

  // 远端前进，本地 dev 不动
  fake(tmp, 'seed/remote.txt', 'remote-1');
  git('add -A && git commit -qm remote-1 && git push -q origin dev', seed);
  const r = await refreshBaseRef(repo, 'dev');
  ok('本地落后 → 基点用 origin/dev', r.ref === 'origin/dev' && r.ok === true && r.fetched === true);
  ok('fetch 不改本地分支（本地 dev 仍落后）', git('rev-parse --short dev', repo).trim() !== git('rev-parse --short origin/dev', repo).trim());

  // 分析镜像跟随 origin/dev
  const mirrors = await ensureBaselineMirrors(ws, kit);
  const m = mirrors.mirrors.find((x) => x.source === 'backend');
  ok('分析镜像跟随 origin/dev（不看本地落后基线）',
    !!m && m.base === 'origin/dev' && git('rev-parse HEAD', path.join(ws, '.worktrees/backend/_baseline')) === git('rev-parse origin/dev', repo));
  ok('镜像记录 fetch 时刻', typeof m.fetchedAt === 'string' && /^\d\d:\d\d$/.test(m.fetchedAt));

  // 任务分支从 origin/dev 分出（slot 模式，含远端新提交）
  await ensureTaskWorkspaces(ws, kit, 'task-b1', { forceSlot: true });
  ok('slot 任务分支从 origin/dev 分出（含远端新提交）', fs.existsSync(path.join(ws, '.worktrees/backend/slot-1/remote.txt')));

  // C：propose 输出摊开分析基点与 fetch 时刻
  fake(ws, '.harness/deliverables/task-c1/proposal.md', '# 提案\n\n> **状态**：approved\n\n> Profile：standard\n');
  const p = await run('hk-propose', 'task-c1', ws, []);
  ok('propose 输出带分析基线与 fetch 时刻', p.kind === 'success' && p.text.includes('分析基线') && p.text.includes('origin/dev') && p.text.includes('fetch 于'));

  // 本地领先 → 用本地，不丢未推送提交
  fake(ws, 'services/backend/local-only.txt', 'local');
  git('add .', repo);
  git('commit -m local-only', repo);
  const r2 = await refreshBaseRef(repo, 'dev');
  ok('本地领先 → 基点用本地 dev', r2.ref === 'dev' && r2.ok === true);

  // fetch 失败 → 降级本地 + 告警，不阻断
  git('remote set-url origin /nonexistent/hk-missing.git', repo);
  const r3 = await refreshBaseRef(repo, 'dev');
  ok('fetch 失败降级本地并告警', r3.ok === false && r3.ref === 'dev' && r3.note.includes('拉取 origin/dev 失败'));
  const wt = await ensureTaskWorkspaces(ws, kit, 'task-b2', { forceSlot: true });
  ok('fetch 失败不阻断工作区分配', wt.refused.length === 0 && wt.assigned.length === 1 && wt.notes.some((n) => n.includes('拉取')));

  // 无远端：不 fetch、不告警
  const ws2 = mkws();
  cleanups.push(ws2);
  const repo2 = path.join(ws2, 'services/backend');
  fs.mkdirSync(repo2, { recursive: true });
  git('init -b dev', repo2);
  fake(ws2, 'services/backend/app.txt', 'v1');
  git('add .', repo2);
  git('commit -m init', repo2);
  const r4 = await refreshBaseRef(repo2, 'dev');
  ok('无远端仓不 fetch、不告警', r4.ref === 'dev' && r4.fetched === false && !r4.note);
}

// ---------------------------------------------------------------- hk-sync
section('hk-sync 资产同步');
{
  // 归档 vs 暂停：本地已归档、远端把 proposal 改为 paused.md → 自动保留归档并合并看板。
  const { syncAssets } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  const seedTask = path.join(seed, 'deliverables/t');
  fs.mkdirSync(seedTask, { recursive: true });
  fs.writeFileSync(path.join(seedTask, 'proposal.md'), '# 提案：t\n\n> 状态：draft\n');
  fs.writeFileSync(path.join(seed, 'tasks.md'), '');
  fs.mkdirSync(path.join(seed, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'tasks/board.md'), '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t | IN_PROGRESS | standard | — | — | 2026-11-25 10:00 | — |\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  // 远端：暂停任务
  fs.renameSync(path.join(other, 'deliverables/t/proposal.md'), path.join(other, 'deliverables/t/proposal.paused.md'));
  fs.appendFileSync(path.join(other, 'tasks/board.md'), '');
  const remoteBoard = path.join(other, 'tasks/board.md');
  fs.writeFileSync(remoteBoard, fs.readFileSync(remoteBoard, 'utf8').replace('| t | IN_PROGRESS | standard | — | — | 2026-11-25 10:00 | — |', '| t | PENDING | — | — | — | 2026-11-25 11:09 | 已临时搁置 |'));
  git('add -A && git commit -qm pause && git push -q origin main', other);
  // 本地：归档任务
  const local = path.join(ws, '.harness');
  fs.mkdirSync(path.join(local, 'deliverables/_archive/t'), { recursive: true });
  const proposal = fs.readFileSync(path.join(local, 'deliverables/t/proposal.md'), 'utf8');
  fs.writeFileSync(path.join(local, 'deliverables/_archive/t/proposal.md'), proposal.replace('状态：draft', '状态：approved').replace('# 提案：t', '---\n\n## R0（2026-11-26 归档）\n\n# 提案：t'));
  fs.rmSync(path.join(local, 'deliverables/t'), { recursive: true, force: true });
  fs.writeFileSync(path.join(local, 'tasks/board.md'), fs.readFileSync(path.join(local, 'tasks/board.md'), 'utf8').replace('| t | IN_PROGRESS | standard | — | — | 2026-11-25 10:00 | — |', '| t | DONE | standard | 已归档 | — | 2026-11-26 10:21 | 已归档 R0 |'));
  git('add -A && git commit -qm "archive(t): R0"', local);
  const r = await syncAssets(ws, readKitJson(ws));
  ok('归档 vs 暂停：自动合并并推送', r.kind === 'success' && r.text.includes('资产冲突自动合并'));
  ok('归档 vs 暂停：保留归档 proposal', fs.readFileSync(path.join(local, 'deliverables/_archive/t/proposal.md'), 'utf8').includes('## R0（'));
  ok('归档 vs 暂停：删除 paused/source', !fs.existsSync(path.join(local, 'deliverables/t/proposal.paused.md')) && !fs.existsSync(path.join(local, 'deliverables/t/proposal.md')));
  ok('归档 vs 暂停：看板保留 DONE', fs.readFileSync(path.join(local, 'tasks/board.md'), 'utf8').includes('| t | DONE |'));
  ok('归档 vs 暂停：远端已同步归档', git('show main:deliverables/_archive/t/proposal.md', bare).includes('## R0（') && !git('ls-tree -r --name-only main', bare).includes('proposal.paused.md'));
}

{
  // 看板行级三路合并：不同任务取并集；同任务 DONE 优先于 PENDING。
  const { mergeBoardText } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const header = '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n';
  const base = header + '| t1 | IN_PROGRESS | standard | — | — | 2026-11-26 09:00 | — |\n| t2 | DONE | quick | 已归档 | — | 2026-11-25 10:00 | done |\n';
  const ours = header + '| t1 | DONE | standard | 已归档 | — | 2026-11-26 10:21 | 已归档 R0 |\n| t2 | DONE | quick | 已归档 | — | 2026-11-25 10:00 | done |\n';
  const theirs = header + '| t1 | PENDING | — | — | — | 2026-11-25 11:09 | 已临时搁置 |\n| t2 | DONE | quick | 已归档 | — | 2026-11-25 10:00 | done |\n| t3 | DONE | fix-light | 已归档 | dev | 2026-11-25 15:48 | 已归档 R0 |\n';
  const merged = mergeBoardText(base, ours, theirs);
  ok('看板三路合并：同任务 DONE 优先', !!merged && merged.includes('| t1 | DONE |') && !merged.includes('已临时搁置'));
  ok('看板三路合并：不同任务取并集', !!merged && merged.includes('| t2 |') && merged.includes('| t3 |'));
  const ambiguous = mergeBoardText(header + '| t1 | IN_PROGRESS | — | — | — | 2026-11-26 10:00 | — |\n', header + '| t1 | IN_PROGRESS | — | — | — | 2026-11-26 10:00 | A |\n', header + '| t1 | IN_PROGRESS | — | — | — | 2026-11-26 10:00 | B |\n');
  ok('看板三路合并：同状态同时间双改 → 交人工', ambiguous === null);
  const { isMemberBoard, isAppendOnly } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  ok('成员分片识别为看板合并对象', isMemberBoard('tasks/leo/board.md') && !isAppendOnly('tasks/leo/board.md'));
}

// ------------------------------------------------ 看板完整性：密文/二进制/丢行
section('看板完整性：密文、NUL、丢行都能识别');
{
  const { boardProblems, ensureBoardHeader, hasBoardHeader, isEncryptedText, hasNulBytes, scanEncryptedAssets } = await import(path.join(bundleRoot, 'kernel/board-guard.js'));
  const head = '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| a | DONE | — | — | — | 2026-12-11 08:00 | — |\n| b | DONE | — | — | — | 2026-12-11 09:00 | — |\n';
  ok('完整看板无问题', boardProblems(head).length === 0);
  ok('密文看板被识别', isEncryptedText('%TSD-Header-###%\u0000x') && boardProblems('%TSD-Header-###%xx').some((p) => p.includes('加密')));
  ok('NUL 字节被识别', hasNulBytes('a\u0000b'));
  const trunc = '| a | DONE | — | — | — | 2026-12-11 08:00 | — |\n';
  const lost = boardProblems(trunc, { headText: head });
  ok('丢行点名任务', lost.some((p) => p.includes('行数从 2 降到 1')) && lost.some((p) => p.includes('b')));
  ok('无表头单独报', boardProblems(trunc, { headerCheck: true }).some((p) => p.includes('表头')));
  ok('补表头幂等', hasBoardHeader(ensureBoardHeader(trunc)) && boardProblems(ensureBoardHeader(trunc)).length === 0);
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/deliverables/x/bugfix.md', '%TSD-Header-###%\u0000\u0000密文');
  fake(ws, '.harness/tasks/tester/board.md', '# ok\n');
  const enc = scanEncryptedAssets(ws);
  ok('透明加密扫描点名文件', enc.count === 1 && enc.sample[0].includes('deliverables/x/bugfix.md'));
}

section('updateBoard：坏看板不覆盖，空文件/无表头自动补');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/backend/.git/HEAD', 'x');
  await run('hk-init', '', ws);
  await setMember(ws);
  const { updateBoard } = await import(path.join(bundleRoot, 'kernel/commands.js'));
  const boardFile = path.join(ws, '.harness/tasks/tester/board.md');
  fs.mkdirSync(path.dirname(boardFile), { recursive: true });
  fs.writeFileSync(boardFile, '');
  const r1 = updateBoard(ws, 't1', 'PENDING');
  const t1 = fs.readFileSync(boardFile, 'utf8');
  ok('空文件 → 写模板+表头再落行', r1.ok === true && t1.includes('| 任务名 | 状态 | Profile |') && t1.includes('| t1 | PENDING |'));
  const dirty = '%TSD-Header-###%\u0000\u0000garbage';
  fs.writeFileSync(boardFile, dirty);
  const r2 = updateBoard(ws, 't2', 'PENDING');
  ok('密文看板 → 拒绝写入且内容不变', r2.ok === false && /加密|二进制/.test(r2.error) && fs.readFileSync(boardFile, 'utf8') === dirty);
  fs.writeFileSync(boardFile, '| t3 | DONE | — | — | — | 2026-12-11 08:00 | — |\n');
  const r3 = updateBoard(ws, 't3', 'DONE', { hint: '已归档 R0' });
  ok('无表头 → 补表头后写入（不再产出裸行看板）', r3.ok === true && r3.repairedHeader === true && fs.readFileSync(boardFile, 'utf8').includes('| 任务名 | 状态 | Profile |'));
  fake(ws, '.harness/deliverables/y/bugfix.md', '%TSD-Header-###%\u0000\u0000密文');
  const doc = await run('hk-doctor', '', ws);
  ok('体检显示看板完整性与透明加密两行', /看板完整性/.test(doc.text) && /透明加密/.test(doc.text));
  ok('体检点名加密文件', /透明加密：❌/.test(doc.text) && doc.text.includes('deliverables/y/bugfix.md'));
}

section('hk-sync：被截断/加密的看板拦在提交前');
{
  const { syncAssets } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  const fullBoard = '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| a | DONE | — | — | — | 2026-12-11 08:00 | — |\n| b | DONE | — | — | — | 2026-12-11 09:00 | — |\n';
  fs.mkdirSync(path.join(seed, 'tasks/tester'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'tasks/tester/board.md'), fullBoard);
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  fs.writeFileSync(path.join(ws, '.harness/tasks/tester/board.md'), '| a | DONE | — | — | — | 2026-12-11 08:00 | — |\n');
  const r = await syncAssets(ws, readKitJson(ws), {});
  ok('截断看板 → 同步被拦', r.kind === 'error' && /看板完整性预检/.test(r.text) && r.text.includes('行数从 2 降到 1'));
  ok('截断看板 → 未提交未推送', git('log -1 --format=%s', bare).includes('seed') && git('show main:tasks/tester/board.md', bare).includes('| b |'));
}
const { pullAssets, syncAssets, previewSync } = await import(path.join(bundleRoot, 'kernel/sync.js'));
{
  // 未绑定 git → 指引
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  const r1 = await run('hk-sync', '', ws);
  ok('本地模式（无 .git）→ 拒绝并指引绑定', r1.kind === 'error' && r1.text.includes('未绑定 git'));
}
{
  // 有 git 无远端 → 指引 remote add
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '--assets init', ws);
  const r2 = await run('hk-sync', '', ws);
  ok('无远端 → 拒绝并指引 remote add', r2.kind === 'error' && r2.text.includes('remote add'));
}
{
  // 正常同步：本地新文件 + 远端新提交 → 自动提交 + rebase + push
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'tasks/board.md'), '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  // 远端前进：另一客户端追加一行 board
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.appendFileSync(path.join(other, 'tasks/board.md'), '| task-a | PENDING | — | — | — | 2026-11-10 | — |\n');
  git('add -A && git commit -qm remote-row && git push -q origin main', other);
  // 本地变更：新 memory 条目（未提交）
  fake(ws, '.harness/memory/index.md', '# Memory 索引\n');
  const r3 = await run('hk-sync', '', ws);
  git('pull -q origin main', other);
  const boardRemote = fs.readFileSync(path.join(other, 'tasks/board.md'), 'utf8');
  ok('本地未提交变更自动提交 + rebase 远端 + push', r3.kind === 'success' && r3.text.includes('自动提交') && r3.text.includes('push'));
  ok('远端新行与本地新文件合并生效', fs.existsSync(path.join(ws, '.harness/memory/index.md')) && boardRemote.includes('task-a'));
  ok('memory/index.md 已推到远端', fs.existsSync(path.join(other, 'memory/index.md')));
}
{
  // 仅拉取：本地有未提交改动时用 --autostash，不得再直接失败
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'notes.md'), 'line1\nline2\nline3\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'remote.md'), '# 远端新增\n');
  git('add -A && git commit -qm remote-add && git push -q origin main', other);
  fs.writeFileSync(path.join(ws, '.harness/notes.md'), 'line1\nline2\nlocal-edit\n');
  const r = await pullAssets(ws, readKitJson(ws));
  ok('本地未提交变更时拉取成功（autostash）', r.kind === 'success' && r.text.includes('自动暂存并恢复'));
  ok('拉取后远端新文件已落地', fs.existsSync(path.join(ws, '.harness/remote.md')));
  ok('拉取后本地未提交改动仍在', fs.readFileSync(path.join(ws, '.harness/notes.md'), 'utf8').includes('local-edit'));
  ok('拉取后 HEAD 与远端一致', git('rev-parse HEAD', path.join(ws, '.harness')).trim() === git('rev-parse origin/main', path.join(ws, '.harness')).trim());
}
{
  // 提交并同步：只勾选部分文件时，未勾选的脏文件不能让 pull 失败
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'a.md'), 'a-base\n');
  fs.writeFileSync(path.join(seed, 'b.md'), 'b-base\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'c.md'), 'remote\n');
  git('add -A && git commit -qm remote-add && git push -q origin main', other);
  fs.writeFileSync(path.join(ws, '.harness/a.md'), 'a-local\n');
  fs.writeFileSync(path.join(ws, '.harness/b.md'), 'b-local\n');
  const r = await syncAssets(ws, readKitJson(ws), { paths: ['a.md'] });
  ok('部分勾选同步：未勾选脏文件不阻断 pull', r.kind === 'success' && r.text.includes('push'));
  ok('部分勾选同步：只推送勾选文件', git('show main:a.md', bare) === 'a-local\n' && git('show main:b.md', bare) === 'b-base\n');
  ok('部分勾选同步：未勾选改动仍在工作区', fs.readFileSync(path.join(ws, '.harness/b.md'), 'utf8') === 'b-local\n');
}
{
  // 本地已提交、未推送（工作区干净）→ 预览要报告领先数，空勾选也能只推送。
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'memory/index.md'), '# Memory 索引\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  // 本地提交一个归档提交但不推送，工作区保持干净。
  fs.appendFileSync(path.join(ws, '.harness/memory/index.md'), '- 本地条目\n');
  git('add -A && git commit -qm "harness: archive t spec/memory"', path.join(ws, '.harness'));
  const p = await previewSync(ws);
  ok('预览：干净工作区 + 本地领先 → 报告 ahead=1', p.kind === 'success' && p.preview.ahead === 1 && p.preview.behind === 0);
  ok('预览：无待提交文件时提示可直接推送', p.preview.tracked.length === 0 && p.text.includes('可直接推送'));
  const r = await syncAssets(ws, readKitJson(ws), { paths: [] });
  ok('空勾选同步：直接推送已提交的本地提交', r.kind === 'success' && r.text.includes('已 push 到远端'));
  ok('空勾选同步：远端拿到该提交', git('show main:memory/index.md', bare).includes('- 本地条目'));
  ok('空勾选同步：不会额外产生提交', git('rev-list --count HEAD', path.join(ws, '.harness')).trim() === '2');
}
{
  // 空勾选但工作区还有未提交改动 → 拒绝（绝不能悄悄 add -A 全提交）。
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'a.md'), 'a\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  fs.writeFileSync(path.join(ws, '.harness/b.md'), '未勾选\n');
  const r = await syncAssets(ws, readKitJson(ws), { paths: [] });
  ok('空勾选 + 脏文件 → 拒绝并点名文件', r.kind === 'error' && r.text.includes('b.md') && r.text.includes('没有勾选'));
  ok('空勾选 + 脏文件 → 未产生提交', git('rev-list --count HEAD', path.join(ws, '.harness')).trim() === '1');
}
{
  // 仅拉取：本地未提交改动与远端重叠 → 远端更新落地、原改动保底 stash、返回冲突指引
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'shared.md'), 'base\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'shared.md'), 'remote\n');
  git('add -A && git commit -qm remote-edit && git push -q origin main', other);
  fs.writeFileSync(path.join(ws, '.harness/shared.md'), 'local\n');
  const r = await pullAssets(ws, readKitJson(ws));
  ok('重叠冲突 → 返回冲突指引而非误报成功', r.kind === 'error' && r.text.includes('冲突') && r.text.includes('stash'));
  ok('冲突后原改动保存在 autostash', git('stash list', path.join(ws, '.harness')).includes('autostash'));
  ok('冲突后远端更新未被回滚', git('rev-parse HEAD', path.join(ws, '.harness')).trim() === git('rev-parse origin/main', path.join(ws, '.harness')).trim());
}
{
  // 纯追加冲突 → 自动三路合并（双方都 append memory/index.md 不同行）
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'memory/index.md'), '# Memory 索引\n\n（条目一人一文件，此索引只追加）\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.appendFileSync(path.join(other, 'memory/index.md'), '- 远端条目\n');
  git('add -A && git commit -qm remote-append && git push -q origin main', other);
  fs.appendFileSync(path.join(ws, '.harness/memory/index.md'), '- 本地条目\n');
  const r4 = await run('hk-sync', '', ws);
  const mergedLocal = fs.readFileSync(path.join(ws, '.harness/memory/index.md'), 'utf8');
  ok('纯追加冲突自动合并成功', r4.kind === 'success' && r4.text.includes('资产冲突自动合并'));
  ok('合并结果含双方追加行', mergedLocal.includes('- 本地条目') && mergedLocal.includes('- 远端条目'));
  ok('已推送合并结果', fs.readFileSync(path.join(ws, '.harness/memory/index.md'), 'utf8') === git('show main:memory/index.md', bare));
  ok('rebase 已干净收尾（无进行中状态）', !fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')) && !fs.existsSync(path.join(ws, '.harness/.git/rebase-apply')));
}
{
  // 非白名单冲突（非 kit.json）→ 中止回滚 + 转人工
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'specs/spec.md'), 'base\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'specs/spec.md'), 'remote\n');
  git('add -A && git commit -qm remote-change && git push -q origin main', other);
  fs.writeFileSync(path.join(ws, '.harness/specs/spec.md'), 'local\n');
  const headBefore = git('rev-parse HEAD', path.join(ws, '.harness'));
  const r5 = await run('hk-sync', '', ws);
  ok('非白名单冲突 → 报错转人工', r5.kind === 'error' && r5.text.includes('转人工') && r5.text.includes('specs/spec.md'));
  ok('rebase 已中止（无进行中状态）、本地改动保留、远端未被污染', !fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')) && !fs.existsSync(path.join(ws, '.harness/.git/rebase-apply')) && git('show HEAD:specs/spec.md', path.join(ws, '.harness')).trim() === 'local' && git('show main:specs/spec.md', bare).trim() === 'remote' && git('rev-parse HEAD', path.join(ws, '.harness')) !== headBefore);
}
{
  // kit.json 冲突 → 结构合并（本机优先、远端新增键与子工程保留），不让人手工解冲突
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'a', path: 'services/a', branch: 'dev' }], models: {} }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  // 远端：新增子工程 b 与模型 fast
  fs.writeFileSync(path.join(other, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'a', path: 'services/a', branch: 'dev' }, { name: 'b', path: 'services/b', branch: 'dev' }], models: { fast: { provider: 'ds', model: 'flash' } } }));
  git('add -A && git commit -qm remote-kit && git push -q origin main', other);
  // 本机：改 a 的基线分支并加 dev 模型映射（两边改的是不同键）
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'a', path: 'services/a', branch: 'release' }], models: { dev: { provider: 'p', model: 'm' } }, assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const rk = await run('hk-sync', '', ws);
  const mergedText = fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8');
  const mergedKit = JSON.parse(mergedText);
  const srcA = mergedKit.sources.find((x) => x.name === 'a');
  ok('kit.json 冲突自动合并并继续同步', rk.kind === 'success' && rk.text.includes('自动合并') && rk.text.includes('push'));
  ok('kit.json 合并：本机改的键优先', srcA.branch === 'release');
  ok('kit.json 合并：远端新增子工程保留', mergedKit.sources.some((x) => x.name === 'b'));
  ok('kit.json 合并：双方模型映射都在', mergedKit.models.dev?.model === 'm' && mergedKit.models.fast?.model === 'flash');
  ok('kit.json 合并：工作区无冲突标记、rebase 干净收尾', !mergedText.includes('<<<<<<<') && !fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')) && !fs.existsSync(path.join(ws, '.harness/.git/rebase-apply')));
  ok('kit.json 合并结果已推到远端', git('show main:kit.json', bare).includes('"release"') && git('show main:kit.json', bare).includes('"fast"'));
}
{
  // kit.json 工作区被删 → 拒绝同步（不把删除提交/推走），并给 git 恢复命令
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fs.rmSync(path.join(ws, '.harness/kit.json'));
  const remoteBefore = git('rev-parse HEAD', bare).trim();
  const rDel = await run('hk-sync', '', ws);
  ok('kit.json 丢失 → 拒绝同步并给 git 恢复命令', rDel.kind === 'error' && rDel.text.includes('git checkout HEAD -- kit.json'));
  ok('kit.json 丢失被拦时远端未新增提交', git('rev-parse HEAD', bare).trim() === remoteBefore);
  const rDirect = await syncAssets(ws, {});
  ok('syncAssets 自身也拦住 kit.json 缺失', rDirect.kind === 'error' && rDirect.text.includes('被删掉'));
}
{
  // kit.json 删除已暂存（文件还在）→ 拒绝提交
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  git('rm --cached kit.json', path.join(ws, '.harness'));
  const rStage = await run('hk-sync', '', ws);
  ok('kit.json 删除已暂存 → 拒绝同步并提示恢复', rStage.kind === 'error' && rStage.text.includes('已暂存') && rStage.text.includes('git checkout HEAD -- kit.json'));
  ok('暂存的删除未被提交', git('show HEAD:kit.json', path.join(ws, '.harness')).includes('"version"'));
}
{
  // 归档资产提交同样的守卫：不把 kit.json 的删除收进归档提交
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  fake(ws, '.harness/deliverables/t9/bugfix.md', '# 修\n\n裁决：轻量\n');
  fake(ws, '.harness/tasks/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t9 | IN_PROGRESS | — | — | — | 2026-11-10 | — |\n');
  git('rm --cached kit.json', path.join(ws, '.harness'));
  const rArch = await run('hk-archive', 't9', ws);
  ok('kit.json 删除已暂存时归档提交被拦下', rArch.kind === 'success' && rArch.text.includes('归档资产本地提交失败') && rArch.text.includes('kit.json'));
  ok('归档没有提交 kit.json 的删除', git('show HEAD:kit.json', path.join(ws, '.harness')).includes('"version"') && !git('log -1 --name-status', path.join(ws, '.harness')).includes('D\tkit.json'));
}
{
  // 面板「拉取」：kit.json 单独冲突 → 结构合并并收尾 autostash
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'b' }] }));
  git('add -A && git commit -qm remote-kit && git push -q origin main', other);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], models: { dev: { provider: 'p', model: 'm' } } }));
  const rPull = await pullAssets(ws, readKitJson(ws));
  const pulledKit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
  ok('拉取时的 kit.json 冲突自动合并', rPull.kind === 'success' && rPull.text.includes('自动合并'));
  ok('拉取合并保留双方内容且无冲突标记', pulledKit.models.dev?.model === 'm' && pulledKit.sources.some((x) => x.name === 'b') && !fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8').includes('<<<<<<<'));
  ok('拉取合并后 autostash 已清理', !git('stash list', path.join(ws, '.harness')).includes('autostash'));
}
{
  // 面板「拉取」：纯追加文件（tasks/claims.json）两边各追加 → 行级并集合并，不再转人工
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'tasks/claims.json'), '{"task":"base","by":"t","ts":"2026-12-01T00:00:00Z"}\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.appendFileSync(path.join(other, 'tasks/claims.json'), '{"task":"remote","by":"r","ts":"2026-12-03T01:00:00Z"}\n');
  git('add -A && git commit -qm remote-claim && git push -q origin main', other);
  fs.appendFileSync(path.join(ws, '.harness/tasks/claims.json'), '{"task":"local","by":"l","ts":"2026-12-03T02:00:00Z"}\n');
  const r = await pullAssets(ws, readKitJson(ws));
  const text = fs.readFileSync(path.join(ws, '.harness/tasks/claims.json'), 'utf8');
  ok('拉取：claims.json 纯追加冲突自动合并', r.kind === 'success' && r.text.includes('自动合并') && r.text.includes('claims.json'));
  ok('拉取合并含双方行且无冲突标记', text.includes('"local"') && text.includes('"remote"') && text.includes('"base"') && !text.includes('<<<<<<<'));
  ok('拉取合并后无 autostash 残留', !git('stash list', path.join(ws, '.harness')).includes('autostash'));
  ok('拉取合并不插空行（JSONL 一行一条）', text.split('\n').filter((l) => l.trim()).length === 3 && !/\n\n/.test(text));
}
{
  // 三路并集：空行只做分隔、不随合并增长；JSONL 一律不留空行（2026-12-09 claims 空行堆积）
  const { mergeAppendText } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const base = '{"task":"a"}\n{"task":"b"}\n';
  const merged = mergeAppendText(base, `${base}{"task":"c"}\n`, `${base}{"task":"d"}\n`);
  ok('并集合并不插空行', merged === '{"task":"a"}\n{"task":"b"}\n{"task":"c"}\n{"task":"d"}\n');
  const blanky = '{"task":"a"}\n\n\n{"task":"b"}\n\n';
  ok('已有空行被收敛（json 直接清空行）', mergeAppendText('', blanky, '', { dropBlanks: true }) === '{"task":"a"}\n{"task":"b"}\n');
  const md = '## hot\n\n| a |\n';
  const mdMerged = mergeAppendText(md, `${md}| r1 |\n`, `${md}| r2 |\n`);
  ok('Markdown 索引保留段落空行但不增长', mdMerged === '## hot\n\n| a |\n| r1 |\n| r2 |\n');
  ok('残留冲突标记行不算内容', mergeAppendText('', '<<<<<<< Updated upstream\n{"task":"x"}\n=======\n{"task":"y"}\n>>>>>>> Stashed changes\n', '', { dropBlanks: true }) === '{"task":"x"}\n{"task":"y"}\n');
}
{
  // 冲突标记已被暂存：claims.json 自动修好再提交；其他文件一律拒绝提交（2026-12-09 标记进历史）
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'tasks/claims.json'), '{"task":"base","by":"t","ts":"2026-12-01T00:00:00Z"}\n');
  fs.mkdirSync(path.join(seed, 'deliverables'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'deliverables/handoff.md'), '# handoff\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  const hd = path.join(ws, '.harness');
  git('config user.email t@t && git config user.name t', hd);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));

  fs.writeFileSync(path.join(hd, 'tasks/claims.json'),
    '{"task":"base","by":"t","ts":"2026-12-01T00:00:00Z"}\n<<<<<<< Updated upstream\n{"task":"mine","by":"l","ts":"2026-12-09T01:00:00Z"}\n=======\n{"task":"theirs","by":"r","ts":"2026-12-09T02:00:00Z"}\n>>>>>>> Stashed changes\n\n\n');
  const r1 = await syncAssets(ws, readKitJson(ws));
  const committed = git('show HEAD:tasks/claims.json', hd);
  ok('同步自动修好 claims 冲突标记', r1.kind === 'success' && r1.text.includes('清理冲突标记'));
  ok('提交内容含双方记录且无标记/空行', committed.includes('"mine"') && committed.includes('"theirs"') && !committed.includes('<<<<<<<') && !/\n\n/.test(committed));

  fs.writeFileSync(path.join(hd, 'deliverables/handoff.md'), '# handoff\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> origin/main\n');
  const before = git('rev-parse HEAD', hd);
  const r2 = await syncAssets(ws, readKitJson(ws));
  ok('非追加文件残留标记 → 拒绝提交并点名', r2.kind === 'error' && r2.text.includes('冲突标记') && r2.text.includes('handoff.md'));
  ok('拒绝提交后 HEAD 未动、标记仍在工作区', git('rev-parse HEAD', hd) === before && fs.readFileSync(path.join(hd, 'deliverables/handoff.md'), 'utf8').includes('<<<<<<<'));
  git('checkout -- deliverables/handoff.md', hd);
}
{
  // 中断的 rebase（上次同步被关掉/外部工具打断）→ 点同步/拉取先自愈再继续
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'b' }] }));
  git('add -A && git commit -qm remote-kit && git push -q origin main', other);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], models: { dev: { provider: 'p', model: 'm' } } }));
  git('add -A && git commit -qm local-kit', path.join(ws, '.harness'));
  // 模拟被打断的同步：pull --rebase 卡在 kit.json 冲突，进程随后被关闭
  try { git('pull --rebase origin main', path.join(ws, '.harness')); } catch { /* 预期冲突 */ }
  const stuck = fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')) || fs.existsSync(path.join(ws, '.harness/.git/rebase-apply'));
  const rStuck = await run('hk-sync', '', ws);
  ok('中断的 rebase 会被同步自愈后继续', stuck && rStuck.kind === 'success' && rStuck.text.includes('已中止上次中断的 rebase'));
  ok('自愈后 rebase 状态清理干净且配置已合并', !fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')) && !fs.existsSync(path.join(ws, '.harness/.git/rebase-apply')) && JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8')).sources.some((x) => x.name === 'b'));

  // 同样场景直接点「拉取远端」也能自愈
  const ws2 = mkws();
  cleanups.push(ws2);
  git(`clone -q ${bare} .harness`, ws2);
  git('config user.email t@t && git config user.name t', path.join(ws2, '.harness'));
  fake(ws2, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'x' }] }));
  git('add -A && git commit -qm local-kit2', path.join(ws2, '.harness'));
  // 远端再前进一次，制造 ws2 的 pull 冲突（模拟上次同步卡在 rebase）
  const pusher = path.join(tmp, 'pusher');
  git(`clone -q ${bare} ${pusher}`, tmp);
  fs.writeFileSync(path.join(pusher, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'y' }] }));
  git('add -A && git commit -qm remote-kit2 && git push -q origin main', pusher);
  try { git('pull --rebase origin main', path.join(ws2, '.harness')); } catch { /* 预期冲突 */ }
  const rPullStuck = await pullAssets(ws2, { assets: { branch: 'main' } });
  ok('中断的 rebase 会被「拉取」自愈后继续', rPullStuck.kind === 'success' && rPullStuck.text.includes('已中止上次中断的 rebase'));
}
{
  // rebase 状态不完整（head-name 丢失）：abort 还原不了，用 --quit 清状态再继续
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  // 空壳 rebase-merge（缺 head-name）会让 git rebase --abort 永远失败
  fs.mkdirSync(path.join(ws, '.harness/.git/rebase-merge'), { recursive: true });
  const rQuit = await run('hk-sync', '', ws);
  ok('不完整 rebase 状态用 rebase --quit 清理后继续', rQuit.kind === 'success' && rQuit.text.includes('git rebase --quit'));
  ok('清理后 rebase 状态目录已消失', !fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')));
}
{
  // rebase 状态损坏且还有未解决冲突 → 不自动提交，给出逐文件恢复命令
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  const other = path.join(tmp, 'other');
  git(`clone -q ${bare} ${other}`, tmp);
  fs.writeFileSync(path.join(other, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'b' }] }));
  git('add -A && git commit -qm remote-kit && git push -q origin main', other);
  fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'x' }] }));
  git('add -A && git commit -qm local-kit', path.join(ws, '.harness'));
  try { git('pull --rebase origin main', path.join(ws, '.harness')); } catch { /* 预期冲突 */ }
  ok('测试前置：确实进入 rebase 中途', fs.existsSync(path.join(ws, '.harness/.git/rebase-merge')));
  fs.rmSync(path.join(ws, '.harness/.git/rebase-merge/head-name'), { force: true });
  const headBefore = git('rev-parse HEAD', path.join(ws, '.harness')).trim();
  const rStuck2 = await run('hk-sync', '', ws);
  ok('rebase 状态损坏 + 有冲突文件 → 不自动提交并给恢复命令',
    rStuck2.kind === 'error' && rStuck2.text.includes('未解决的冲突文件') && rStuck2.text.includes('保留本机版本') && rStuck2.text.includes('git switch'));
  ok('冲突未解决时没有产生新提交', git('rev-parse HEAD', path.join(ws, '.harness')).trim() === headBefore);
}
{
  // sparse checkout（真排除了文件）→ 同步前自动关闭并恢复完整工作区
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  fs.writeFileSync(path.join(seed, 'sub/kept.md'), '# kept\n');
  fs.writeFileSync(path.join(seed, 'notes.md'), 'x\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  git("sparse-checkout set --no-cone '/*.md'", path.join(ws, '.harness'));
  ok('sparse checkout 确实排除了文件', !fs.existsSync(path.join(ws, '.harness/sub/kept.md')) && git('ls-files -v', path.join(ws, '.harness')).includes('S sub/kept.md'));
  const rSparse = await run('hk-sync', '', ws);
  ok('sparse checkout 被同步自动关闭', rSparse.kind === 'success' && rSparse.text.includes('已关闭 sparse checkout'));
  const sparseCfg = (() => {
    try { return git('config --bool core.sparseCheckout', path.join(ws, '.harness')).trim(); } catch { return ''; }
  })();
  ok('sparse checkout 关闭后工作区完整', fs.existsSync(path.join(ws, '.harness/sub/kept.md')) && sparseCfg !== 'true');
}
{
  // 只配了 core.sparseCheckout=true、工作区其实完整（外部工具留下的空壳配置）→ 不误拦
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  fs.writeFileSync(path.join(seed, 'a.md'), 'a\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  git('config core.sparseCheckout true', path.join(ws, '.harness'));
  const rShell = await run('hk-sync', '', ws);
  ok('空壳 sparse 配置（工作区完整）不阻断同步', rShell.kind === 'success' && !rShell.text.includes('已关闭 sparse checkout'));
}
{
  // Windows 非法路径：半角冒号等字符 Mac 上合法，但推给 Windows 队友会搞坏索引
  const { windowsPathProblem, windowsPathProblems } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  ok('识别 Windows 保留字符（半角冒号）', (windowsPathProblem('docs/phm趋势 : 置信区间.md') || '').includes('保留字符'));
  ok('合法路径不误报', windowsPathProblem('specs/phm/spec.md') === null && windowsPathProblem('memory/2026-12-02_x.md') === null);
  ok('识别以空格/点结尾与保留设备名', windowsPathProblem('notes ') === '以空格或点结尾' && windowsPathProblem('NUL.txt') === '是 Windows 保留设备名');
  ok('路径列表只挑出非法项', (() => {
    const bad = windowsPathProblems(['a/b:c', 'ok.md', 'x/con']);
    return bad.length === 2 && bad.every((b) => b.path && b.reason);
  })());
}
{
  // 新增 Windows 非法路径 → 推送前拦下；--allow-windows-paths 放行
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fs.mkdirSync(path.join(ws, '.harness/docs'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.harness/docs/趋势 : 置信区间.md'), '# x\n');
  const rBad = await run('hk-sync', '', ws);
  ok('新增 Windows 非法路径 → 推送被拦下', rBad.kind === 'error' && rBad.text.includes('Windows 上无法检出') && rBad.text.includes('趋势 : 置信区间.md'));
  ok('被拦时非法路径没有推到远端', !git('-c core.quotepath=false ls-tree -r --name-only main', bare).includes('置信区间'));
  const rAllow = await run('hk-sync', '--allow-windows-paths', ws);
  ok('--allow-windows-paths 显式放行', rAllow.kind === 'success' && git('-c core.quotepath=false ls-tree -r --name-only main', bare).includes('置信区间'));
}
{
  // 远端已经共享的非法路径不阻断（本次没引入新路径），只在体检里点名
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  fs.mkdirSync(path.join(seed, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'docs/旧 : 名字.md'), 'legacy\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fs.appendFileSync(path.join(ws, '.harness/kit.json'), '\n');
  const rShared = await run('hk-sync', '', ws);
  ok('已共享的非法路径不阻断同步', rShared.kind === 'success');
  // Windows 端拉取含非法路径的远端树 → 拉取前拦下
  const ws2 = mkws();
  cleanups.push(ws2);
  git(`clone -q ${bare} .harness`, ws2);
  git('config user.email t@t && git config user.name t', path.join(ws2, '.harness'));
  const rWin = await pullAssets(ws2, readKitJson(ws2), { platform: 'win32' });
  ok('Windows 拉取前识别远端非法路径', rWin.kind === 'error' && rWin.text.includes('Windows 上无法检出'));
  const rMac = await pullAssets(ws2, readKitJson(ws2));
  ok('macOS/Linux 拉取不受影响', rMac.kind === 'success');
}
{
  // 幻影删除（HEAD 有 Windows 非法路径 + kit.json 显示已删除）→ 指向真正原因，而不是诱导 checkout
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'kit.json'), JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  fs.writeFileSync(path.join(seed, 'docs/旧 : 名字.md'), 'legacy\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  // 模拟幻影删除：索引里去掉 kit.json（文件仍在），并在 HEAD 里留着非法路径
  git('rm --cached kit.json', path.join(ws, '.harness'));
  const rPhantom = await run('hk-sync', '', ws);
  ok('幻影删除指向 Windows 非法路径根因', rPhantom.kind === 'error' && rPhantom.text.includes('假象') && rPhantom.text.includes('Windows 上无法检出') && !rPhantom.text.includes('恢复：`cd .harness && git checkout HEAD -- kit.json`'));
}
{
  // mergeKitJson 纯函数：无改动侧取改动侧、双方改同一键时本机优先、解析失败交人工
  const { mergeKitJson } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const base = JSON.stringify({ version: 1, sources: [{ name: 'a', branch: 'dev' }], models: { dev: { provider: 'p', model: 'm' } } });
  const merged = JSON.parse(mergeKitJson(base, JSON.stringify({ version: 1, sources: [{ name: 'a', branch: 'dev' }], models: { dev: { provider: 'p', model: 'local' } } }), JSON.stringify({ version: 1, sources: [{ name: 'a', branch: 'dev' }], models: { dev: { provider: 'p', model: 'remote' } } })));
  ok('mergeKitJson：双方改同一键 → 本机优先', merged.models.dev.model === 'local');
  ok('mergeKitJson：任一侧解析失败 → null', mergeKitJson('{bad', base, base) === null);
}
{
  // 本地分支与 kit.json assets.branch 不一致 → 阻止，避免把 master 提交推到 dev
  const tmp = mkws();
  cleanups.push(tmp);
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'seed.md'), 'x\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  const bare = path.join(tmp, 'remote.git');
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'dev' } }));
  const before = git('rev-list --count refs/heads/main', bare).trim();
  const r = await run('hk-sync', '', ws);
  ok('本地分支与配置分支不一致 → 阻止同步', r.kind === 'error' && r.text.includes('当前在') && r.text.includes('git switch dev'));
  ok('分支不一致时远端未新增提交', git('rev-list --count refs/heads/main', bare).trim() === before);
}

{
  // 批量删除保护：本地资产不完整时 sync 不能把删除推上去
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'specs'), { recursive: true });
  for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(seed, `specs/spec-${i}.md`), `# ${i}\n`);
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  for (let i = 0; i < 10; i += 1) fs.rmSync(path.join(ws, `.harness/specs/spec-${i}.md`));
  const before = git('rev-list --count refs/heads/main', bare).trim();
  const blocked = await run('hk-sync', '', ws);
  ok('批量删除 → 阻止同步并提示确认', blocked.kind === 'error' && blocked.text.includes('已阻止同步') && blocked.text.includes('--allow-deletions'));
  ok('阻止后远端未新增提交', git('rev-list --count refs/heads/main', bare).trim() === before);
  const allowed = await run('hk-sync', '--allow-deletions', ws);
  ok('显式 --allow-deletions 放行', allowed.kind === 'success' && git('rev-list --count refs/heads/main', bare).trim() !== before);
}

{
  // deliverables 的归档移动不应触发核心资产批量删除拦截
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(path.join(seed, 'deliverables/task-a'), { recursive: true });
  for (let i = 0; i < 12; i += 1) fs.writeFileSync(path.join(seed, `deliverables/task-a/file-${i}.md`), `# ${i}\n`);
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  fs.rmSync(path.join(ws, '.harness/deliverables/task-a'), { recursive: true, force: true });
  const r = await run('hk-sync', '', ws);
  ok('deliverables 批量归档移动不被误拦', r.kind === 'success' && git('ls-tree -r --name-only main', bare).includes('deliverables/task-a/file-0.md') === false);
}

{
  // hk-archive + assets.autoSync=true → 归档后自动同步
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'seed.md'), 'x\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main', autoSync: true } }));
  fake(ws, '.harness/deliverables/t2/bugfix.md', '# 修\n\n裁决：轻量\n');
  fake(ws, '.harness/tasks/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t2 | IN_PROGRESS | — | — | — | 2026-11-10 | — |\n');
  const r6 = await run('hk-archive', 't2', ws);
  ok('归档不再抢先同步资产（交给 --finish）', r6.kind === 'success' && !r6.text.includes('自动同步') && r6.text.includes('--finish'));
  ok('归档产物已在本地', fs.existsSync(path.join(ws, '.harness/deliverables/_archive/t2/rounds.md')));
  const fin6 = await run('hk-archive', 't2 --finish', ws);
  ok('--finish 推送资产到远端', fin6.kind === 'success' && fin6.text.includes('资产已提交并推送')
    && git('ls-tree -r --name-only main', bare).includes('deliverables/_archive/t2/rounds.md'));
  ok('归档提交信息带任务名与轮次', git('log --format=%s -8', path.join(ws, '.harness')).includes('archive(t2): R0'));
}

{
  // 收尾确认（--finalize）：未提交清单要报完整路径；资产落后远端也要拦
  const tmp = mkws();
  cleanups.push(tmp);
  const bare = path.join(tmp, 'remote.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, 'a-tracked.md'), 'x\n');
  git('init -q -b main && git add -A && git commit -qm seed', seed);
  git(`clone -q --bare ${seed} ${bare}`, tmp);
  const ws = mkws();
  cleanups.push(ws);
  git(`clone -q ${bare} .harness`, ws);
  git('config user.email t@t && git config user.name t', path.join(ws, '.harness'));
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [], assets: { mode: 'clone', url: bare, branch: 'main' } }));
  await setMember(ws);
  fake(ws, '.harness/tasks/tester/board.md', '# 任务看板\n\n| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t3 | IN_PROGRESS | — | — | — | 2026-11-10 | — |\n');
  fake(ws, '.harness/deliverables/t3/bugfix.md', '# 修\n\n裁决：轻量\n');
  const r7 = await run('hk-archive', 't3', ws);
  ok('归档提交包含成员看板分片（不只遗留 tasks/board.md）',
    r7.kind === 'success' && git('log -1 --name-only --format=', path.join(ws, '.harness')).includes('tasks/tester/board.md'));
  fs.appendFileSync(path.join(ws, '.harness/a-tracked.md'), 'y\n');
  const f1 = await run('hk-archive', 't3 --finish', ws);
  ok('--finish 自动提交并推送剩余资产改动', f1.kind === 'success' && f1.text.includes('资产已提交并推送')
    && git('show main:a-tracked.md', bare).includes('y'));
  ok('--finish 后收尾记录清除', f1.text.includes('归档收尾完成') && !f1.text.includes('收尾未完成'));
  const f2 = await run('hk-archive', 't3 --finish', ws);
  ok('重复 --finish 报"没有待收尾记录"而不是误报成功', f2.kind === 'error' && f2.text.includes('没有待收尾'));
}

// ---------------------------------------------------------------- M4 面板数据
section('M4 面板：看板解析/流程进度/动作推导');
{
  const { parseBoard, taskProgress, nextAction, workspaceState } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  // 造一个 standard 任务：需求/设计完成，RR 通过，等审批 1
  fake(ws, '.harness/deliverables/demo/requirements.md', '# 需求\n');
  fake(ws, '.harness/deliverables/demo/design.md', '# 方案\n');
  fake(ws, '.harness/deliverables/demo/readiness-report.md', '# RR\n\n## 结论\nPASS\n');
  const boardText = fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8');
  const parsed = parseBoard(boardText + '| demo | IN_PROGRESS | standard | — | — | 2026-11-11 | 待审批 |\n');
  ok('parseBoard 表头 7 列', parsed.headers.length === 7);
  ok('parseBoard 行字段', parsed.rows.length === 1 && parsed.rows[0].task === 'demo' && parsed.rows[0].hint === '待审批');
  const p1 = taskProgress(ws, null, 'demo', 'standard', 'IN_PROGRESS');
  ok('流程阶段识别（standard 8 阶段）', p1.stages.length === 8);
  ok('产物证据置 done（需求/设计/RR）', p1.stages[0].done && p1.stages[1].done && p1.stages[2].done);
  ok('待审批 1 检出', p1.pendingApproval === '审批 1');
  // RR 打回时 readiness-report.md 已存在，但 ready=BLOCK 说明仍在返工；
  // 不能把“就绪评审”算完成、进而误报“审批 1 等待人工审批”。
  fake(ws, '.harness/deliverables/rrblock/requirements.md', '# 需求\n');
  fake(ws, '.harness/deliverables/rrblock/design.md', '# 方案\n');
  fake(ws, '.harness/deliverables/rrblock/readiness-report.md', '# RR\n\n## 结论\nBLOCK\n');
  fake(ws, '.harness/deliverables/rrblock/verdicts.jsonl',
    `${JSON.stringify({ gate: 'ready', verdict: 'BLOCK', by: 'agent', source: 'role', at: '2026-12-21T06:09:15.688Z', note: 'RR R1' })}\n`);
  const rb = taskProgress(ws, null, 'rrblock', '—', 'IN_PROGRESS');
  ok('ready=BLOCK 时就绪评审未完成，不误推导待审批 1',
    rb.pendingApproval === null && rb.stages.find((s) => s.name === '就绪评审')?.done === false && rb.current === 2);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/rrblock/verdicts.jsonl'),
    `${JSON.stringify({ gate: 'ready', verdict: 'PASS', by: 'agent', source: 'role', at: '2026-12-21T06:20:00.000Z', note: 'RR R2' })}\n`);
  const rp = taskProgress(ws, null, 'rrblock', '—', 'IN_PROGRESS');
  ok('ready 从 BLOCK 转 PASS 后才推导待审批 1',
    rp.pendingApproval === '审批 1' && rp.stages.find((s) => s.name === '就绪评审')?.done === true);
  const a1 = nextAction(parsed.rows[0], p1);
  ok('审批中动作=wait', a1.kind === 'wait' && a1.approval === '审批 1');
  // 审批 1 通过后 → 动作变 apply，pendingApproval 清空
  fake(ws, '.harness/deliverables/demo/proposal.md', '# 提案\n\n审批 1：通过（2026-11-11）\n');
  const p2 = taskProgress(ws, null, 'demo', 'standard', 'IN_PROGRESS');
  ok('审批 1 标记置 done', p2.stages[3].done && p2.pendingApproval === null);
  ok('进入 apply 阶段动作', nextAction(parsed.rows[0], p2).kind === 'apply');
  // DONE 任务
  ok('DONE 动作=reopen', nextAction({ ...parsed.rows[0], status: 'DONE' }, p2).kind === 'reopen');
  ok('AWAITING_ARCHIVE 动作=archive', nextAction({ ...parsed.rows[0], status: 'AWAITING_ARCHIVE' }, p2).kind === 'archive');
  // fix 任务：无 profile 时按 bugfix.md 推断 flow
  fake(ws, '.harness/deliverables/bug1/bugfix.md', '# 修\n');
  const p3 = taskProgress(ws, null, 'bug1', '—', 'IN_PROGRESS');
  ok('无 Profile 时按 bugfix.md 推断 fix 流', p3.flow === 'fix');
  // fix 短名二义：有 proposal.md → bugfix 全流程（含审批），无 → fix 直通
  fake(ws, '.harness/deliverables/fx1/bugfix.md', '# 修\n');
  fake(ws, '.harness/deliverables/fx2/bugfix.md', '# 修\n');
  fake(ws, '.harness/deliverables/fx2/proposal.md', '# 提案\n');
  ok('fix+无 proposal → fix 直通流程', taskProgress(ws, null, 'fx1', 'fix', 'IN_PROGRESS').flow === 'fix');
  const pFx2 = taskProgress(ws, null, 'fx2', 'fix', 'IN_PROGRESS');
  ok('fix+有 proposal → bugfix 全流程', pFx2.flow === 'bugfix' && pFx2.stages.some((s) => s.kind === 'approval'));
  // 看板 Apply 链驱动圆点（v3：链为权威进度，证据文件只作无链回退）
  const ch1 = taskProgress(ws, null, 'c1', 'standard', 'IN_PROGRESS', 'R2：Dev✅ 验证▶');
  ok('链驱动：圆点=链阶段', ch1.stages.length === 2 && ch1.stages[0].name === 'Dev' && ch1.stages[0].done && ch1.current === 1 && ch1.round === 2);
  const ch2 = taskProgress(ws, null, 'c2', 'standard', 'AWAITING_ARCHIVE', 'R10：Dev✅ 验证✅');
  ok('链驱动：全✅待归档 → current=-1 无审批挂起', ch2.current === -1 && ch2.pendingApproval === null && ch2.stages.every((s) => s.done));
  const ch3 = taskProgress(ws, null, 'c3', 'standard', 'IN_PROGRESS', 'R1：propose✅ 审批1▶ Dev…');
  ok('链驱动：▶审批1 → pendingApproval', ch3.pendingApproval === '审批1' && ch3.stages[1].kind === 'approval' && ch3.current === 1);
  const ch4 = taskProgress(ws, null, 'c4', 'fix', 'IN_PROGRESS', 'R1：质量门✅ Dev▶ CR— TE— 验证…');
  ok('链驱动：— 跳过不阻断推进', ch4.stages[2].skipped === true && ch4.current === 1);
  const ch5 = taskProgress(ws, null, 'c5', 'standard', 'IN_PROGRESS', 'R1：Dev✅ 坏token');
  ok('链驱动：不合规链回退证据推导', ch5.stages.length > 2);
  const ch6 = taskProgress(ws, null, 'c6', 'quick', 'IN_PROGRESS', 'R1：propose✅ 审批1✅ Dev✅ CR… TE… 审批2… 验证▶');
  ok('链越序检测：▶ 前有 … → outOfOrder', ch6.outOfOrder === true);
  ok('正常链 outOfOrder=false（含 — 跳过）', ch1.outOfOrder === false && ch4.outOfOrder === false);
  // workspaceState 汇总
  fs.writeFileSync(path.join(ws, '.harness/tasks/board.md'), boardText + '| demo | IN_PROGRESS | standard | — | — | 2026-11-11 | 待审批 |\n| bug1 | IN_PROGRESS | — | — | — | 2026-11-11 | — |\n');
  const state = workspaceState(ws);
  ok('workspaceState 汇总两任务', state && state.tasks.length === 2 && state.tasks.every((x) => x.action));
  ok('无 .harness 工作区返回 null', workspaceState(mkws()) === null);
  // 任务↔会话绑定（M4c）：recordTaskSession 登记，workspaceState 行内透出
  const { readTaskSessions, recordTaskSession } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  recordTaskSession(ws, 'demo', 'sess-abc');
  ok('任务↔会话绑定登记', readTaskSessions(ws).demo?.sessionId === 'sess-abc');
  const state2 = workspaceState(ws);
  ok('workspaceState 行透出 sessionId', state2.tasks.find((x) => x.task === 'demo')?.sessionId === 'sess-abc');
  ok('未绑定任务 sessionId 为 null', state2.tasks.find((x) => x.task === 'bug1')?.sessionId === null);
  ok('坏 sessions.json 容忍为 {}', (() => {
    fs.writeFileSync(path.join(ws, '.harness/local/sessions.json'), '{坏', 'utf8');
    return Object.keys(readTaskSessions(ws)).length === 0;
  })());
  recordTaskSession(ws, 'demo', 'sess-abc'); // 复原，避免影响后续断言
}

// -------------------------------------------------- DSH 0.4 Workspace 环境目录
section('DSH 0.4：Workspace 无 path 时面板仍能工作');
{
  const { workspaceDirectory } = await import(path.join(bundleRoot, 'kernel/paths.js'));
  const legacy = { id: 'old', path: '/legacy/harness-workspace' };
  ok('0.3 Workspace.path 仍可作为目录来源',
    workspaceDirectory({ list: () => [legacy] }, legacy) === '/legacy/harness-workspace');
  const modern = { id: 'new', defaultEnvironmentId: 'env-041' };
  const modernRegistry = {
    list: () => [modern],
    environments: { mainDirectory: (id) => (id === 'env-041' ? '/env/harness-workspace' : null) },
  };
  ok('0.4 从默认环境 mainDirectory 取目录',
    workspaceDirectory(modernRegistry, modern) === '/env/harness-workspace');
  ok('没有目录时返回 null 而不是假造路径', workspaceDirectory({ environments: { mainDirectory: () => '' } }, modern) === null);

  const { registerPanelApi } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  const routes = new Map();
  const webServer = {
    exact: routes, prefixes: new Map(),
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
  };
  const workspace = { id: 'ws-041', title: '041', defaultEnvironmentId: 'env-041', sessionIds: [] };
  const registry = {
    list: () => [workspace],
    environments: { mainDirectory: (id) => (id === 'env-041' ? ws : null) },
    archivedSessionIds: [],
  };
  const connection = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'connection') return connection;
      return undefined;
    },
  };
  const disposers = registerPanelApi(ctx);
  try {
    const res = { code: 0, body: null, writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
    await routes.get('/harness-kit/state').handler(
      { method: 'GET', url: '/harness-kit/state', headers: { host: '127.0.0.1' } }, res, { owner: true });
    ok('0.4 无 path 的 Workspace：/harness-kit/state 200 且目录有值',
      res.code === 200 && res.body?.ok === true && res.body.workspaces.length === 1
      && res.body.workspaces[0].id === 'ws-041' && res.body.workspaces[0].path === ws);
  } finally {
    disposers.forEach((d) => d());
  }
}

// ------------------------------------------------------------- 自动续接引擎
section('自动续接引擎：定稿→propose、审批1→apply 扫描与一次性标记');
{
  const { scanAutoAdvance, readAdvanceMarks, markAdvanceFired, clearAdvanceMarks } = await import(path.join(bundleRoot, 'kernel/advance.js'));
  const { readTaskSessions: readBindings } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
  const ws = mkws();
  cleanups.push(ws);
  const board = '# 任务看板\n\n| 任务 | 状态 | Profile | Apply进度 | 分支 | 更新 | 续接提示 |\n|---|---|---|---|---|---|---|\n';
  // PENDING + draft → 无动作
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | PENDING | — | — | — | 2026-11-13 | — |
`);
  fake(ws, '.harness/deliverables/adv-a/proposal.md', '# 提案\n\n> **状态**：draft\n');
  ok('draft → 无自动接力', scanAutoAdvance(ws).length === 0);
  // 定稿 → propose 接力
  fake(ws, '.harness/deliverables/adv-a/proposal.md', '# 提案\n\n> **状态**：approved\n');
  let hops = scanAutoAdvance(ws);
  ok('approved+PENDING → 接力 /hk-propose', hops.length === 1 && hops[0].hop === 'propose' && hops[0].line === '/hk-propose adv-a');
  // 一次性标记阻断重复
  markAdvanceFired(ws, 'adv-a', 'propose');
  ok('propose 标记已落盘', !!readAdvanceMarks(ws)['adv-a:propose']);
  ok('标记阻断重复触发', scanAutoAdvance(ws).length === 0);
  // IN_PROGRESS + 审批 1 → apply 接力
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | IN_PROGRESS | standard | — | — | 2026-11-13 | — |
`);
  ok('审批 1 未记录 → 无 apply 接力', scanAutoAdvance(ws).length === 0);
  fs.appendFileSync(path.join(ws, '.harness/deliverables/adv-a/proposal.md'), '\n\n审批 1：通过（2026-11-13）\n');
  hops = scanAutoAdvance(ws);
  ok('审批1+IN_PROGRESS → 接力 /hk-apply', hops.length === 1 && hops[0].hop === 'apply' && hops[0].line === '/hk-apply adv-a');
  markAdvanceFired(ws, 'adv-a', 'apply');
  ok('apply 标记阻断重复', scanAutoAdvance(ws).length === 0);
  // 清理标记（任务重建/归档场景）→ 可重新接力
  clearAdvanceMarks(ws, 'adv-a');
  ok('clearAdvanceMarks 清空本任务标记', Object.keys(readAdvanceMarks(ws)).length === 0);
  ok('清理标记后可重新接力', scanAutoAdvance(ws).some((h) => h.task === 'adv-a' && h.hop === 'apply'));
  // 审批 2 → archive 接力（2026-11-17 定：人裁决归档，机器执行）
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | AWAITING_ARCHIVE | standard | R1：propose✅ 审批1✅ Dev✅ CR✅ TE✅ 审批2✅ 验证… | — | 2026-11-17 | 审批2通过 |
`);
  hops = scanAutoAdvance(ws);
  ok('审批2✅+AWAITING_ARCHIVE → 接力 /hk-archive', hops.length === 1 && hops[0].hop === 'archive' && hops[0].line === '/hk-archive adv-a');
  markAdvanceFired(ws, 'adv-a', 'archive');
  ok('archive 标记阻断重复', scanAutoAdvance(ws).length === 0);
  clearAdvanceMarks(ws, 'adv-a');
  // 审批 2 未落（链上 …, 或 IN_PROGRESS 状态）→ 不接力
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | AWAITING_ARCHIVE | standard | R1：propose✅ 审批1✅ Dev✅ CR✅ TE✅ 审批2… 验证… | — | 2026-11-17 | x |
`);
  ok('审批 2 未落 → 无 archive 接力', scanAutoAdvance(ws).length === 0);
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | IN_PROGRESS | standard | R1：propose✅ 审批1✅ Dev✅ CR✅ TE✅ 审批2✅ 验证… | — | 2026-11-17 | x |
`);
  ok('IN_PROGRESS 即使审批2✅ → 无 archive 接力（不重复触发归档）', !scanAutoAdvance(ws).some((h) => h.hop === 'archive'));
  // fix 直通任务（无 proposal.md）不参与 archive 接力
  fake(ws, '.harness/tasks/board.md', `${board}| adv-fix2 | AWAITING_ARCHIVE | fix | R1：质量门✅ Dev✅ CR— TE— 验证✅ | — | 2026-11-17 | x |
`);
  ok('fix 直通无 proposal → 不自动归档', scanAutoAdvance(ws).length === 0);
  fake(ws, '.harness/tasks/board.md', `${board}| adv-a | IN_PROGRESS | standard | — | — | 2026-11-13 | — |
`);
  // 坏板容忍为空扫描
  fake(ws, '.harness/tasks/board.md', '{坏');
  ok('坏 board.md 容忍为空扫描', scanAutoAdvance(ws).length === 0);
  // fix 直通（无 proposal.md）不参与
  fake(ws, '.harness/tasks/board.md', `${board}| adv-fix | PENDING | — | — | — | 2026-11-13 | — |
`);
  ok('无 proposal.md 的行跳过', scanAutoAdvance(ws).length === 0);
  // kernel 命令内绑定 + 重建清标记（手敲命令入口）
  await run('hk-init', '', ws, []);
  await setMember(ws);
  markAdvanceFired(ws, 'adv-b', 'propose');
  const agent = { ...agentFor(ws, []), id: 'sess-xyz' };
  const resNew = await handlers.get('hk-new')({ agent, rawInput: 'adv-b 自动续接绑定测试' });
  ok('hk-new 成功', resNew.kind === 'success');
  ok('hk-new 内登记任务↔会话绑定', readBindings(ws)['adv-b']?.sessionId === 'sess-xyz');
  ok('hk-new 清理同名任务续接标记', readAdvanceMarks(ws)['adv-b:propose'] === undefined);
  ok('新建任务 draft → 无接力', scanAutoAdvance(ws).length === 0);
  const proposalPath = path.join(ws, '.harness/deliverables/adv-b/proposal.md');
  fs.writeFileSync(proposalPath, fs.readFileSync(proposalPath, 'utf8').replace('**状态**：draft', '**状态**：approved'), 'utf8');
  ok('新建任务定稿 → 接力 /hk-propose（闭环）', scanAutoAdvance(ws).some((h) => h.task === 'adv-b' && h.hop === 'propose'));
  // hk-propose 内同样登记绑定（手敲入口防漂移）
  const resProp = await handlers.get('hk-propose')({ agent: { ...agentFor(ws, []), id: 'sess-prop' }, rawInput: 'adv-b' });
  ok('approved → hk-propose 成功', resProp.kind === 'success');
  ok('hk-propose 内更新任务绑定', readBindings(ws)['adv-b']?.sessionId === 'sess-prop');

  // 记录优先：正文完全不写标记，只有门禁记录也能接力（另一台机器/会话写的记录）
  const { writeVerdict: wv } = await import(path.join(bundleRoot, 'kernel/verdicts.js'));
  fake(ws, '.harness/tasks/board.md', `${board}| adv-rec | PENDING | — | — | — | 2026-11-13 | — |
`);
  fake(ws, '.harness/deliverables/adv-rec/proposal.md', '# 提案\n\n> **状态**：draft\n');
  ok('无记录 → 无接力', !scanAutoAdvance(ws).some((h) => h.task === 'adv-rec'));
  wv(ws, 'adv-rec', { gate: 'proposal', verdict: 'APPROVED', by: 'human:tester', source: 'human' });
  ok('proposal 记录优先于正文 draft → 接力 propose', scanAutoAdvance(ws).some((h) => h.task === 'adv-rec' && h.hop === 'propose'));
  fake(ws, '.harness/tasks/board.md', `${board}| adv-rec | IN_PROGRESS | standard | — | — | 2026-11-13 | — |
`);
  ok('只有 proposal 记录、无审批 1 → 无 apply 接力', !scanAutoAdvance(ws).some((h) => h.task === 'adv-rec' && h.hop === 'apply'));
  wv(ws, 'adv-rec', { gate: 'approval-1', verdict: 'APPROVED', by: 'human:tester', source: 'human' });
  ok('approval-1 记录优先于正文缺失 → 接力 apply', scanAutoAdvance(ws).some((h) => h.task === 'adv-rec' && h.hop === 'apply'));
}

{
  // 第四条接力边：归档记录 + finish-ready 信号 → 自动 --finish；标记一次性
  const { scanAutoAdvance, markAdvanceFired, clearAdvanceMarks } = await import(path.join(bundleRoot, 'kernel/advance.js'));
  const { setTaskArchiveFinalize, readTaskArchiveFinalize } = await import(path.join(bundleRoot, 'kernel/archive-finalize.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  setTaskArchiveFinalize(ws, 'fin-a', { tag: 'R0', waiting: null });
  ok('有收尾记录但没信号 → 不接力', !scanAutoAdvance(ws).some((h) => h.hop === 'finish'));
  fake(ws, '.harness/local/finish-ready/fin-a', '');
  const hops = scanAutoAdvance(ws);
  ok('信号落盘 → 接力 --finish', hops.some((h) => h.task === 'fin-a' && h.hop === 'finish' && h.line === '/hk-archive fin-a --finish'));
  markAdvanceFired(ws, 'fin-a', 'finish');
  ok('finish 标记阻断重复', !scanAutoAdvance(ws).some((h) => h.hop === 'finish'));
  clearAdvanceMarks(ws, 'fin-a');
  ok('清标记后信号仍在 → 仍可接力', scanAutoAdvance(ws).some((h) => h.hop === 'finish'));
  fs.rmSync(path.join(ws, '.harness/local/finish-ready/fin-a'));
  ok('信号移除 → 不再接力', !scanAutoAdvance(ws).some((h) => h.hop === 'finish'));
}

// ---------------------------------------------------------------- 飞书 token 错误解释
section('飞书 tenant_access_token 错误解释');
{
  const { explainFeishuTokenError } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const policy = explainFeishuTokenError({ code: 21001, msg: 'Access denied due to platform policy.' });
  ok('21001 → 解释为租户类型/平台策略', policy.code === 21001 && policy.hint.includes('应用类型') && policy.hint.includes('不会随租户切换迁移'));
  const secret = explainFeishuTokenError({ code: 10014, msg: 'app secret invalid' });
  ok('10014 → 解释为 App ID/Secret 或应用类型', secret.hint.includes('App ID') && secret.hint.includes('商店应用'));
  ok('未知错误不强行给错指引', explainFeishuTokenError({ code: 99999, msg: 'unknown' }).hint === '');
  const { ApprovalBridge } = await import(path.join(bundleRoot, 'kernel/im/bridge.js'));
  const ws = mkws();
  cleanups.push(ws);
  const b = new ApprovalBridge({ ws, config: { approvalExpiryMinutes: 120, channels: { feishu: { enabled: true } } } });
  b._sendCard = async () => { throw new Error('send failed'); };
  let threw = false;
  try {
    await b.createApproval({ questions: [{ id: 'q1', question: 'x', options: [{ label: 'a' }] }], targetOpenId: 'ou_x', channel: 'feishu' });
  } catch { threw = true; }
  ok('首张卡片发送失败 → 抛错且不残留 pending', threw && b.pendingApprovals.size === 0);
}

// ---------------------------------------------------------------- 飞书权限审批桥接
section('飞书权限审批（approval/request）');
{
  const { installImBridge } = await import(path.join(bundleRoot, 'kernel/im-bridge.js'));
  const { registerTransport, getTransport } = await import(path.join(bundleRoot, 'kernel/im/transport.js'));
  const { defaultImConfig, writeImConfig } = await import(path.join(bundleRoot, 'kernel/im/config.js'));
  const ws = mkws();
  cleanups.push(ws);

  const cfg = defaultImConfig();
  cfg.channels.feishu = {
    ...cfg.channels.feishu,
    enabled: true,
    appId: 'cli_test',
    appSecret: 'secret_test',
    targetOpenId: 'ou_test',
  };
  cfg.permissionExpiryMinutes = 5;
  writeImConfig(ws, cfg);

  const sent = [];
  let actionHandler;
  const fakeTransport = {
    channel: 'feishu',
    ready: true,
    async connect() {},
    disconnect() {},
    async sendCard(_target, card) {
      sent.push(JSON.parse(card));
      return `msg-${sent.length}`;
    },
    async updateCard() {},
    onCardAction(fn) { actionHandler = fn; },
    onMessage() {},
    getStatus() { return { ready: true }; },
  };
  const previousTransport = getTransport('feishu');
  registerTransport('feishu', () => fakeTransport);

  const listeners = new Map();
  const ctx = {
    get(name) {
      if (name === 'logger') return { info() {}, warn() {}, error() {} };
      return undefined;
    },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  const disposers = installImBridge(ctx);
  ok('已安装 approval/request 监听', typeof listeners.get('approval/request') === 'function');

  const buttonsOf = (card) => {
    const out = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.tag === 'button' && node.value?.action) out.push(node);
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(walk);
        else walk(value);
      }
    };
    walk(card);
    return out;
  };
  const makeRequest = (title) => ({
    agent: { id: 'sess-perm', session: { id: 'sess-perm', title, header: { cwd: ws } } },
    toolName: 'bash',
    reason: '需要写 .harness',
    displayReason: { zh: '允许本次操作使用 danger-full-access 权限' },
  });
  const waitCard = async (from) => {
    for (let i = 0; i < 100 && sent.length <= from; i += 1) await new Promise((r) => setTimeout(r, 10));
    return sent[from];
  };

  let before = sent.length;
  const allowPromise = listeners.get('approval/request')(makeRequest('权限-允许'), async () => 'unavailable');
  const allowCard = await waitCard(before);
  const allowButtons = buttonsOf(allowCard);
  ok('权限审批发送飞书卡片并带工具/原因', allowCard && allowButtons.length === 2 && JSON.stringify(allowCard).includes('danger-full-access') && JSON.stringify(allowCard).includes('bash'));
  ok('权限卡片按钮为「允许一次 / 拒绝」', allowButtons[0].text.content === '允许一次' && allowButtons[1].text.content === '拒绝');
  actionHandler({ operator: { open_id: 'ou_test' }, action: { value: { action: allowButtons[0].value.action } } });
  ok('飞书「允许一次」→ allowed-once', (await allowPromise) === 'allowed-once');

  before = sent.length;
  const rejectPromise = listeners.get('approval/request')(makeRequest('权限-拒绝'), async () => 'unavailable');
  const rejectCard = await waitCard(before);
  const rejectButtons = buttonsOf(rejectCard);
  actionHandler({ operator: { open_id: 'ou_test' }, action: { value: { action: rejectButtons[1].value.action } } });
  ok('飞书「拒绝」→ rejected', (await rejectPromise) === 'rejected');

  before = sent.length;
  const webPromise = listeners.get('approval/request')(makeRequest('权限-Web先答'), async () => {
    await new Promise((r) => setTimeout(r, 50));
    return 'rejected';
  });
  await waitCard(before);
  const webOutcome = await webPromise;
  ok('Web 先答 → 返回 Web 结果并撤飞书卡片', webOutcome === 'rejected' && JSON.stringify(sent.slice(before)).includes('已在 DSH 处理'));

  for (const dispose of disposers) if (typeof dispose === 'function') dispose();
  registerTransport('feishu', previousTransport ?? (() => fakeTransport));
}

// ------------------------------------------------------------- 本机配置路由
section('本机配置面板：GET 扫描 + POST 确认');
{
  const { registerPanelApi } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const { EventEmitter } = await import('node:events');
  const ws = mkws();
  cleanups.push(ws);
  const repo = path.join(ws, 'services/backend');
  fs.mkdirSync(repo, { recursive: true });
  git('init -b dev', repo);
  fake(ws, 'services/backend/.gitignore', 'application-local.properties\n');
  fake(ws, 'services/backend/application-local.properties', 'local=true\n');
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [{ name: 'backend', path: 'services/backend', role: 'backend', branch: 'dev' }] }));
  const routes = new Map();
  const webServer = {
    exact: routes, prefixes: new Map(),
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
  };
  const registry = { list: () => [{ id: 'ws-local', path: ws, title: 'local', sessionIds: [] }] };
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
  };
  const disposers = registerPanelApi(ctx);
  const route = routes.get('/harness-kit/local');
  const response = () => ({ code: 0, body: null, writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } });
  const getRes = response();
  await route.handler({ method: 'GET', url: '/harness-kit/local?workspace=ws-local' }, getRes);
  const candidates = getRes.body?.sources?.[0]?.candidates ?? [];
  ok('GET 本机配置返回候选', getRes.code === 200 && candidates.some((c) => c.path === 'application-local.properties' && c.pending));
  const req = new EventEmitter();
  req.method = 'POST'; req.url = '/harness-kit/local';
  const postRes = response();
  const pending = route.handler(req, postRes);
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify({ workspace: 'ws-local', repo: 'backend', action: 'approve', paths: ['application-local.properties'] })));
    req.emit('end');
  });
  await pending;
  ok('POST 本机配置不再报未知工作区', postRes.code === 200 && postRes.body?.ok === true);
  ok('POST 确认写入本机清单', JSON.parse(fs.readFileSync(path.join(ws, '.harness/local/local-files.json'), 'utf8')).sources.backend.approved.includes('application-local.properties'));
  disposers.forEach((d) => d());
}
// ------------------------------------------------------------- 任务运行统计
section('任务运行统计：会话树、token、覆盖率、归档快照');
{
  const { collectTaskMetrics, writeTaskMetrics, readLatestTaskMetrics } = await import(path.join(bundleRoot, 'kernel/metrics.js'));
  const { recordTaskSession, readTaskSessions } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
  const ws = mkws();
  cleanups.push(ws);
  recordTaskSession(ws, 'metric-task', 's-pm');
  fake(ws, '.harness/local/context-compact.json', JSON.stringify({ 'metric-task': { at: '2026-11-28T09:00:00.000Z', before: 300_000, folded: 120_000 } }));
  recordTaskSession(ws, 'hist-task', 's1');
  recordTaskSession(ws, 'hist-task', 's2');
  const hist = readTaskSessions(ws)['hist-task'];
  ok('会话绑定保留历史并去重', hist.sessionId === 's2' && hist.sessions.length === 2 && hist.sessions[1].id === 's2');
  const events = {
    's-pm': [
      { type: 'request/header', time: 1000, data: { header: { config: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' } } } },
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'assistant/message', time: 2000, data: { message: { source: { provider: 'deepseek', model: 'chat' } }, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, reasoningTokens: 5 } } },
      { type: 'tool/call', time: 2100, data: {} },
      { type: 'tool/result', time: 2200, data: { error: { code: 'x' } } },
      { type: 'tool/call', time: 2250, data: { name: 'ask_user_question', callId: 'q1' } },
      { type: 'tool/call', time: 2300, data: { name: 'ask_user_question', callId: 'q2' } },
      // 两个提问并行等待：重叠区间只能扣一次。
      { type: 'tool/result', time: 2800, data: { message: { toolCallId: 'q2' } } },
      { type: 'tool/result', time: 2950, data: { message: { toolCallId: 'q1' } } },
      { type: 'turn/end', time: 3000, data: { turn: 1 } },
      { type: 'subagent/catalog', time: 1500, data: { childId: 's-child', label: 'Dev' } },
    ],
    's-child': [
      { seq: 0, type: 'assistant/message', time: 3000, data: { message: { source: { provider: 'p2', model: 'm2' } }, usage: { inputTokens: 999, outputTokens: 999 } } },
      { type: 'request/header', time: 4000, data: { header: { config: { provider: 'p2', model: 'm2', reasoningEffort: 'low' } } } },
      { type: 'turn/start', time: 4000, data: { turn: 1 } },
      { type: 'assistant/message', time: 4500, data: { message: { source: { provider: 'p2', model: 'm2' } }, usage: { inputTokens: 50, outputTokens: 10 } } },
      { type: 'turn/end', time: 5000, data: { turn: 1 } },
    ],
  };
  const sessionQuery = {
    traceSession: async (id) => {
      if (id === 's-pm') return { target: { header: { id: 's-pm' } }, descendants: [{ session: { header: { id: 's-child' } }, descendants: [] }] };
      if (id === 's-child') return { target: { header: { id: 's-child' } }, descendants: [] };
      throw new Error('missing');
    },
    readSession: async (id) => ({ session: { id }, inheritedEventCount: id === 's-child' ? 1 : 0, events: events[id] ?? [] }),
    inspectSession: async (id, read) => read({ header: { id } }),
  };
  const tokenMeter = { contextPressure: () => ({ pressureTokens: 50, contextWindow: 100 }) };
  const llm = {
    listProviders: () => [{ id: 'deepseek' }, { id: 'p2' }],
    listModels: async (id) => id === 'deepseek'
      ? [{ id: 'chat', name: 'DeepSeek Chat' }]
      : [{ id: 'm2', name: '  ' }],
  };
  const m = await collectTaskMetrics(ws, { sources: [] }, 'metric-task', { sessionQuery, tokenMeter, llm });
  ok('metrics 带最近压缩记录',
    m.compaction?.folded === 120_000 && m.compaction?.before === 300_000 && !('profile' in m));
  ok('metrics 带本工作区压缩预算（默认 20 万 / 开）',
    m.context?.autoCompact === true && m.context?.budget === 200_000 && m.context?.turnStartCompact === false);
  ok('统计覆盖 PM + 子会话且顺序稳定', m.coverage === 'complete' && m.agents.length === 2 && m.agents[0].label === 'PM' && m.agents[1].label === 'Dev');
  ok('统计汇总 provider/model/effort', m.agents[0].provider === 'deepseek' && m.agents[0].model === 'chat' && m.agents[0].reasoningEffort === 'high' && m.agents[1].provider === 'p2');
  ok('运行统计记录模型名，空名回退模型 id',
    m.agents[0].modelName === 'DeepSeek Chat' && m.agents[0].model === 'chat'
    && m.agents[1].modelName === 'm2' && m.agents[1].model === 'm2');
  ok('统计 token 分项与合计', m.agents[0].inputTokens === 100 && m.agents[0].outputTokens === 20 && m.agents[0].cacheReadTokens === 40 && m.agents[0].totalTokens === 120 && m.totals.totalTokens === 180);
  ok('未缓存输入 = inputTokens（DSH 口径：缓存另计）', m.agents[0].uncachedInputTokens === 100 && m.totals.uncachedInputTokens === 150);
  ok('缓存命中率 = 缓存读取 ÷（未缓存+缓存读取）', Math.abs(m.agents[0].cacheHitRate - 40 / 140) < 1e-9 && m.agents[0].cacheReported === true);
  ok('未上报缓存的会话命中率 null（区分 0% 与不上报）', m.agents[1].cacheReported === false && m.agents[1].cacheHitRate === null);
  ok('合计命中率按总输入加权', m.totals.cacheReported === true && Math.abs(m.totals.cacheHitRate - 40 / 190) < 1e-9);
  ok('统计轮次/耗时/失败', m.totals.turns === 2 && m.totals.activeDurationMs === 2300 && m.totals.toolFailures === 1 && m.agents[0].contextPressure === 0.5);
  ok('ask_user_question 等用户回答不算活跃、单列 userWaitMs（重叠等待只扣一次）',
    m.agents[0].activeDurationMs === 1300 && m.agents[0].userWaitMs === 700
    && m.totals.userWaitMs === 700 && m.agents[0].wallClockMs === 2000);
  // DSH 0.3.x 删除 inspectSession：冷会话改读 observeSession 的 contextPressure 投影
  let disposed030 = false;
  const query030 = {
    ...sessionQuery,
    inspectSession: async () => ({ pressureTokens: 90, contextWindow: 100 }),
    observeSession: async () => ({
      projections: { values: { contextPressure: { pressureTokens: 30, contextWindow: 100 } } },
      [Symbol.dispose]: () => { disposed030 = true; },
    }),
  };
  const m030 = await collectTaskMetrics(ws, { sources: [] }, 'metric-task', { sessionQuery: query030, tokenMeter });
  ok('0.3.x 冷会话优先读 observeSession 投影（并释放租约）', m030.agents[0].contextPressure === 0.3 && disposed030 === true);
  // 行顺序必须跟实际启动先后（首次活动时间）一致；原来的字母序会把 ZZZ 排到 AAA 后面。
  recordTaskSession(ws, 'order-task', 'ord-pm');
  const orderEvents = {
    'ord-pm': [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'assistant/message', time: 1100, data: { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 1 } } },
      { type: 'subagent/catalog', time: 1500, data: { childId: 'ord-z', label: 'ZZZ 先启动' } },
      { type: 'subagent/catalog', time: 1600, data: { childId: 'ord-a', label: 'AAA 后启动' } },
      { type: 'turn/end', time: 1700, data: { turn: 1 } },
    ],
    'ord-z': [
      { type: 'turn/start', time: 2000, data: { turn: 1 } },
      { type: 'assistant/message', time: 2100, data: { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 1 } } },
      { type: 'turn/end', time: 2200, data: { turn: 1 } },
    ],
    'ord-a': [
      { type: 'turn/start', time: 3000, data: { turn: 1 } },
      { type: 'assistant/message', time: 3100, data: { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 1 } } },
      { type: 'turn/end', time: 3200, data: { turn: 1 } },
    ],
  };
  const orderQuery = {
    traceSession: async (id) => {
      if (id === 'ord-pm') {
        return {
          target: { header: { id: 'ord-pm' } },
          descendants: [
            { session: { header: { id: 'ord-z' } }, descendants: [] },
            { session: { header: { id: 'ord-a' } }, descendants: [] },
          ],
        };
      }
      return { target: { header: { id } }, descendants: [] };
    },
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: orderEvents[id] ?? [] }),
  };
  const ordered = await collectTaskMetrics(ws, { sources: [] }, 'order-task', { sessionQuery: orderQuery });
  ok('运行记录按实际启动顺序（首次事件时间）排，不再按 label 字母序',
    ordered.agents.map((a) => a.label).join('|') === 'PM|ZZZ 先启动|AAA 后启动');
  ok('墙钟合计取跨会话跨度（PM 1000→子会话 5000），不对并行各行求和',
    m.totals.wallClockSpanMs === 4000 && m.totals.wallClockMs === 3000);
  ok('统计不携带原始 session id / 正文', !JSON.stringify(m).includes('s-pm') && !JSON.stringify(m).includes('s-child') && !JSON.stringify(m).includes('assistant/message'));
  const written = writeTaskMetrics(ws, 'metric-task', 'R0', m);
  const file = path.join(ws, '.harness/deliverables/_archive/metric-task/metrics/R0.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('归档统计快照写入 metrics/R0.json', fs.existsSync(file) && saved.task === 'metric-task' && saved.round === 'R0' && saved.coverage === 'complete');
  ok('归档快照保留压缩记录', saved.compaction?.folded === 120_000);
  ok('同一轮统计不覆盖', writeTaskMetrics(ws, 'metric-task', 'R0', { ...m, coverage: 'partial' }).skipped === true && JSON.parse(fs.readFileSync(file, 'utf8')).coverage === 'complete');
  ok('历史任务可读最新归档统计', readLatestTaskMetrics(ws, 'metric-task')?.round === 'R0' && readLatestTaskMetrics(ws, 'missing') === null);
  const empty = await collectTaskMetrics(ws, { sources: [] }, 'none', {});
  ok('无会话绑定 → unavailable', empty.coverage === 'unavailable' && empty.agents.length === 0);
  // currentSession 可能是轻量快照（header + events），不是带 snapshotEvents() 的 Session；
  // 归档时若还没有绑定，也必须能采到 usage，而不是写全 0 stub。
  const currentEvents = [
    { type: 'request/header', time: 1000, data: { header: { config: { provider: 'deepseek', model: 'flash', reasoningEffort: 'high' } } } },
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'assistant/message', time: 2000, data: { message: { source: { provider: 'deepseek', model: 'flash' } }, usage: { inputTokens: 7, outputTokens: 3 } } },
    { type: 'turn/end', time: 3000, data: { turn: 1 } },
  ];
  const live = await collectTaskMetrics(ws, { sources: [] }, 'live-task', {
    currentSession: { id: 's-live', header: { id: 's-live' }, events: currentEvents },
  });
  ok('currentSession 轻量快照可采到 token', live.coverage === 'partial' && live.agents[0]?.label === 'PM' && live.totals.totalTokens === 10);
  recordTaskSession(ws, 'ghost-task', 's-ghost');
  const fallback = await collectTaskMetrics(ws, { sources: [] }, 'ghost-task', {
    sessionQuery: { readSession: async () => { throw new Error('missing'); } },
    currentSession: { id: 's-live', header: { id: 's-live' }, events: currentEvents },
  });
  ok('绑定会话不可读 → 回退当前会话', fallback.coverage === 'partial' && fallback.totals.totalTokens === 10 && fallback.notes.some((x) => x.includes('回退当前会话')));
  // 空壳判定（2026-12-01 Windows 归档实测）：采集时取不到 sessionQuery，只能退回一个空会话，
  // 快照 token 全 0。不能写 partial 冒充「任务没干活」——应标 unavailable 并给可执行说明。
  const shell = await collectTaskMetrics(ws, { sources: [] }, 'ghost-task', {
    currentSession: { id: 's-empty', header: { id: 's-empty' }, events: [] },
  });
  ok('零 usage 回退 → unavailable + 可执行说明（不写 partial 空壳）',
    shell.coverage === 'unavailable' && shell.totals.totalTokens === 0
    && shell.notes.some((x) => x.includes('重跑 `/hk-archive`')));
}
// --------------------------------- 任务时间窗：老会话串任务（2026-12-09 事故）
section('任务运行统计：任务时间窗裁剪、PM 归属与归档不抢绑定');
{
  const { collectTaskMetrics, taskWindowStart, eventsInTaskWindow, pickPmSessionId } = await import(path.join(bundleRoot, 'kernel/metrics.js'));
  const { recordTaskSession, recordTaskSessionIfUnbound, readTaskSessions } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
  const ws = mkws();
  cleanups.push(ws);
  const T0 = Date.parse('2026-12-09T01:28:15.232Z');
  fake(ws, '.harness/tasks/claims.json', `${JSON.stringify({ task: 'win-task', by: 'leo', ts: '2026-12-09T01:28:15.232Z' })}\n`);
  ok('任务时间窗优先取 claims 首次认领时间', taskWindowStart(ws, 'win-task') === T0);
  ok('窗口裁剪丢弃创建前事件、保留无时间事件',
    eventsInTaskWindow([{ time: T0 - 1 }, { time: T0 }, { type: 'x' }], T0).length === 2);
  ok('归档不覆盖已有主会话（只在未绑定时登记）',
    recordTaskSessionIfUnbound(ws, 'fresh-task', 's1') === true
    && readTaskSessions(ws)['fresh-task'].sessionId === 's1'
    && recordTaskSessionIfUnbound(ws, 'fresh-task', 's2') === false
    && readTaskSessions(ws)['fresh-task'].sessionId === 's1');
  // 事故现场：任务创建在 s-real（09:28），归档命令落在 11-18 开的老会话 s-old（主绑定被覆盖），
  // s-old 还带 13 个历史子代理。若只按绑定表统计，会把 21 天历史全算进本次任务。
  recordTaskSession(ws, 'win-task', 's-real');
  recordTaskSession(ws, 'win-task', 's-old');
  const day = 86_400_000;
  const events = {
    's-old': [
      { seq: 1, type: 'assistant/message', time: T0 - 5 * day, data: { usage: { inputTokens: 1000, outputTokens: 1000 } } },
      { seq: 2, type: 'command/run', time: T0 + 800, data: { name: 'hk-archive' } },
    ],
    's-old-child': [
      { seq: 1, type: 'assistant/message', time: T0 - 4 * day, data: { usage: { inputTokens: 500, outputTokens: 500 } } },
    ],
    's-real': [
      { seq: 1, type: 'assistant/message', time: T0 + 60_000, data: { usage: { inputTokens: 10, outputTokens: 5 } } },
      { seq: 2, type: 'tool/call', time: T0 + 61_000, data: { name: 'read' } },
      { seq: 3, type: 'tool/result', time: T0 + 62_000, data: {} },
    ],
  };
  const sessionQuery = {
    traceSession: async (id) => {
      if (id === 's-old') return { target: { header: { id: 's-old' } }, descendants: [{ session: { header: { id: 's-old-child' } }, descendants: [] }] };
      return { target: { header: { id } }, descendants: [] };
    },
    readSession: async (id) => ({ session: { id }, inheritedEventCount: 0, events: events[id] ?? [] }),
  };
  const m = await collectTaskMetrics(ws, { sources: [] }, 'win-task', { sessionQuery });
  ok('老会话的历史不计入任务（只剩窗口内用量）',
    m.totals.totalTokens === 15 && m.totals.steps === 1 && m.totals.toolCalls === 1);
  ok('窗口内无活动的旧会话与历史子代理整行丢弃', m.agents.length === 1);
  ok('主绑定窗口内无活动时，真正的任务会话认作 PM', m.agents[0].label === 'PM' && m.agents[0].totalTokens === 15);
  ok('快照记录时间窗与裁剪会话数', m.window?.start === '2026-12-09T01:28:15.232Z' && m.window?.clippedSessions === 2);
  ok('pm 选择：主绑定活跃则保持', pickPmSessionId({ primaryId: 'a', rows: [{ id: 'a', firstTime: 2 }, { id: 'b', firstTime: 1 }], catalogIds: new Set() }) === 'a');
  ok('pm 选择：主绑定被裁掉取最早的非子代理会话',
    pickPmSessionId({ primaryId: 'x', rows: [{ id: 'b', firstTime: 5 }, { id: 'c', firstTime: 3 }], catalogIds: new Set(['c']) }) === 'b');
}
// ------------------------------------------------- 上下文成本诊断（面板只读卡）
section('上下文成本诊断：峰值/平均/超预算步数/压缩阈值');
{
  const { collectTaskMetrics, effectiveCompactionThreshold } = await import(path.join(bundleRoot, 'kernel/metrics.js'));
  const { recordTaskSession } = await import(path.join(bundleRoot, 'kernel/bindings.js'));
  // DSH 0.4 阈值公式 floor(min(W×ratio, W−headroom))，ratio 0.9 / headroom 32K
  const t1 = effectiveCompactionThreshold({ contextWindow: 1_048_576, maxOutputTokens: 256_000 });
  ok('阈值按 W×0.9 计算，不再扣输出上限（1M → 943,718）',
    t1?.threshold === 943_718 && t1.byRatio === 943_718 && t1.byReserve === 1_015_808);
  const t2 = effectiveCompactionThreshold({ contextWindow: 131_072, maxOutputTokens: 8_192 });
  ok('小窗口被 headroom 压过（128K−32K=98,304 < 比例项 117,964）',
    t2?.threshold === 98_304 && t2.byRatio === 117_964 && t2.byReserve === 98_304);
  const t3 = effectiveCompactionThreshold({ contextWindow: 1_048_576, maxOutputTokens: 100_000 });
  ok('输出上限不参与大窗口阈值', t3?.threshold === 943_718);
  ok('缺上下文窗口 → 阈值未知', effectiveCompactionThreshold({}) === null);

  const ws = mkws();
  cleanups.push(ws);
  recordTaskSession(ws, 'ctx-task', 's-ctx');
  const ctxEvents = [
    { type: 'request/context', time: 100, data: { provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 1_048_576 } },
    { type: 'request/header', time: 100, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 256_000 } } } },
    { type: 'turn/start', time: 100, data: { turn: 1 } },
    { type: 'assistant/message', time: 200, data: { usage: { inputTokens: 20_000, outputTokens: 100, cacheReadTokens: 80_000 } } },
    { type: 'assistant/message', time: 300, data: { usage: { inputTokens: 30_000, outputTokens: 100, cacheReadTokens: 370_000 } } },
    { type: 'assistant/message', time: 400, data: { usage: { inputTokens: 40_000, outputTokens: 100, cacheReadTokens: 460_000 } } },
    { type: 'turn/end', time: 500, data: { turn: 1 } },
  ];
  const sessionQuery = {
    traceSession: async (id) => ({ target: { header: { id } }, descendants: [] }),
    readSession: async (id) => ({ session: { id }, events: id === 's-ctx' ? ctxEvents : [] }),
  };
  const ctxLlm = {
    listProviders: () => [{ id: 'deepseek-official' }],
    listModels: async () => [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
  };
  const m = await collectTaskMetrics(ws, { sources: [] }, 'ctx-task', { sessionQuery, llm: ctxLlm });
  ok('单步上下文 = 未缓存 + 缓存读取，峰值取最大',
    m.agents[0].contextSteps === 3 && m.agents[0].peakContextTokens === 500_000);
  ok('平均上下文按步加权', m.agents[0].avgContextTokens === Math.round((100_000 + 400_000 + 500_000) / 3));
  ok('超预算步数按工作区预算统计（窗口 20% = 209,715）',
    m.agents[0].contextBudgetTokens === 209_715 && m.agents[0].contextOverBudgetSteps === 2
    && m.totals.contextOverBudgetSteps === 2 && m.totals.contextBudgetTokens === 209_715);
  ok('合计峰值取最大、平均不二次平均',
    m.totals.peakContextTokens === 500_000 && m.totals.avgContextTokens === Math.round(1_000_000 / 3));
  ok('路由容量写入 totals.route', m.totals.route?.contextWindow === 1_048_576
    && m.totals.route?.maxOutputTokens === 256_000 && m.totals.route?.model === 'deepseek-flash');
  ok('totals.route 同时带展示模型名', m.totals.route?.modelName === 'DeepSeek Flash');
  ok('totals.route 带 DSH 0.4 压缩阈值', m.totals.route?.compactionThreshold === 943_718 && m.totals.route?.thresholdRatio === 0.9);
  ok('上下文统计不携带 session id', !JSON.stringify(m).includes('s-ctx'));
}
// ------------------------------------------------ 探针与等待纪律（时间优化）
section('探针与等待纪律：probe.py 超时、Dev 探针限流、TE 轮内复用后端');
{
  const scripts = path.join(bundleRoot, 'packs/ai-coding/assets/scripts');
  const dev = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/agents/developer.md'), 'utf8');
  const te = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/agents/test-engineer.md'), 'utf8');
  ok('Dev 契约：整套 E2E 禁止、探针限 2 次且必须用 probe.py',
    dev.includes('probe.py') && dev.includes('同一脚本最多跑 2 次') && dev.includes('整套 E2E'));
  ok('Dev 契约：常规构建带 -o -q', dev.includes('`-o -q`'));
  ok('Dev 契约：提交只用本机身份，禁止 --author / 改 user.name',
    dev.includes('提交身份') && dev.includes('--author') && dev.includes('git config user.name'));
  ok('TE 契约：禁止 sleep 轮询、轮内复用后端',
    te.includes('wait_ready.py') && te.includes('禁止 sleep 轮询') && te.includes('轮内复用同一个后端'));
  ok('TE 契约：启动服务统一走 run-field（跨语言）并给出快速失败等待',
    te.includes('启动服务只走唯一执行入口') && te.includes('run-field') && te.includes('--fail-on')
    && te.includes('语言无关'));
  const disciplineSrc = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/rules/tool-discipline.md'), 'utf8');
  ok('工具纪律：启动优先 run-field，自己起进程用 --pid/--fail-on',
    disciplineSrc.includes('run-field <子工程名> start') && disciplineSrc.includes('--fail-on'));

  // wait_ready.py：进程已退出 / 日志命中致命标记 → 立即失败（不再盲等到超时）
  const waitScript = path.join(scripts, 'wait_ready.py');
  ok('wait_ready.py 支持 --pid 与 --fail-on（退出码 3）', (() => {
    const src = fs.readFileSync(waitScript, 'utf8');
    return src.includes('process_alive') && src.includes('--fail-on') && src.includes('退出码 3');
  })());
  {
    let code = 0;
    let out = '';
    try {
      out = execFileSync('python3', [waitScript, '--file', '/tmp/hk-wait-missing.log', '--grep', 'x',
        '--pid', '999999', '--timeout', '30'], { encoding: 'utf8' });
    } catch (e) {
      code = e.status ?? -1;
      out = String(e.stdout ?? '');
    }
    ok('进程已退出 → 立即失败（exit 3）', code === 3 && out.includes('exited before ready'));
  }
  {
    const log = path.join(os.tmpdir(), `hk-wait-fail-${process.pid}.log`);
    fs.writeFileSync(log, 'boot...\nAPPLICATION FAILED TO START\n', 'utf8');
    let code = 0;
    let out = '';
    try {
      out = execFileSync('python3', [waitScript, '--file', log, '--grep', 'Started',
        '--fail-on', 'APPLICATION FAILED TO START', '--timeout', '30'], { encoding: 'utf8' });
    } catch (e) {
      code = e.status ?? -1;
      out = String(e.stdout ?? '');
    }
    ok('日志命中致命标记 → 立即失败（exit 3）', code === 3 && out.includes('matched fatal marker'));
    fs.rmSync(log, { force: true });
  }

  const probe = path.join(scripts, 'probe.py');
  ok('probe.py 随包分发', fs.existsSync(probe) && fs.readFileSync(probe, 'utf8').includes('PROBE TIMEOUT'));
  const okJs = path.join(os.tmpdir(), `hk-probe-ok-${process.pid}.js`);
  const hangJs = path.join(os.tmpdir(), `hk-probe-hang-${process.pid}.js`);
  fs.writeFileSync(okJs, "console.log('hello');\n", 'utf8');
  fs.writeFileSync(hangJs, "setTimeout(() => console.log('never'), 20000);\n", 'utf8');
  try {
    const good = execFileSync('python3', [probe, okJs, '--timeout', '10'], { encoding: 'utf8' });
    ok('probe.py 正常跑完并回尾部日志', good.includes('hello') && good.includes('PROBE OK'));
    let code = 0;
    let out = '';
    try {
      out = execFileSync('python3', [probe, hangJs, '--timeout', '1'], { encoding: 'utf8' });
    } catch (e) {
      code = e.status ?? -1;
      out = String(e.stdout ?? '');
    }
    ok('probe.py 超时杀进程并返回 124', code === 124 && out.includes('PROBE TIMEOUT'));
  } finally {
    fs.rmSync(okJs, { force: true });
    fs.rmSync(hangJs, { force: true });
  }
}
// --------------------------------------------- HK 专属上下文压缩（不动全局配置）
section('HK 专属上下文压缩：覆盖 PM + Worker 会话、超预算才压、忙时跳过、有冷却');
{
  const { compactIdleSessions, readContextBudget, readCompactionRecord, readCompactionTick, DEFAULT_CONTEXT_BUDGET, MAX_PER_TICK } = await import(path.join(bundleRoot, 'kernel/compact.js'));
  const { recordTaskSession } = await import(path.join(bundleRoot, 'kernel/bindings.js'));

  ok('预算默认取窗口 20%，可绝对 token / 百分比覆盖，0 = 关闭',
    readContextBudget({}) === DEFAULT_CONTEXT_BUDGET
    && readContextBudget({}, 1_048_576) === Math.round(1_048_576 * 0.2)
    && readContextBudget({ contextBudget: 50_000 }) === 50_000
    && readContextBudget({ contextBudget: '10%' }, 1_000_000) === 100_000
    && readContextBudget({ contextBudget: '10%' }, null) === DEFAULT_CONTEXT_BUDGET
    && readContextBudget({ contextBudget: 0 }) === 0);

  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  fake(ws, '.harness/deliverables/t-ctx/proposal.md', '# 提案\n');
  recordTaskSession(ws, 't-ctx', 's-live');

  const pmAgent = { session: { id: 's-live', header: {} } };
  const workerAgent = { session: { id: 's-worker', header: { parentSession: 's-live' } } };
  const outsiderAgent = { session: { id: 's-outsider', header: {} } };
  const calls = [];
  const makeCtx = ({ pressure = 260_000, window = 1_048_576, fail = null } = {}) => {
    const compaction = {
      compactNow: async (a) => {
        calls.push(a.session.id);
        if (fail) throw new Error(fail);
        return { shadowedTokenCount: 120_000, summarySeq: 7 };
      },
    };
    const agents = { list: () => [pmAgent, workerAgent, outsiderAgent] };
    const meter = {
      contextPressure: (s) => ({ pressureTokens: pressure, contextWindow: window }),
    };
    return { get: (k) => ({ agents, compaction, tokenMeter: meter })[k] };
  };
  const registry = { list: () => [{ path: ws }] };

  const attempts = new Map();
  const r1 = await compactIdleSessions({ ctx: makeCtx(), registry, now: 1_000_000, attempts });
  ok('PM 会话与 Worker 会话都被覆盖，无关会话不碰',
    calls.includes('s-live') && calls.includes('s-worker') && !calls.includes('s-outsider')
    && r1.length === 2 && r1.every((x) => x.folded === 120_000));
  ok('压缩结果落本机记录（不含会话 id，累计次数/历史）', (() => {
    const rec = readCompactionRecord(ws, 't-ctx');
    return rec?.folded === 120_000 && rec?.before === 260_000 && rec?.count === 2
      && Array.isArray(rec.history) && rec.history.length === 2
      && rec.totalFolded === 240_000
      && !JSON.stringify(rec).includes('s-live');
  })());

  ok('空闲巡检留 30s 心跳（绑定/在线/已压都记数字）', (() => {
    const t = readCompactionTick(ws);
    return t?.bound === 1 && t?.owned === 2 && t?.over === 2 && t?.compacted === 2
      && typeof t?.at === 'string' && !JSON.stringify(t).includes('s-live');
  })());
  // 空闲巡检同样按会话取服务：根上下文没有也照压，心跳里记「会话级命中」
  {
    const scopedAgent = {
      session: { id: 's-live', header: {} },
      ctx: {
        get: (k) => ({
          compaction: { compactNow: async () => ({ shadowedTokenCount: 55_000, summarySeq: 9 }) },
          tokenMeter: { contextPressure: () => ({ pressureTokens: 300_000, contextWindow: 1_048_576 }) },
        })[k],
      },
    };
    const bareCtx = {
      get: (k) => ({
        agents: { list: () => [scopedAgent], get: () => scopedAgent },
        sessions: { get: () => undefined },
      })[k],
    };
    const scoped = await compactIdleSessions({ ctx: bareCtx, registry, now: 2_000_000, attempts: new Map() });
    const t = readCompactionTick(ws);
    ok('根上下文没有 compaction 时，用会话级服务照样压',
      scoped.length === 1 && scoped[0].folded === 55_000);
    ok('心跳记根级可见性 + 会话级命中数',
      t?.services?.agents === true && t?.services?.compaction === false
      && t?.agentServices?.compaction === 1 && t?.agentServices?.meter === 1);
  }
  const r2 = await compactIdleSessions({ ctx: makeCtx(), registry, now: 1_000_000 + 60_000, attempts });
  ok('冷却期内不重复压缩', calls.length === 2 && r2.length === 0);
  const r3 = await compactIdleSessions({ ctx: makeCtx(), registry, now: 1_000_000 + 11 * 60_000, attempts, maxPerTick: 1 });
  ok('单轮扫描有上限（maxPerTick=1 只压一个）', r3.length === 1 && calls.length === 3);

  const before = calls.length;
  const low = await compactIdleSessions({ ctx: makeCtx({ pressure: 150_000 }), registry, now: 9_000_000, attempts: new Map() });
  ok('未超预算不压缩（20 万以下）', calls.length === before && low.length === 0);

  const busy = await compactIdleSessions({
    ctx: makeCtx({ fail: 'agent "s-live" already has active work' }),
    registry,
    now: 9_100_000,
    attempts: new Map(),
  });
  ok('会话正忙（轮次进行中）静默跳过', busy.length === 0);
  ok('跳过时也记 lastAttempt=busy（0 次压缩要可观测）',
    readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'busy'
    && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.kind === 'idle');

  // 绑定会话不在线（Agent 被回收/关闭）+ 看板仍在跑 → 记 agent-offline，别装成「没检查」
  {
    fake(ws, '.harness/tasks/board.md', '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |\n|---|---|---|---|---|---|---|\n| t-ctx | IN_PROGRESS | refactor | R1 | - | 2026-11-30 | - |\n');
    const offlineCtx = {
      get: (k) => ({
        agents: { list: () => [], get: () => undefined },
        compaction: { compactNow: async () => null },
        tokenMeter: { contextPressure: () => ({ pressureTokens: 300_000, contextWindow: 1_048_576 }) },
      })[k],
    };
    const offline = await compactIdleSessions({ ctx: offlineCtx, registry, now: 9_800_000, attempts: new Map() });
    ok('绑定会话不在线且任务在跑 → 记 agent-offline',
      offline.length === 0 && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'agent-offline');
  }

  // 会话一直在轮内（compactNow 永远 busy）时，绝不能从 idle tick 带外调用 compactRegion：
  // agent loop 不 await 它，摘要期间的新事件会改写 surface，compaction/end 晚于
  // turn/end，留下「turn/end crosses an open compaction」，新版 DSH 会拒绝加载整个会话。
  // 忙时只记 busy；留给下一轮 step 1 的 pre-step（await）或空闲后的 tick。
  {
    const rich = {
      session: {
        id: 's-live',
        header: {},
        surface: { nodes: [1, 2, 3, 4, 5, 6] },
        ownEvents: () => [{ type: 'system/message', seq: 1 }, { type: 'turn/start', seq: 6 }],
      },
    };
    let regionCalls = 0;
    const busyCtx = {
      get: (k) => ({
        agents: { list: () => [rich], get: () => rich },
        compaction: {
          compactNow: async () => { throw new Error('manual compaction requires an idle agent'); },
          compactRegion: async () => { regionCalls += 1; return { shadowedTokenCount: 70_000 }; },
        },
        tokenMeter: { contextPressure: () => ({ pressureTokens: 300_000, contextWindow: 1_048_576 }) },
      })[k],
    };
    const rBusy = await compactIdleSessions({ ctx: busyCtx, registry, now: 9_900_000, attempts: new Map() });
    ok('忙时不从 idle tick 带外调用 compactRegion（等轮首 pre-step 或空闲再压）',
      rBusy.length === 0 && regionCalls === 0
      && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'busy');
  }

  const off = await compactIdleSessions({ ctx: { get: () => undefined }, registry, now: 9_200_000 });
  ok('缺 compaction 服务时安全返回空（非 web 组成）', off.length === 0);

  // 工作区级设置 .harness/local/context.json：随工作区、git 忽略、按机器各自覆盖
  {
    const { readContextSettings, writeContextSettings, autoCompactEnabled } = await import(path.join(bundleRoot, 'kernel/compact.js'));
    ok('无设置文件 → 空设置且默认启用',
      Object.keys(readContextSettings(ws)).length === 0 && autoCompactEnabled({}, readContextSettings(ws)) === true);
    writeContextSettings(ws, { autoCompact: false });
    ok('设置写入 .harness/local/context.json 且可读回',
      fs.existsSync(path.join(ws, '.harness/local/context.json')) && readContextSettings(ws).autoCompact === false);
    ok('autoCompact=false 视为关闭', autoCompactEnabled({}, readContextSettings(ws)) === false);
    ok('用户级 true 可覆盖 kit.json 的 false（用户级 > kit）',
      autoCompactEnabled({ autoCompact: false }, { autoCompact: true }) === true);
    writeContextSettings(ws, { autoCompact: true, budget: '50%' });
    ok('工作区预算覆盖 kit.json 默认',
      readContextBudget({ contextBudget: 80_000 }, 1_000_000, readContextSettings(ws)) === 500_000
      && readContextBudget({}, 1_000_000, {}) === 200_000);
    let threw = false;
    try { writeContextSettings(ws, { budget: 'abc' }); } catch { threw = true; }
    ok('非法预算被拒绝', threw === true);
    const callsBefore = calls.length;
    writeContextSettings(ws, { autoCompact: false });
    const skipped = await compactIdleSessions({ ctx: makeCtx(), registry, now: 9_500_000, attempts: new Map() });
    ok('工作区关闭后整区跳过', skipped.length === 0 && calls.length === callsBefore);
    writeContextSettings(ws, { autoCompact: true, budget: '50%' });
    const under = await compactIdleSessions({ ctx: makeCtx(), registry, now: 9_600_000, attempts: new Map() });
    ok('预算 50%（52.4 万）> 26 万 → 不压', under.length === 0 && calls.length === callsBefore);
    fs.rmSync(path.join(ws, '.harness/local/context.json'), { force: true });
  }

  // 压缩后到下一次请求之间 contextPressure 仍是旧的高值：2026-12-10 R5 实测 09:14 压完
  // 222K → 75K，09:24 冷却一过守卫仍看到 222K，又调了一次 compactNow，可折叠的只剩
  // 上一份摘要本身（folded 3,393 ≈ 13,000 字符摘要）。守卫改为 surface 实测 + 「没有
  // 新的 assistant 产出就不再压」。
  {
    const log = [{ type: 'assistant/message', seq: 2 }, { type: 'turn/start', seq: 5 }];
    const agent = {
      session: { id: 's-live', header: {}, surface: { nodes: [1, 2, 3, 4, 5] }, ownEvents: () => log },
    };
    const made = [];
    const measured = { total: 60_000 };
    const guardCtx = {
      get: (k) => ({
        agents: { list: () => [agent], get: () => agent },
        compaction: { compactNow: async () => { made.push(1); return { shadowedTokenCount: 10_000 }; } },
        tokenMeter: {
          contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }),
          measure: () => ({ totalTokens: measured.total }),
        },
      })[k],
    };
    const compacted = new Map();
    const g1 = await compactIdleSessions({
      ctx: guardCtx, registry, now: 5_000_000, attempts: new Map(), lastCompacted: compacted,
    });
    ok('守卫用 surface 实测：上次请求 26 万但 surface 只剩 6 万 → 不压',
      g1.length === 0 && made.length === 0);
    measured.total = 260_000;
    const g2 = await compactIdleSessions({
      ctx: guardCtx, registry, now: 5_000_000 + 11 * 60_000, attempts: new Map(), lastCompacted: compacted,
    });
    ok('surface 真超预算时照压', g2.length === 1 && made.length === 1);
    const g3 = await compactIdleSessions({
      ctx: guardCtx, registry, now: 5_000_000 + 22 * 60_000, attempts: new Map(), lastCompacted: compacted,
    });
    ok('压完没有新的 assistant 产出 → 不再重复压（否则摘要再摘要）',
      g3.length === 0 && made.length === 1);
    log.push({ type: 'assistant/message', seq: 9 });
    const g4 = await compactIdleSessions({
      ctx: guardCtx, registry, now: 5_000_000 + 33 * 60_000, attempts: new Map(), lastCompacted: compacted,
    });
    ok('有新产出后允许再压', g4.length === 1 && made.length === 2);
  }

  // 轮首压缩：空闲看门狗覆盖不到「父会话立刻又派活」，在子会话第一步之前补一次
  {
    const { selectTurnStartRange, compactAtTurnStart, writeContextSettings, readCompactionRecord, latestCompactionAttempt, attemptKey } = await import(path.join(bundleRoot, 'kernel/compact.js'));
    const session = (nodes, turnStartSeq, id = 's-live', headType = 'system/message') => {
      const events = [
        { type: headType, seq: nodes[0] },
        { type: 'turn/start', seq: turnStartSeq },
      ];
      return {
        id,
        header: { cwd: ws },
        surface: { nodes },
        ownEvents: () => events,
        eventAt: (seq) => events.find((e) => Number(e?.seq) === Number(seq)),
      };
    };
    ok('轮首区间 = 最后一个 turn/start 之前的节点，且系统提示节点（node 0）不进区间',
      // 2026-12-10 09:42 R5 子会话实测抛过 "node 0 holds the system prompt"：
      // DSH 只允许 system/message 覆盖 node 0，轮首压缩的区间必须从它之后开始。
      JSON.stringify(selectTurnStartRange(session([1, 2, 3, 4, 5, 6], 6))) === JSON.stringify({ start: 2, end: 5 }));
    ok('node 0 不是系统提示时保持从 node 0 开始',
      JSON.stringify(selectTurnStartRange(session([1, 2, 3, 4, 5, 6], 6, 's-live', 'user/message')))
      === JSON.stringify({ start: 1, end: 5 }));
    ok('node 0 事件读不到时按系统提示处理（宁可少折一个节点也不抛错）',
      JSON.stringify(selectTurnStartRange({
        id: 's-live', header: { cwd: ws }, surface: { nodes: [1, 2, 3, 4, 5, 6] }, ownEvents: () => [{ type: 'turn/start', seq: 6 }],
      })) === JSON.stringify({ start: 2, end: 5 }));
    ok('已压缩检查点（seq 新、位置在前）被排除',
      JSON.stringify(selectTurnStartRange(session([100, 1, 2, 3, 4, 5], 5))) === JSON.stringify({ start: 1, end: 4 }));
    ok('节点太少 → 不选区间', selectTurnStartRange(session([1, 2, 3], 3)) === null);

    const regionCalls = [];
    const ctx = {
      get: (k) => ({
        compaction: { compactRegion: async (s, e) => { regionCalls.push([s, e]); return { shadowedTokenCount: 90_000 }; } },
        tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
      })[k],
    };
    const agent = { session: session([1, 2, 3, 4, 5, 6], 6) };
    ok('轮首压缩默认关闭', (await compactAtTurnStart({ ctx, agent, ws })) === null && regionCalls.length === 0);
    ok('默认关闭也落记录（disabled，不再静默）',
      readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'disabled');
    writeContextSettings(ws, { turnStartCompact: true });
    const on = await compactAtTurnStart({ ctx, agent, ws });
    ok('开启后按区间压缩一次',
      on?.shadowedTokenCount === 90_000 && regionCalls.length === 1
      && regionCalls[0][0] === 2 && regionCalls[0][1] === 5);
    ok('压缩成功记 lastAttempt（原因 compacted + 折叠数）',
      readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'compacted'
      && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.folded === 90_000);

    // 轮首同一条规则：上一轮刚压过，surface 已经小了，不能再按「上一请求的旧用量」压一次。
    {
      const ctxMeasured = {
        get: (k) => ({
          compaction: { compactRegion: async () => ({ shadowedTokenCount: 90_000 }) },
          tokenMeter: {
            contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }),
            measure: () => ({ totalTokens: 60_000 }),
          },
        })[k],
      };
      const fresh = await compactAtTurnStart({ ctx: ctxMeasured, agent, ws });
      ok('轮首守卫用 surface 实测（旧用量 26 万 / 实测 6 万 → below-budget，不再压）',
        fresh === null
        && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'below-budget'
        && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.before === 60_000);
    }

    // agent/pre-step 的契约只有 { id }：必须从 agents 注册表换回完整 Agent 再压，
    // 否则读不到 session（2026-11-30 实测：轮首压缩整条静默失效）。
    {
      const full = { session: session([1, 2, 3, 4, 5, 6], 6) };
      const seen = [];
      const ctxId = {
        get: (k) => ({
          agents: { get: (id) => (id === 's-live' ? full : undefined) },
          compaction: { compactRegion: async (s, e, a) => { seen.push(a === full); return { shadowedTokenCount: 88_000 }; } },
          tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
        })[k],
      };
      const viaId = await compactAtTurnStart({ ctx: ctxId, agent: { id: 's-live' }, ws });
      ok('payload 只带 id 时先解析完整 Agent 再压', viaId?.shadowedTokenCount === 88_000 && seen[0] === true);
      const ghost = await compactAtTurnStart({ ctx: ctxId, agent: { id: 's-gone' }, ws });
      ok('注册表里找不到该会话时安全跳过', ghost === null && seen.length === 1);
      // 没有任务绑定时也要留痕：旧版 `if (!task) return` 会把记录整条丢掉，
      // 「检查过」和「钩子没跑」在本机文件里长得一模一样（2026-12-03 事故）。
      const goneKey = attemptKey(null, 's-gone');
      const goneRec = readCompactionRecord(ws, goneKey);
      ok('解析不到会话也留痕（键退回会话指纹，不落原始 id）',
        goneRec?.lastAttempt?.reason === 'no-session'
        && String(goneKey).startsWith('session:')
        && !JSON.stringify(goneRec).includes('s-gone'));
    }

    // 服务只在「会话自己的 ctx」可见（compaction 按上下文加载）：根上下文取不到时
    // 旧版 inject 门控会让钩子永不注册（2026-12-09 复盘：心跳一直 services:false）。
    {
      const { resolveServices } = await import(path.join(bundleRoot, 'kernel/compact.js'));
      const agentScope = {
        get: (k) => ({
          compaction: { compactRegion: async () => ({ shadowedTokenCount: 77_000 }) },
          tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
        })[k],
      };
      const bareRoot = { get: () => undefined };
      const svc = resolveServices(bareRoot, { session: { header: { cwd: ws } }, ctx: agentScope });
      const none = resolveServices(bareRoot, {});
      ok('resolveServices 两个作用域都没有时返回全 null',
        none.compaction === null && none.meter === null && none.agents === null);

      // DSH standard 预设把 compaction 放在 isolate 组里：根上下文和 agent.ctx 都看不到，
      // 只有 agentPresets.serviceFor(agent, 'compaction') 能拿到。实测依据见
      // dsh-web-app/presets/standard.patch.yml 的 isolate: { compaction: true }。
      {
        const presetCompaction = { compactRegion: async () => ({ shadowedTokenCount: 66_000 }) };
        const scopedRoot = {
          get: (k) => ({
            agents: { get: () => ({ session: { id: 's-live' }, ctx: { get: () => undefined } }) },
            agentPresets: { serviceFor: (a, name) => (name === 'compaction' ? presetCompaction : undefined) },
            tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
          })[k],
        };
        const agentWithCtx = { session: { id: 's-live', header: { cwd: ws } }, ctx: { get: () => undefined } };
        const viaPreset = resolveServices(scopedRoot, agentWithCtx);
        ok('预设作用域的 compaction 经 serviceFor 取到，并记下来源',
          viaPreset.compaction === presetCompaction && viaPreset.source.compaction === 'preset');
        const res2 = await compactAtTurnStart({
          ctx: scopedRoot,
          agent: {
            session: {
              id: 's-live', header: { cwd: ws }, surface: { nodes: [1, 2, 3, 4, 5, 6] },
              ownEvents: () => [{ type: 'turn/start', seq: 6 }],
            },
            ctx: { get: () => undefined },
          },
          ws,
        });
        ok('只有预设作用域有 compaction 时也能压缩',
          res2?.shadowedTokenCount === 66_000
          && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'compacted');
      }
      {
        // 服务全缺时记录带「试过哪些作用域」，便于下次定位
        const onlyMeter = {
          get: (k) => ({
            agentPresets: { serviceFor: () => undefined },
            tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
          })[k],
        };
        await compactAtTurnStart({
          ctx: onlyMeter,
          agent: {
            session: {
              id: 's-live', header: { cwd: ws }, surface: { nodes: [1, 2, 3, 4, 5, 6] },
              ownEvents: () => [{ type: 'turn/start', seq: 6 }],
            },
          },
          ws,
        });
        const rec = readCompactionRecord(ws, 't-ctx')?.lastAttempt;
        ok('service-missing 记录试过的作用域',
          rec?.reason === 'service-missing' && rec?.serviceSource?.meter === 'root');
      }
      ok('根上下文取不到、会话上下文取得到 → 走会话服务',
        !!svc.compaction && !!svc.meter);
      const res = await compactAtTurnStart({
        ctx: bareRoot,
        agent: { session: { id: 's-live', header: { cwd: ws }, surface: { nodes: [1, 2, 3, 4, 5, 6] }, ownEvents: () => [{ type: 'turn/start', seq: 6 }] }, ctx: agentScope },
        ws,
      });
      ok('根上下文没有 compaction 也能压缩（会话级服务）',
        res?.shadowedTokenCount === 77_000 && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'compacted');

      // 两个上下文都没有时，记录里点名缺哪个服务
      await compactAtTurnStart({
        ctx: { get: () => undefined },
        agent: { session: { id: 's-live', header: { cwd: ws }, surface: { nodes: [1, 2, 3, 4, 5, 6] }, ownEvents: () => [{ type: 'turn/start', seq: 6 }] } },
        ws,
      });
      const miss = readCompactionRecord(ws, 't-ctx')?.lastAttempt;
      ok('服务全缺时记 service-missing 并点名 compaction/meter',
        miss?.reason === 'service-missing' && miss?.services?.compaction === false && miss?.services?.meter === false);
    }

    // 未超预算 / 出错也要留痕，不能只有成功时才有记录
    const lowCtx = {
      get: (k) => ({
        compaction: { compactRegion: async () => ({ shadowedTokenCount: 1 }) },
        tokenMeter: { contextPressure: () => ({ pressureTokens: 150_000, contextWindow: 1_048_576 }) },
      })[k],
    };
    await compactAtTurnStart({ ctx: lowCtx, agent, ws });
    ok('未超预算记 lastAttempt=below-budget',
      readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'below-budget'
      && readCompactionRecord(ws, 't-ctx')?.lastAttempt?.budget === 209715);

    const bad = {
      get: (k) => ({
        compaction: { compactRegion: async () => { throw new Error('unbalanced range'); } },
        tokenMeter: { contextPressure: () => ({ pressureTokens: 260_000, contextWindow: 1_048_576 }) },
      })[k],
    };
    ok('压缩器拒绝时不抛错（不阻塞本轮）', (await compactAtTurnStart({ ctx: bad, agent, ws })) === null);
    ok('出错记 lastAttempt=error', readCompactionRecord(ws, 't-ctx')?.lastAttempt?.reason === 'error');
    ok('体检能取到全工作区最新一条（不认任务绑定）',
      latestCompactionAttempt(ws)?.attempt?.reason === 'error'
      && latestCompactionAttempt(ws)?.key === 't-ctx');
    writeContextSettings(ws, { turnStartCompact: false });
  }
  ok('单轮压缩上限默认 2', MAX_PER_TICK === 2);
}

// ------------------------------------------------------------- M4b 面板 v2
section('M4b 面板：lane/claims/注意力/团队动态/配置更新');
{
  const { laneOf, parseClaims, claimTask, attentionItems, parseGitLog, updateKit, guardPanelHandler } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  // lane 派生
  ok('DONE → done 泳道', laneOf({ status: 'DONE' }, {}) === 'done');
  ok('AWAITING_ARCHIVE → archive 泳道', laneOf({ status: 'AWAITING_ARCHIVE' }, {}) === 'archive');
  ok('当前阶段 phase=apply → build', laneOf({ status: 'IN_PROGRESS' }, { current: 1, stages: [{}, { phase: 'apply' }] }) === 'build');
  ok('其余 → plan', laneOf({ status: 'IN_PROGRESS' }, { current: 0, stages: [{ phase: 'propose' }] }) === 'plan');
  ok('PENDING → plan（不看链阶段 phase）', laneOf({ status: 'PENDING' }, { current: 0, stages: [{ phase: 'apply' }] }) === 'plan');
  // claims 解析：JSONL、后者覆盖、by=null 释放、坏行容忍
  {
    const text = '{"task":"a","by":"leo","ts":"t1"}\n坏行\n{"task":"a","by":"anna","ts":"t2"}\n{"task":"b","by":"leo","ts":"t3"}\n{"task":"b","by":null,"ts":"t4"}\n';
    const claims = parseClaims(text);
    ok('claims 后者覆盖 + 释放', claims.a?.by === 'anna' && claims.b === undefined);
  }
  // claimTask 追加
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    claimTask(ws, 't-claim', 'tester');
    claimTask(ws, 't-claim', 'tester2');
    const claims = parseClaims(fs.readFileSync(path.join(ws, '.harness/tasks/claims.json'), 'utf8'));
    ok('claimTask 追加式 + 末条生效', claims['t-claim']?.by === 'tester2');
    ok('同一人重复认领不重复追加', claimTask(ws, 't-claim', 'tester2') === false);
  }
  // 人工改名后旧 claim 不丢：新任务从旧行的「已重命名为 …」提示继承 owner
  {
    const ws = mkws();
    cleanups.push(ws);
    fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
    fake(ws, '.harness/tasks/board.md', [
      '# 任务看板', '',
      '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |',
      '|--------|------|---------|-----------|------|---------|----------|',
      '| old-name | DONE | standard | 已归档 | — | 2026-11-24 14:46 | 已重命名为 new-name（2026-11-24），非归档 |',
      '| new-name | IN_PROGRESS | standard | — | — | 2026-11-24 17:02 | — |',
      '',
    ].join('\n'));
    fake(ws, '.harness/tasks/claims.json', '{"task":"old-name","by":"anna","ts":"2026-11-24T04:21:22.393Z"}\n');
    const { workspaceState } = await import(path.join(bundleRoot, 'kernel/panel.js'));
    const st = workspaceState(ws);
    ok('改名任务继承旧 claim 的 owner', st.tasks.find((x) => x.task === 'new-name')?.claimer === 'anna');
  }
  // 注意力项
  {
    const tasks = [
      { task: 'a', status: 'IN_PROGRESS', progress: { pendingApproval: '审批 1' } },
      { task: 'b', status: 'AWAITING_ARCHIVE', progress: {} },
      { task: 'c', status: 'DONE', progress: {} },
    ];
    const items = attentionItems(tasks, { state: 'blocked' });
    ok('审批阻塞入注意力（block+jump）', items.some((i) => i.kind === 'approval' && i.level === 'block' && i.jump === true));
    ok('同步阻塞入注意力（block）', items.some((i) => i.kind === 'sync-blocked' && i.level === 'block'));
    ok('待归档入注意力（warn+归档命令）', items.some((i) => i.kind === 'archive' && i.line === '/hk-archive b'));
    ok('DONE 不进注意力', !items.some((i) => i.task === 'c'));
    const behind = attentionItems([], { state: 'behind', behind: 3, dirty: true });
    ok('落后远端入注意力（warn，dirty 时说明自动暂存）', behind.length === 1 && behind[0].kind === 'sync-behind' && behind[0].text.includes('3') && behind[0].text.includes('自动暂存并恢复'));
    // embedded（随工作区根仓库）：落后/rebase 阻塞只指路，不挂「立即同步」动作
    const embBehind = attentionItems([], { state: 'behind', behind: 5, dirty: false, layout: 'embedded', repoRoot: '/x' });
    ok('embedded 落后指路不挂同步动作', embBehind.length === 1 && embBehind[0].kind === 'sync-behind' && embBehind[0].sync !== true && embBehind[0].text.includes('根仓库') && embBehind[0].text.includes('5'));
    const embBlocked = attentionItems([], { state: 'blocked', layout: 'embedded', repoRoot: '/x' });
    ok('embedded rebase 阻塞指路不挂同步动作', embBlocked.some((i) => i.kind === 'sync-blocked' && i.level === 'block' && i.sync !== true && i.text.includes('根仓库')));
    const plainBlocked = attentionItems([], { state: 'blocked' });
    ok('独立仓 rebase 阻塞保留同步动作', plainBlocked.some((i) => i.kind === 'sync-blocked' && i.sync === true));
    // 初始化缺口（init-incomplete）：有缺口才出现，warn 级
    const withGap = attentionItems([], null, ['backend 的 build.json']);
    ok('初始化缺口入注意力（warn+init 动作）', withGap.length === 1 && withGap[0].kind === 'init-incomplete' && withGap[0].init === true && withGap[0].text.includes('backend 的 build.json'));
    ok('无缺口不出现 init-incomplete', !attentionItems([], null).some((i) => i.kind === 'init-incomplete'));
    // ⛔ 阻塞与链越序入注意力
    const blockedTask = [{ task: 'blk', status: 'IN_PROGRESS', progress: { stages: [{ name: 'CR', blocked: true }] } }];
    ok('⛔ 阻塞入注意力（block+jump）', attentionItems(blockedTask, null).some((i) => i.kind === 'stage-blocked' && i.level === 'block' && i.jump === true && i.text.includes('CR')));
    const oooTask = [{ task: 'ooo', status: 'IN_PROGRESS', progress: { outOfOrder: true, stages: [] } }];
    ok('链越序入注意力（warn+jump）', attentionItems(oooTask, null).some((i) => i.kind === 'chain-out-of-order' && i.level === 'warn'));
    ok('DONE 的 ⛔/越序不进注意力', !attentionItems([{ task: 'd', status: 'DONE', progress: { outOfOrder: true, stages: [{ name: 'CR', blocked: true }] } }], null).length);
    const arch = attentionItems([], null, [], [], null, {}, [{ task: 'old', repos: ['backend', 'frontend'] }]);
    // 收尾提醒只看 waiting / 是否久未 finish，不再看快照字段（快照必过期）
    const finWaiting = attentionItems([], null, [], [], null, {}, [], { t: { tag: 'R0', waiting: 'assets', waitingDetail: '资产同步失败' } });
    const finFresh = attentionItems([], null, [], [], null, {}, [], { t: { tag: 'R0', waiting: null, updatedAt: new Date().toISOString() } });
    const finStale = attentionItems([], null, [], [], null, {}, [], { t: { tag: 'R0', waiting: null, updatedAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString() } });
    ok('收尾停住 → 提醒重跑 --finish（带原因）', finWaiting.some((i) => i.kind === 'archive-finalize' && i.line === '/hk-archive t --finish' && i.text.includes('资产同步失败')));
    ok('正常收尾中（刚归档）不打扰', !finFresh.some((i) => i.kind === 'archive-finalize'));
    ok('超过 2h 没 finish → 提醒（PM 可能漏跑）', finStale.some((i) => i.kind === 'archive-finalize' && i.line === '/hk-archive t --finish'));
    ok('收尾提醒不再指向 /hk-sync 或 --finalize', !finWaiting.some((i) => i.line === '/hk-sync' || i.line.endsWith('--finalize')));
    ok('已归档但台账未释放入注意力（warn + 归档命令）', arch.some((i) => i.kind === 'worktree-archived' && i.level === 'warn' && i.task === 'old' && i.line === '/hk-archive old' && i.text.includes('backend')));
    // 成员归属过滤（2026-11-30）：任务级提醒只推给归属人，其他成员看到也处理不了
    const liang = { slug: 'liangjingjie', display: '梁景杰' };
    const other = { slug: 'wangwu', display: '王五' };
    const owned = [
      { task: 'his', status: 'IN_PROGRESS', ownerSlug: 'liangjingjie', progress: { pendingApproval: '审批 2', stages: [{ name: 'CR', blocked: true }], outOfOrder: true } },
      { task: 'his-arch', status: 'AWAITING_ARCHIVE', ownerSlug: 'liangjingjie', progress: {} },
      { task: 'free', status: 'IN_PROGRESS', progress: { pendingApproval: '审批 1' } },
    ];
    const ownerView = attentionItems(owned, null, [], [], null, {}, [], {}, liang);
    ok('归属人看到本人任务的审批/阻塞/越序/待归档', ['approval', 'stage-blocked', 'chain-out-of-order', 'archive'].every((k) => ownerView.some((i) => i.kind === k && i.task.startsWith('his'))));
    const otherView = attentionItems(owned, null, [], [], null, {}, [], {}, other);
    ok('其他成员看不到他人任务的审批/阻塞/越序/待归档', !otherView.some((i) => i.task && i.task.startsWith('his')));
    ok('未分配任务对所有成员可见', otherView.some((i) => i.kind === 'approval' && i.task === 'free'));
    const noMember = attentionItems(owned, null);
    ok('未设成员名（单机）不过滤', noMember.some((i) => i.kind === 'approval' && i.task === 'his'));
    ok('工作区级提醒不受归属过滤', attentionItems(owned, { state: 'blocked' }, [], [], null, {}, [], {}, other).some((i) => i.kind === 'sync-blocked'));
    // 遗留看板（无分片）任务的认领兜底：claims.json 的 by 是 git user.name，与成员 slug 可能不同名
    const legacyClaimed = [{ task: 'legacy', status: 'IN_PROGRESS', claimBy: 'liangjingjie', progress: { pendingApproval: '审批 2' } }];
    const liangByIdentity = { slug: 'ljj', display: '梁景杰', identities: ['ljj', '梁景杰', 'liangjingjie'] };
    ok('认领人（身份匹配）看得到遗留任务的提醒', attentionItems(legacyClaimed, null, [], [], null, {}, [], {}, liangByIdentity).some((i) => i.kind === 'approval' && i.task === 'legacy'));
    ok('其他成员看不到遗留看板上他人认领的任务', !attentionItems(legacyClaimed, null, [], [], null, {}, [], {}, other).some((i) => i.task === 'legacy'));
    const unclaimed = [{ task: 'nobody', status: 'IN_PROGRESS', progress: { pendingApproval: '审批 1' } }];
    ok('无分片无认领的任务全员可见', attentionItems(unclaimed, null, [], [], null, {}, [], {}, other).some((i) => i.kind === 'approval' && i.task === 'nobody'));
  }
  // 面板 HTTP 路由的 DSH Connection 访问检查：任意网页不能调用 owner-private 路由
  {
    const fakeRes = () => {
      const out = { code: null, body: null };
      return { out, writeHead: (code) => { out.code = code; }, end: (body) => { out.body = body; } };
    };
    const req = { method: 'GET', url: '/harness-kit/state', headers: { host: '127.0.0.1' } };
    let called = 0;
    const handler = async () => { called += 1; };
    const r401 = fakeRes();
    await guardPanelHandler(handler, { requestRejection: () => 401 })(req, r401);
    ok('connection 拒绝 401 时不执行 handler', r401.out.code === 401 && called === 0 && String(r401.out.body).includes('unauthorized'));
    const r403 = fakeRes();
    await guardPanelHandler(handler, { requestRejection: () => 403 })(req, r403);
    ok('connection 拒绝 403 时不执行 handler', r403.out.code === 403 && called === 0 && String(r403.out.body).includes('forbidden'));
    const rOk = fakeRes();
    await guardPanelHandler(handler, { requestRejection: () => undefined })(req, rOk);
    ok('connection 放行时执行 handler', called === 1 && rOk.out.code === null);
    // DSH 0.3.x：webServer 默认 auth:'required' 在 handler 前完成准入并把 Peer 传入；
    // 没有 Peer 的自管理 handler 才走 connection.admit()，requestRejection 已删除。
    let peerCalls = 0;
    let seenPeer = null;
    const peerHandler = async (_req, _res, peer) => { peerCalls += 1; seenPeer = peer; };
    const grantedPeer = { principal: { kind: 'owner' } };
    const rPeer = fakeRes();
    await guardPanelHandler(peerHandler, {})(req, rPeer, grantedPeer);
    ok('0.3.x 已准入 Peer 直接放行（不二次认证）',
      peerCalls === 1 && seenPeer === grantedPeer && rPeer.out.code === null);
    const rAdmit401 = fakeRes();
    await guardPanelHandler(peerHandler, { admit: () => ({ rejection: 401 }) })(req, rAdmit401);
    ok('0.3.x connection.admit 拒绝 401 时不执行 handler', rAdmit401.out.code === 401 && peerCalls === 1 && String(rAdmit401.out.body).includes('unauthorized'));
    const rAdmit403 = fakeRes();
    await guardPanelHandler(peerHandler, { admit: () => ({ rejection: 403 }) })(req, rAdmit403);
    ok('0.3.x connection.admit 拒绝 403 时不执行 handler', rAdmit403.out.code === 403 && peerCalls === 1 && String(rAdmit403.out.body).includes('forbidden'));
    const rAdmitOk = fakeRes();
    await guardPanelHandler(peerHandler, { admit: () => ({ peer: grantedPeer }) })(req, rAdmitOk);
    ok('0.3.x connection.admit 返回 {peer} 时解包并执行 handler',
      peerCalls === 2 && seenPeer === grantedPeer && rAdmitOk.out.code === null);
    const rAdmitBad = fakeRes();
    await guardPanelHandler(peerHandler, { admit: () => undefined })(req, rAdmitBad);
    ok('0.3.x connection.admit 成功值缺 Peer 时 fail closed',
      peerCalls === 2 && rAdmitBad.out.code === 500);
    const rMissing = fakeRes();
    await guardPanelHandler(handler, null)(req, rMissing);
    ok('connection 缺失时 fail closed', rMissing.out.code === 500 && called === 1 && peerCalls === 2);
    const indexSrc = fs.readFileSync(path.join(bundleRoot, 'index.js'), 'utf8');
    ok('Host 注入 connection 后才挂面板路由', indexSrc.includes("'webServer', 'workspaceRegistry', 'connection'"));
    const panelSrc = fs.readFileSync(path.join(bundleRoot, 'kernel/panel.js'), 'utf8');
    ok('所有面板路由统一经 guardPanelHandler', panelSrc.includes('handler: guardPanelHandler(route.handler, connection)'));
    ok('宿主在 agent/pre-step 做运行时脚本自愈', indexSrc.includes("'agent/pre-step'") && indexSrc.includes('ensurePackFiles(cwd)'));
    // 2026-12-09 复盘：整段钩子被 ctx.inject(['compaction','tokenMeter']) 门控，
    // 服务在插件根上下文取不到时 inject 永不回调 → 钩子从未注册，链路全静默。
    ok('轮首压缩 hook 不再被 compaction 服务门控（无条件注册）',
      indexSrc.includes("ctx.on('agent/pre-step'")
      && !indexSrc.includes("ctx.inject(['compaction', 'tokenMeter']"));
    ok('会话解析 agents → sessions 两级兜底',
      indexSrc.includes("ctx.get('agents')?.get?.(id)")
      && indexSrc.includes("ctx.get('sessions')?.get?.(id)"));
    ok('面板轮询也触发运行时脚本自愈', panelSrc.includes('healRuntimeScripts(ws)'));
    ok('历史任务统计优先归档快照', panelSrc.includes('readLatestTaskMetrics') && panelSrc.includes("!fs.existsSync(path.join(harnessDir(workspaceDirectory(registry, ws)), 'deliverables', task))"));
    ok('本机配置 POST 从 body 解析工作区', panelSrc.includes("const { workspace, repo, action, paths } = JSON.parse") && panelSrc.includes('const targetWs = findWs(registry, workspace)'));
  }
  // initGaps：根 AGENTS.md/CLAUDE.md + 子工程 build.json / AGENTS.md
  {
    const { initGaps, initGapItems } = await import(path.join(bundleRoot, 'kernel/panel.js'));
    const ws = mkws();
    cleanups.push(ws);
    fs.mkdirSync(path.join(ws, 'services/backend'), { recursive: true });
    const kit = { sources: [{ name: 'backend', path: 'services/backend' }, { name: 'gone', path: 'services/gone' }] };
    ok('全缺：根 AGENTS/CLAUDE + 子工程两文件', (() => {
      const g = initGaps(ws, kit);
      return g.includes('根 AGENTS.md/CLAUDE.md') && g.includes('backend 的 build.json') && g.includes('backend 的 AGENTS.md/CLAUDE.md') && g.length === 3;
    })());
    ok('路径不存在的子工程不报缺口', !initGaps(ws, kit).some((g) => g.includes('gone')));
    const gi = initGapItems(ws, kit);
    ok('缺口结构化（kind/repo/path/action）', gi.length === 3 && gi.some((g) => g.kind === 'root-entry' && g.action === 'orchestrate') && gi.some((g) => g.kind === 'build-json' && g.repo === 'backend') && gi.some((g) => g.kind === 'subproject-entry' && g.repo === 'backend' && g.path === 'services/backend/AGENTS.md'));
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# x\n', 'utf8');
    fs.mkdirSync(path.join(ws, 'services/backend/.harness'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'services/backend/.harness/build.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(ws, 'services/backend/CLAUDE.md'), '# x\n', 'utf8');
    ok('齐全后无缺口（legacy CLAUDE 也算）', initGaps(ws, kit).length === 0);
    fs.unlinkSync(path.join(ws, 'services/backend/CLAUDE.md'));
    fs.writeFileSync(path.join(ws, 'services/backend/AGENTS.md'), '# x\n', 'utf8');
    ok('AGENTS 存在时也不报缺口', initGaps(ws, kit).length === 0);
  }
  // 设置页模型下拉数据源：listModelCatalog 聚合 provider/模型、单 provider 失败容忍、无服务返回 []
  {
    const { listModelCatalog } = await import(path.join(bundleRoot, 'kernel/panel.js'));
    const fakeLlm = {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'pi-ai', name: 'Pi AI' }],
      listModels: async (id) => id === 'deepseek' ? [{ id: 'deepseek-chat', name: '  Chat  ' }, { id: 'deepseek-reasoner' }] : Promise.reject(new Error('down')),
      resolveModelInfo: async (provider, model) => provider === 'deepseek' && model === 'deepseek-reasoner'
        ? { reasoning: { defaultEffort: 'high', efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } }
        : { reasoning: null },
    };
    const cat = await listModelCatalog(fakeLlm);
    ok('listModelCatalog 聚合 provider+模型', cat.length === 2 && cat[0].provider === 'deepseek' && cat[0].models.length === 2 && cat[1].models.length === 0);
    ok('listModelCatalog 模型名去空白、空名回退 id',
      cat[0].models.find((x) => x.id === 'deepseek-chat')?.name === 'Chat'
      && cat[0].models.find((x) => x.id === 'deepseek-reasoner')?.name === 'deepseek-reasoner');
    ok('listModelCatalog 透传模型推理等级', (() => {
      const m = cat[0].models.find((x) => x.id === 'deepseek-reasoner');
      return m?.reasoning?.defaultEffort === 'high' && m.reasoning.efforts.map((e) => e.id).join(',') === 'off,low,high,max' && cat[0].models.find((x) => x.id === 'deepseek-chat')?.reasoning === null;
    })());
    const catalogActiveOnly = await listModelCatalog({
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-flash', name: 'Flash' }],
      listConfigurableProviders: () => [
        { provider: 'deepseek', displayName: 'DeepSeek' },
        { provider: 'anthropic', displayName: 'Anthropic', declared: true },
      ],
    });
    ok('provider 下拉只列已注册项（不列未启用）', catalogActiveOnly.length === 1
      && catalogActiveOnly[0].provider === 'deepseek'
      && !catalogActiveOnly.some((c) => c.provider === 'anthropic'));
    ok('listModelCatalog 无服务返回 []', (await listModelCatalog(null)).length === 0 && (await listModelCatalog(undefined)).length === 0);
    ok('listModelCatalog 坏 listProviders 容忍为 []', (await listModelCatalog({ listProviders: () => { throw new Error('x'); } })).length === 0);
    // modelSuggest：provider 过滤 + 全部模型 id
    const { modelSuggest } = await import(path.join(bundleRoot, 'kernel/panel.js'));
    const sampleCatalog = [
      { provider: 'deepseek-official', models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] },
      { provider: 'kimi-coding', models: [{ id: 'k3' }, { id: 'k3-256k' }] },
    ];
    ok('modelSuggest provider 过滤', modelSuggest(sampleCatalog, 'kimi-coding').join(',') === 'k3,k3-256k');
    ok('modelSuggest 无 provider 时全部', modelSuggest(sampleCatalog).length === 4);
    ok('modelSuggest 空输入容忍', modelSuggest(null, 'x').length === 0 && modelSuggest(undefined).length === 0);
  }
  // git log 解析
  {
    const entries = parseGitLog('abc123\x1fleo\x1f2026-11-11 10:00\x1fharness: 归档 demo\x1f忽略尾部分隔\n');
    ok('parseGitLog 字段', entries.length === 1 && entries[0].hash === 'abc123' && entries[0].author === 'leo' && entries[0].subject === 'harness: 归档 demo\x1f忽略尾部分隔');
  }
  // updateKit 受控更新
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    const initialKit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
    ok('新工作区默认 integration=push', initialKit.worktree?.integration === 'push' && initialKit.worktree?.targetSync === 'safe');
    fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify({
      version: 1, pack: 'ai-coding', hosts: ['dsh'],
      sources: [{ name: 'backend', path: 'services/backend', role: 'backend', branch: 'dev' }],
      models: {}, assets: { mode: 'local', autoSync: false },
    }), 'utf8');
    ok('未知子工程报错', updateKit(ws, { sources: [{ name: 'ghost', branch: 'x' }] }).error?.includes('ghost'));
    ok('坏 model 映射报错', updateKit(ws, { models: { dev: { provider: 'p' } } }).error !== undefined);
    ok('坏 reasoning_effort 报错', updateKit(ws, { models: { dev: { provider: 'p', model: 'm', reasoning_effort: 3 } } }).error !== undefined);
    ok('非布尔 autoSync 报错', updateKit(ws, { autoSync: 'yes' }).error !== undefined);
    const r = updateKit(ws, { sources: [{ name: 'backend', branch: 'release' }], autoSync: true, models: { dev: { provider: 'ds', model: 'k3', reasoning_effort: 'low' } } });
    ok('合法 patch 保存成功', r.ok === true);
    const kit = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
    ok('kit.json 落盘（分支/autoSync/models/reasoning）', kit.sources[0].branch === 'release' && kit.assets.autoSync === true && kit.models.dev.model === 'k3' && kit.models.dev.provider === 'ds' && kit.models.dev.reasoning_effort === 'low');
    const r2 = updateKit(ws, { models: { dev: null } });
    ok('models null 删除映射', r2.ok && JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8')).models.dev === undefined);
    const rl = updateKit(ws, { localModels: { dev: { provider: 'local', model: 'm-local', reasoning_effort: 'high' } } });
    const localFile = path.join(ws, '.harness/local/models.json');
    const localJson = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    ok('localModels 写入 local/models.json', rl.ok && localJson.models.dev.model === 'm-local' && localJson.models.dev.provider === 'local');
    ok('localModels 不写 kit.json', JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8')).models.dev === undefined);
    ok('坏 local model 映射报错', updateKit(ws, { localModels: { dev: { provider: 'p' } } }).error !== undefined);
    updateKit(ws, { localModels: {} });
    ok('清空 localModels 删除本机文件', !fs.existsSync(localFile));
    // 流程配置（原 config.json 的 apply-mode）：applyMode 并入 kit.json；mainlineBranch 已废弃
    ok('applyMode 非法值拒绝', updateKit(ws, { applyMode: 'nope' }).error !== undefined);
    const r3 = updateKit(ws, { applyMode: 'review' });
    const k3 = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
    ok('applyMode 保存进 kit.json', r3.ok === true && k3.applyMode === 'review');
    ok('worktree targetSync 非法值拒绝', updateKit(ws, { worktree: { targetSync: 'nope' } }).error !== undefined);
    ok('worktree integration 非法值拒绝', updateKit(ws, { worktree: { integration: 'nope' } }).error !== undefined);
    // 老工作区留着的 autoClose 在写入 integration 时清掉（避免两个键各说各话）
    const kitPath2 = path.join(ws, '.harness/kit.json');
    const before = JSON.parse(fs.readFileSync(kitPath2, 'utf8'));
    before.worktree = { ...(before.worktree ?? {}), autoClose: true };
    fs.writeFileSync(kitPath2, JSON.stringify(before, null, 2) + '\n');
    ok('worktree integration=local 已移除（拒绝保存）', updateKit(ws, { worktree: { integration: 'local' } }).error !== undefined);
    const r4 = updateKit(ws, { worktree: { integration: 'push', targetSync: 'ff-only' } });
    const k4 = JSON.parse(fs.readFileSync(kitPath2, 'utf8'));
    ok('worktree 收尾配置保存进 kit.json', r4.ok === true && k4.worktree.integration === 'push' && k4.worktree.targetSync === 'ff-only');
    ok('写 integration 时清掉遗留 autoClose', k4.worktree.autoClose === undefined);
  }
  // 旧 config.json → kit.json 迁移并在 init 时删除（2026-11-18）
  {
    const ws = mkws();
    cleanups.push(ws);
    fake(ws, '.harness/config.json', JSON.stringify({ 'apply-mode': 'review', 'mainline-branch': 'rel-9', description: 'x' }));
    await run('hk-init', '', ws);
    const k = JSON.parse(fs.readFileSync(path.join(ws, '.harness/kit.json'), 'utf8'));
    ok('init 迁移 config.json 到 kit.json（仅 applyMode）', k.applyMode === 'review' && k.mainlineBranch === undefined);
    ok('迁移后旧 config.json 已删除', !fs.existsSync(path.join(ws, '.harness/config.json')));
  }
  // lib.get_mainline_branch：主线 = kit.json sources[该仓].branch（build.json 覆盖优先）
  {
    const ws = mkws();
    cleanups.push(ws);
    fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, sources: [{ name: 'backend', path: 'services/backend', branch: 'rel-2.0' }] }));
    fake(ws, '.harness/scripts/lib.py', fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/assets/scripts/lib.py'), 'utf8'));
    fs.mkdirSync(path.join(ws, 'services/backend'), { recursive: true });
    const out = execSync(`python3 -c "import sys; sys.path.insert(0,'.harness/scripts'); import lib; print(lib.get_mainline_branch('services/backend'))"`, { cwd: ws, encoding: 'utf8' }).trim();
    ok('主线分支 = sources[].branch（无 mainlineBranch 字段）', out === 'rel-2.0');
    fake(ws, 'services/backend/.harness/build.json', JSON.stringify({ 'mainline-branch': 'hotfix/9' }));
    const out2 = execSync(`python3 -c "import sys; sys.path.insert(0,'.harness/scripts'); import lib; print(lib.get_mainline_branch('services/backend'))"`, { cwd: ws, encoding: 'utf8' }).trim();
    ok('build.json mainline-branch 覆盖优先', out2 === 'hotfix/9');
  }
}

// ---------------------------------------------------------------- kernel/setup.js
section('setup.js：addSource / runInit(sources) / inspectDir');
{
  // 造一个本地 git 源仓库（本地路径即合法 git url）
  const srcTmp = mkws();
  cleanups.push(srcTmp);
  const repoWeb = path.join(srcTmp, 'web-admin');
  fs.mkdirSync(repoWeb, { recursive: true });
  git('init -q', repoWeb);
  fs.writeFileSync(path.join(repoWeb, 'README.md'), '# web\n');
  git('add -A && git commit -qm init', repoWeb);
  git('checkout -qb dev', repoWeb);
  fs.writeFileSync(path.join(repoWeb, 'dev.txt'), 'dev branch\n');
  git('add -A && git commit -qm dev', repoWeb);
  git('checkout -q master', repoWeb);

  // addSource 默认值推导（名称/路径/角色）+ 克隆落地 + kit.json 登记
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    const r = await addSource(ws, { url: repoWeb });
    const kit = readKitJson(ws);
    const s = kit.sources.find((x) => x.name === 'web-admin');
    ok('addSource 默认推导（name/path/role）', r.ok === true && !!s && s.path === 'services/web-admin' && s.role === 'frontend');
    ok('addSource 克隆落地 + 分支非空', fs.existsSync(path.join(ws, 'services/web-admin/README.md')) && typeof s.branch === 'string' && s.branch.length > 0);
    // 重复登记（同名/同路径）→ 拒绝
    const dup = await addSource(ws, { url: repoWeb });
    ok('addSource 重复登记拒绝', dup.ok === false && /已存在|重复|存在/.test(dup.error));
    // 已有目录 → 仅登记不克隆
    fake(ws, 'services/manual/.git/HEAD', 'ref: refs/heads/master\n');
    const reg = await addSource(ws, { url: repoWeb, name: 'manual', path: 'services/manual', role: 'backend' });
    ok('addSource 已有目录仅登记', reg.ok === true && readKitJson(ws).sources.some((x) => x.name === 'manual' && x.path === 'services/manual'));
  }

  // 团队资产 kit.json 自带登记但本地无代码 → 补 clone（2026-11-17 iot-test 事故）
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    const kitFile = path.join(ws, '.harness/kit.json');
    const kit = JSON.parse(fs.readFileSync(kitFile, 'utf8'));
    kit.sources = [{ name: 'web-admin', url: repoWeb, path: 'services/legacy-front', role: 'frontend', branch: 'master' }];
    fs.writeFileSync(kitFile, JSON.stringify(kit, null, 2));
    const r = await addSource(ws, { url: repoWeb }); // 名称从 url 推导 = web-admin，命中已登记
    ok('已登记但本地无目录 → 补 clone 到登记坐标', r.ok === true && fs.existsSync(path.join(ws, 'services/legacy-front/README.md')) && readKitJson(ws).sources.filter((x) => x.name === 'web-admin').length === 1);
    const again = await addSource(ws, { url: repoWeb });
    ok('补 clone 后重复添加 → 拒绝（目录已存在）', again.ok === false && /已登记且目录存在/.test(again.error));
  }

  // 补 clone 未显式传 branch → 沿用资产登记分支（不能克隆默认 master）
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    const kitFile = path.join(ws, '.harness/kit.json');
    const kit = JSON.parse(fs.readFileSync(kitFile, 'utf8'));
    kit.sources = [{ name: 'web-admin', url: repoWeb, path: 'services/legacy-dev', role: 'frontend', branch: 'dev' }];
    fs.writeFileSync(kitFile, JSON.stringify(kit, null, 2));
    const r = await addSource(ws, { url: repoWeb }); // branch 省略
    ok('补 clone 沿用登记分支 dev', r.ok === true && fs.existsSync(path.join(ws, 'services/legacy-dev/dev.txt')));
    ok('补 clone 登记分支仍为 dev', readKitJson(ws).sources.find((x) => x.name === 'web-admin')?.branch === 'dev');
  }

  // path 派生（2026-11-17）：显式 role 唯一 → services/<role>；重名/无显式 role → services/<仓名>
  {
    const srcTmp2 = mkws();
    cleanups.push(srcTmp2);
    const repoA = path.join(srcTmp2, 'sie-iiot');
    const repoB = path.join(srcTmp2, 'sie-iot-web-new');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    git('init -q', repoA); fs.writeFileSync(path.join(repoA, 'README.md'), '# a\n'); git('add -A && git commit -qm i', repoA);
    git('init -q', repoB); fs.writeFileSync(path.join(repoB, 'README.md'), '# b\n'); git('add -A && git commit -qm i', repoB);
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    // 显式 role 唯一 → services/<role>
    const r1 = await addSource(ws, { url: repoA, role: 'backend' });
    ok('显式 role 唯一 → services/<role>', r1.ok === true && readKitJson(ws).sources.some((x) => x.role === 'backend' && x.path === 'services/backend'));
    // 第二个显式 role 唯一 → services/<role>
    const r2 = await addSource(ws, { url: repoB, role: 'frontend' });
    ok('第二仓显式 role 唯一 → services/<role>', r2.ok === true && readKitJson(ws).sources.some((x) => x.role === 'frontend' && x.path === 'services/frontend'));
    // 显式 path 永远优先
    const repoC = path.join(srcTmp2, 'custom-repo');
    fs.mkdirSync(repoC, { recursive: true });
    git('init -q', repoC); fs.writeFileSync(path.join(repoC, 'README.md'), '# c\n'); git('add -A && git commit -qm i', repoC);
    const r3 = await addSource(ws, { url: repoC, role: 'backend', path: 'services/custom' });
    ok('显式 path 优先于 role 派生', r3.ok === true && readKitJson(ws).sources.some((x) => x.path === 'services/custom'));
  }

  // runInit 携带 sources（面板向导负载）：显式仓库失败必须整体失败，不能假成功
  {
    const ws = mkws();
    cleanups.push(ws);
    const r = await runInit(ws, {
      assets: 'local',
      sources: [{ url: repoWeb, branch: 'master' }, { url: path.join(srcTmp, 'no-such-repo'), branch: 'dev' }],
    });
    const kit = readKitJson(ws);
    ok('runInit(sources) 失败源 → 整体失败', r.ok === false && /子工程克隆失败/.test(r.error) && kit.sources.some((x) => x.name === 'web-admin'));
    ok('runInit(sources) 错误包含失败源', r.error.includes('no-such-repo'));
    const success = await runInit(ws, { assets: 'local', sources: [{ url: repoWeb, branch: 'master' }] });
    ok('runInit(sources) 已有目录幂等成功', success.ok === true);
    const report = formatInitReport(success);
    ok('formatInitReport 含完成标题', report.includes('/hk-init 完成'));
    ok('runInit 自动验收字段', success.verification?.ok === true && success.verification.checks.some((c) => c.scope === '资产仓库'));
    ok('formatInitReport 含自动验收（无手工命令）', report.includes('自动验收') && report.includes('无需手工执行 git 命令'));
    const v = await verifyWorkspace(ws);
    ok('verifyWorkspace 核对分支/远端', v.ok === true && v.checks.some((c) => c.scope === '子工程 web-admin' && c.text.includes('origin')));
    const src = path.join(ws, 'services/web-admin');
    git('checkout -q dev', src);
    const badBranch = await verifyWorkspace(ws);
    ok('verifyWorkspace 抓出分支偏离基线', badBranch.ok === false && badBranch.checks.some((c) => c.level === 'fail' && c.text.includes('登记基线 master')));
    git('checkout -q master', src);
    fs.appendFileSync(path.join(src, 'README.md'), '\ndirty\n');
    const dirty = await verifyWorkspace(ws);
    ok('verifyWorkspace 对未提交变更给提醒', dirty.ok === true && dirty.checks.some((c) => c.level === 'warn' && c.text.includes('未提交变更')));
    const r2 = await runInit(ws, { assets: 'local', sources: [{ url: repoWeb, branch: 'master' }] });
    ok('runInit 幂等重跑不炸', r2.ok === true);
  }

  // 上次 clone 中断留下的非 git 目录：向导必须拒绝继续登记，而不是假成功
  {
    const ws = mkws();
    cleanups.push(ws);
    fake(ws, 'services/frontend/partial.txt', 'interrupted');
    const r = await runInit(ws, {
      assets: 'local',
      sources: [{ url: repoWeb, name: 'web-admin', path: 'services/frontend', role: 'frontend', branch: 'master' }],
    });
    ok('runInit 拒绝非 git 残留目录', r.ok === false && /不是 git 仓库|中断/.test(r.error));
    ok('runInit 残留目录不被登记', !readKitJson(ws).sources.some((x) => x.name === 'web-admin'));
  }

  // inspectDir 预检
  {
    const miss = inspectDir(path.join(srcTmp, 'ghost'));
    ok('inspectDir 不存在路径', miss.exists === false && miss.isDir === false && miss.hasKit === false);
    const plain = mkws();
    cleanups.push(plain);
    const p = inspectDir(plain);
    ok('inspectDir 普通目录未初始化', p.exists === true && p.isDir === true && p.hasKit === false && p.hasHarness === false);
    await run('hk-init', '', plain);
    const q = inspectDir(plain);
    ok('inspectDir 已初始化工作区', q.hasKit === true && q.assetsMode === 'local' && q.pack === 'ai-coding');
    fs.writeFileSync(path.join(plain, '.harness/kit.json'), '{bad json');
    const bad = inspectDir(plain);
    ok('inspectDir 坏 kit.json 上报', bad.hasKit === true && typeof bad.kitError === 'string' && bad.kitError.length > 0);
  }
}

// ---------------------------------------------------------------- embedded 资产布局
section('sync.js/panel.js：embedded 资产布局（.harness 随根仓库管理）');
{
  const { assetsLayout, syncAssets } = await import(path.join(bundleRoot, 'kernel/sync.js'));
  const { syncHealth } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  // 后台刷新是异步的：force 之后必须按条件轮询，不能用「state 不是 checking」当完成信号——
  // 那会立刻返回上一次的缓存快照（改完文件仍读到旧的 dirty=false）。
  const waitSync = async (ws, pred) => {
    for (let i = 0; i < 60; i++) {
      syncHealth(ws, { force: true });
      await new Promise((r) => setTimeout(r, 100));
      const d = syncHealth(ws);
      if (pred(d)) return d;
    }
    return syncHealth(ws);
  };

  // plain：无任何 git
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    const lay = await assetsLayout(ws);
    ok('assetsLayout 纯本地 → plain', lay.layout === 'plain');
    const r = await syncAssets(ws, readKitJson(ws));
    ok('plain /hk-sync 指引绑定', r.kind === 'error' && r.text.includes('本地模式'));
    const d = await waitSync(ws, (x) => x.state === 'local');
    ok('plain 同步健康 = local', d.state === 'local' && d.layout === undefined);
  }

  // repo：.harness 自带 .git
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    git('init -q', path.join(ws, '.harness'));
    const lay = await assetsLayout(ws);
    ok('assetsLayout 独立资产仓 → repo', lay.layout === 'repo');
  }

  // embedded：根仓库跟踪 .harness
  {
    const ws = mkws();
    cleanups.push(ws);
    await run('hk-init', '', ws);
    git('init -q', ws);
    git('add .harness && git commit -qm harness', ws);
    const lay = await assetsLayout(ws);
    ok('assetsLayout 根仓跟踪 .harness → embedded', lay.layout === 'embedded' && lay.rel === '.harness');
    const r = await syncAssets(ws, readKitJson(ws));
    ok('embedded /hk-sync 解释随根仓库管理', r.kind === 'error' && r.text.includes('随工作区根仓库') && r.text.includes('不适用'));
    const d1 = await waitSync(ws, (x) => x.state === 'embedded' && x.dirty === false);
    ok('embedded 无远端同步健康 = embedded（干净）', d1.state === 'embedded' && d1.layout === 'embedded' && d1.dirty === false);
    fs.appendFileSync(path.join(ws, '.harness/kit.json'), '\n', 'utf8');
    const d2 = await waitSync(ws, (x) => x.dirty === true);
    ok('embedded dirty 只看 .harness 范围（改动后 dirty）', d2.dirty === true);
    // 物理嵌套但未跟踪 → plain
    const ws2 = mkws();
    cleanups.push(ws2);
    await run('hk-init', '', ws2);
    git('init -q', ws2);
    const lay2 = await assetsLayout(ws2);
    ok('assetsLayout 父仓未跟踪 → plain', lay2.layout === 'plain');
  }
}

// ---------------------------------------------------------------- 阅读纪律与文档索引
section('阅读纪律：分级读取、handoff 模板、文档索引与 doctor 提醒');
{
  const agentsDir = path.join(bundleRoot, 'packs/ai-coding/agents');
  const tpl = path.join(bundleRoot, 'packs/ai-coding/assets/templates/handoff.md');
  ok('handoff 模板存在且固定 5 段', fs.existsSync(tpl) && (() => {
    const t = fs.readFileSync(tpl, 'utf8');
    return ['当前阶段', '本轮目标与决策', '读取清单', '改动范围与验证', '回看'].every((x) => t.includes(`## ${x}`));
  })());
  ok('handoff 模板含预算与禁止全文', (() => {
    const t = fs.readFileSync(tpl, 'utf8');
    return t.includes('≤150 行') && t.includes('≤6K 字符') && t.includes('禁止写「全文」');
  })());
  ok('handoff 模板含提交纪律（禁止 --author）', (() => {
    const t = fs.readFileSync(tpl, 'utf8');
    return t.includes('提交纪律') && t.includes('--author');
  })());
  const pm = fs.readFileSync(path.join(agentsDir, 'project-manager.md'), 'utf8');
  ok('PM 契约引用内置 handoff 模板与预算', pm.includes('template.py handoff.md') && pm.includes('模板内置在插件里') && pm.includes('≤150 行'));
  ok('PM 契约要求 handoff 保留提交纪律', pm.includes('提交纪律') && pm.includes('--author'));
  ok('PM 契约禁止清单写全文并要求回看段', pm.includes('禁止写「全文」') && pm.includes('回看段'));
  ok('PM 契约含返工收敛（连续 2 次打回升级）', pm.includes('返工收敛') && pm.includes('连续 2 次打回'));
  ok('PM 契约收回报先读三段、不整份读交付物',
    pm.includes('读交付物与收回报') && pm.includes('≤1500 字符') && pm.includes('禁止整份读')
    && pm.includes('单次 ≤100 行'));
  ok('PM 对「另 N 条 / BLOCK：N 项」必须按指针读清单节',
    pm.includes('另 N 条') && pm.includes('BLOCK：N 项') && pm.includes('问题清单 / 待确认问题'));
  ok('PM 呈报人时不受 3 条限制且不得截断',
    pm.includes('对人没有 3 条上限') && pm.includes('逐条列出') && pm.includes('不得截断'));
  ok('PM 契约含派发自检（模型三件套 + 先看结果再重发）',
    pm.includes('派发自检') && pm.includes('要么都写，要么都不写') && pm.includes('先看上一次的结果再重发'));
  const core = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/rules/core.md'), 'utf8');
  ok('core 含三级读取分级', core.includes('L1 清单内') && core.includes('L2 当前轮资产') && core.includes('L3 历史归档'));
  ok('core 要求先取章节表再局部读', core.includes('doc_index.py') && core.includes("grep -n '^## '") && core.includes('单次 ≤300 行'));
  const needFormat = { 'business-analyst': 'requirements.md', 'solution-architect': 'design.md', 'code-reviewer': 'code-review.md', 'test-engineer': 'test-report.md', 'readiness-reviewer': 'readiness-report.md', developer: 'dev-log.md' };
  ok('PM 契约含 handoff 5 段兜底',
    pm.includes('任务目录没有 handoff.md') && pm.includes('## 当前阶段') && pm.includes('## 回看'));
  const devSrc = fs.readFileSync(path.join(agentsDir, 'developer.md'), 'utf8');
  ok('Developer 契约含 probe.py 缺件兜底', devSrc.includes('probe.py` 不存在') && devSrc.includes('/hk-doctor --fix'));
  ok('core 规则含 doc_index 缺件兜底', core.includes('缺失时退回') && core.includes('/hk-doctor --fix'));
  for (const [role, doc] of Object.entries(needFormat)) {
    const t = fs.readFileSync(path.join(agentsDir, `${role}.md`), 'utf8');
    ok(`${role} 契约要求 ${doc} 结论先行/索引`, t.includes('格式要求') && t.includes(doc)
      && (t.includes('阅读索引') || t.includes('结论：PASS') || t.includes('判定：PASS') || t.includes('本轮改动摘要')));
    ok(`${role} 契约引用读取分级`, t.includes('core §10') && t.includes('禁止整份读'));
  }

  // doc_index.py：现场生成章节表
  const py = path.join(bundleRoot, 'packs/ai-coding/assets/scripts/doc_index.py');
  ok('doc_index.py 随包分发', fs.existsSync(py) && fs.readFileSync(py, 'utf8').includes('--max-level'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-docindex-'));
  cleanups.push(tmp);
  const doc = path.join(tmp, 'sample.md');
  fs.writeFileSync(doc, '# 标题\n\n## 1. 需求\nSHALL 做一些事情。\n\n### 1.1 细节\n更多细节。\n\n## 2. 设计\n\n| a | b |\n', 'utf8');
  const docIndex = (args) => execFileSync('python3', [py, doc, ...args], { encoding: 'utf8' });
  const text = docIndex(['--max-level', '2']);
  ok('doc_index 输出行号与标题', /L\s+1\b/.test(text) && text.includes('1. 需求') && text.includes('2. 设计'));
  ok('doc_index 默认截到指定级别', !text.includes('1.1 细节'));
  const json = JSON.parse(docIndex(['--json']));
  const rows = json[doc];
  ok('doc_index --json 结构正确', Array.isArray(rows) && rows[0].line === 1 && rows.some((r) => r.title === '1. 需求' && r.summary.includes('SHALL')));

  // doctor：大文档缺阅读索引
  const { docsMissingIndex } = await import(path.join(bundleRoot, 'kernel/commands.js'));
  const ws = mkws();
  cleanups.push(ws);
  const big = Array.from({ length: 320 }, (_, i) => `第 ${i} 行`).join('\n');
  fake(ws, '.harness/deliverables/t1/design.md', `# 设计\n${big}`);
  fake(ws, '.harness/deliverables/t1/requirements.md', `## 阅读索引\n| a | b |\n${big}`);
  fake(ws, '.harness/deliverables/t2/small.md', '# 小文件\n只有几行。');
  const missing = docsMissingIndex(ws);
  ok('doctor 只报大且无索引的交付文档', missing.length === 1 && missing[0] === 't1/design.md');

  // 升级兼容：任务创建前补齐缺件 + 刷新旧版运行时脚本（旧脚本会按旧约定写文件），模板只补不覆盖
  {
    const { ensurePackFiles } = await import(path.join(bundleRoot, 'kernel/setup.js'));
    const wsE = mkws();
    cleanups.push(wsE);
    await run('hk-init', '', wsE);
    const scriptP = path.join(wsE, '.harness/scripts/doc_index.py');
    const idxP = path.join(wsE, '.harness/local/packfiles.json');
    const rootsP = path.join(wsE, '.harness/local/template-roots.json');
    fs.rmSync(scriptP);
    const r = ensurePackFiles(wsE);
    ok('ensurePackFiles 补回缺失脚本并写模板根记录',
      r.added.includes('scripts/doc_index.py') && fs.existsSync(scriptP) && fs.existsSync(idxP)
      && fs.existsSync(rootsP) && !!JSON.parse(fs.readFileSync(rootsP, 'utf8')).templates);
    ok('ensurePackFiles 不物化模板', !fs.existsSync(path.join(wsE, '.harness/templates')));

    // 老工作区没有哈希记录：旧版脚本按插件版本刷新，原文件先备份
    fs.rmSync(idxP);
    fs.writeFileSync(scriptP, '# 旧版看板脚本\n');
    const r2 = ensurePackFiles(wsE);
    ok('老工作区刷新落后脚本并备份原文件',
      r2.updated.includes('scripts/doc_index.py')
      && !fs.readFileSync(scriptP, 'utf8').includes('旧版看板脚本')
      && fs.readFileSync(path.join(wsE, r2.backupDir, 'doc_index.py'), 'utf8').includes('旧版看板脚本'));

    // 有哈希记录后：本地改过的脚本保留，模板只补缺不覆盖
    fs.writeFileSync(scriptP, `${fs.readFileSync(scriptP, 'utf8')}\n# 人工改动\n`);
    const r3 = ensurePackFiles(wsE, { force: true });
    ok('ensurePackFiles 不覆盖本地改过的脚本',
      r3.kept.includes('scripts/doc_index.py') && fs.readFileSync(scriptP, 'utf8').includes('# 人工改动'));
    // 模板覆写：默认不存在；存在时 template.py 覆写优先
    const ovP = path.join(wsE, '.harness/template-overrides/handoff.md');
    fs.mkdirSync(path.dirname(ovP), { recursive: true });
    fs.writeFileSync(ovP, '# 项目定制 handoff\n');
    const tplPyE = path.join(wsE, '.harness/scripts/template.py');
    ok('template.py 覆写优先',
      execFileSync('python3', [tplPyE, 'handoff.md'], { encoding: 'utf8', cwd: wsE }) === '# 项目定制 handoff\n'
      && execFileSync('python3', [tplPyE, '--path', 'handoff.md'], { encoding: 'utf8', cwd: wsE }).includes('template-overrides'));
    fs.rmSync(ovP);
    ok('移除覆写后回落到内置模板',
      execFileSync('python3', [tplPyE, 'handoff.md'], { encoding: 'utf8', cwd: wsE }).includes('读取清单'));

    // 版本门：同一插件版本只补缺失、不做全量比对；版本变化才对齐一次
    const wsV = mkws();
    cleanups.push(wsV);
    await run('hk-init', '', wsV);
    ensurePackFiles(wsV);
    const idxV = path.join(wsV, '.harness/local/packfiles.json');
    const ubV = path.join(wsV, '.harness/scripts/update_board.py');
    const metaV = JSON.parse(fs.readFileSync(idxV, 'utf8'));
    const pkgV = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'package.json'), 'utf8')).version;
    ok('对齐记录插件版本与内容哈希', metaV.version === pkgV && metaV.files && Object.keys(metaV.files).length > 0);
    fs.writeFileSync(ubV, '# 旧版\n');
    const rSame = ensurePackFiles(wsV);
    ok('同版本不重复全量对齐', rSame.updated.length === 0 && fs.readFileSync(ubV, 'utf8') === '# 旧版\n');
    fs.rmSync(ubV);
    const rMiss = ensurePackFiles(wsV);
    ok('同版本仍补回被删的脚本', rMiss.added.includes('scripts/update_board.py') && fs.existsSync(ubV));
    const { createHash } = await import('node:crypto');
    const oldText = '# 旧版（升级前写入）\n';
    fs.writeFileSync(ubV, oldText);
    const metaNow = JSON.parse(fs.readFileSync(idxV, 'utf8'));
    fs.writeFileSync(idxV, JSON.stringify({
      version: '0.0.0',
      files: { ...metaNow.files, 'scripts/update_board.py': createHash('sha256').update(oldText).digest('hex') },
    }));
    const rBump = ensurePackFiles(wsV);
    ok('版本变化触发一次全量对齐（旧文件备份、内容更新）',
      rBump.updated.includes('scripts/update_board.py') && fs.readFileSync(ubV, 'utf8').includes('member.json')
      && !!rBump.backupDir);
    // 老 .gitignore 里没有 templates/（生成视图会误入仓库）→ 任务创建前补齐
    const giV = path.join(wsV, '.harness/.gitignore');
    fs.writeFileSync(giV, 'local/\n');
    ensurePackFiles(wsV);
    ok('ensurePackFiles 补齐 templates/ 排除', fs.readFileSync(giV, 'utf8').split('\n').map((l) => l.trim()).includes('templates/'));

    // 任务创建前触发：没设成员名也会先补齐脚本（然后在成员门禁处报错）
    fs.rmSync(scriptP);
    const resNew = await run('hk-new', 'demo 一句话需求', wsE);
    ok('创建任务前自动补齐缺件', resNew.kind === 'error' && fs.existsSync(scriptP));
  }

  // 面板注意力：脚本落后 / 本地改动（自动刷新失败或不想覆盖时兜底，不需要人主动跑 doctor）
  {
    const { ensurePackFiles: epf } = await import(path.join(bundleRoot, 'kernel/setup.js'));
    const { workspaceState: wsState } = await import(path.join(bundleRoot, 'kernel/panel.js'));
    const wsStale = mkws();
    cleanups.push(wsStale);
    await run('hk-init', '', wsStale);
    const ubS = path.join(wsStale, '.harness/scripts/update_board.py');
    fs.rmSync(path.join(wsStale, '.harness/local/packfiles.json'), { force: true });
    fs.writeFileSync(ubS, '# 旧版\n');
    const stStale = wsState(wsStale);
    ok('落后脚本进注意力', stStale.attention.some((i) => i.kind === 'scripts-stale' && i.line === '/hk-doctor --fix'));
    // 有哈希记录 + 本地改动 → 不自动覆盖，注意力点名
    const wsLocal = mkws();
    cleanups.push(wsLocal);
    await run('hk-init', '', wsLocal);
    epf(wsLocal); // 建立哈希记录（此轮无差异）
    const ubL = path.join(wsLocal, '.harness/scripts/update_board.py');
    fs.writeFileSync(ubL, `${fs.readFileSync(ubL, 'utf8')}\n# 本地改动\n`);
    const stLocal = wsState(wsLocal);
    ok('本地改过的脚本进注意力（不覆盖）', stLocal.attention.some((i) => i.kind === 'scripts-local' && i.line === '/hk-doctor --fix'));
  }

  // init 不再物化模板；旧物化副本 doctor 点名、--fix 备份后清理
  const ws2 = mkws();
  cleanups.push(ws2);
  await run('hk-init', '', ws2);
  ok('/hk-init 不再物化模板', !fs.existsSync(path.join(ws2, '.harness/templates')));
  fake(ws2, '.harness/templates/old.tmpl', '# 旧副本\n');
  const resNoTpl = await run('hk-doctor', '', ws2);
  ok('doctor 点名旧模板副本', resNoTpl.text.includes('旧模板副本'));
  await run('hk-doctor', '--fix', ws2);
  ok('doctor --fix 清理旧模板副本并备份', (() => {
    const backupRoot = path.join(ws2, '.harness/local/backup');
    const dir = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot).find((d) => d.startsWith('templates-')) : null;
    return !fs.existsSync(path.join(ws2, '.harness/templates')) && !!dir
      && fs.existsSync(path.join(backupRoot, dir, 'old.tmpl'));
  })());

  // 旧版脚本（无哈希记录）→ doctor 点名漂移，--fix 刷新并留备份
  fs.rmSync(path.join(ws2, '.harness/local/packfiles.json'), { force: true });
  const verifyP = path.join(ws2, '.harness/scripts/verify.py');
  const originalVerify = fs.readFileSync(verifyP, 'utf8');
  fs.writeFileSync(verifyP, '# 旧版脚本\n');
  const resStale = await run('hk-doctor', '', ws2);
  ok('doctor 点名旧版脚本漂移', resStale.text.includes('运行时脚本：⚠️') && resStale.text.includes('verify.py（不一致）'));
  await run('hk-doctor', '--fix', ws2);
  ok('doctor --fix 刷新旧版脚本并留备份',
    fs.readFileSync(verifyP, 'utf8') === originalVerify
    && fs.readdirSync(path.join(ws2, '.harness/local/backup')).some((d) => d.startsWith('scripts-')));

  // 项目覆写：doctor 如实列出（默认不存在）
  fake(ws2, '.harness/template-overrides/generic/build.tmpl', '{\n  "install": ""\n}\n');
  const resTpl = await run('hk-doctor', '', ws2);
  ok('doctor 列出模板覆写', resTpl.text.includes('模板覆写：1 个生效') && resTpl.text.includes('generic/build.tmpl'));
  ok('template.py 覆写优先于内置', (() => {
    const p = path.join(ws2, '.harness/scripts/template.py');
    const out = execFileSync('python3', [p, 'generic/build.tmpl'], { encoding: 'utf8', cwd: ws2 });
    return out.includes('"install"') && !out.includes('"compile"');
  })());

  // 模板根记录缺失：doctor 点名（检测会回落 generic），--fix 重建
  fs.rmSync(path.join(ws2, '.harness/local/template-roots.json'), { force: true });
  const resRoot = await run('hk-doctor', '', ws2);
  ok('doctor 点名模板根缺失', resRoot.text.includes('模板根：❌'));
  await run('hk-doctor', '--fix', ws2);
  ok('doctor --fix 重建模板根记录', fs.existsSync(path.join(ws2, '.harness/local/template-roots.json')));
  // kit 覆盖指向不存在的模板目录 → 点名（否则检测会悄悄回落 generic）
  const kitJ = JSON.parse(fs.readFileSync(path.join(ws2, '.harness/kit.json'), 'utf8'));
  kitJ.sources = [...(kitJ.sources ?? []), { name: 'backend', path: 'services/backend', role: 'backend', branch: 'dev', template: 'custom-missing' }];
  fs.writeFileSync(path.join(ws2, '.harness/kit.json'), JSON.stringify(kitJ));
  const resOv2 = await run('hk-doctor', '', ws2);
  ok('doctor 点名失效的模板覆盖', resOv2.text.includes('模板覆盖：⚠️') && resOv2.text.includes('custom-missing'));

  // 检测：模板根可用时命中专用模板；缺失时类型仍正确、模板回落 generic 并明确告警
  const wsD = mkws();
  cleanups.push(wsD);
  fake(wsD, 'services/backend/.git/HEAD', 'x');
  fake(wsD, 'services/backend/pom.xml', '<project><modules><module>core</module></modules></project>');
  await run('hk-init', '', wsD);
  const planPath = path.join(wsD, '.harness/.logs/workflow/harness-init-plan.json');
  const detectScript = path.join(wsD, '.harness/scripts/harness_init.py');
  execFileSync('python3', [detectScript, '--detect'], { cwd: wsD, encoding: 'utf8' });
  const planOk = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  ok('内置模板下检测命中专用模板', planOk.subprojects[0].template_dir === 'java/maven-multimodule' && planOk.subprojects[0].template_kind === 'dedicated');
  fs.rmSync(path.join(wsD, '.harness/local/template-roots.json'), { force: true });
  const detectOut = execFileSync('python3', [detectScript, '--detect'], { cwd: wsD, encoding: 'utf8' });
  const planDegraded = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  ok('模板根缺失时类型判定不受影响', planDegraded.subprojects[0].service_type === 'maven-multimodule');
  ok('模板根缺失时回落 generic 并告警', planDegraded.subprojects[0].template_kind === 'generic' && detectOut.includes('模板根不可用'));

  // doctor：大交付文档缺阅读索引
  const ws3 = mkws();
  cleanups.push(ws3);
  await run('hk-init', '', ws3);
  fake(ws3, '.harness/deliverables/t9/design.md', `# 设计\n${Array.from({ length: 320 }, (_, i) => `第 ${i} 行`).join('\n')}`);
  const resBig = await run('hk-doctor', '', ws3);
  ok('doctor 点名缺阅读索引的大文档', resBig.text.includes('缺「阅读索引」') && resBig.text.includes('t9/design.md'));
}

// ---------------------------------------------------------------- 作者侧资产成本分析
section('scripts/eval-assets.mjs：作者侧资产成本分析器');
{
  const scriptPath = path.join(bundleRoot, 'scripts/eval-assets.mjs');
  const mod = await import(scriptPath);
  ok('会话目录名编码：斜杠与非 ASCII',
    mod.encodeSessionDir('/Users/a/架构/b') === '--Users-a-~67B6~6784-b--');
  ok('路径提取折叠为 .harness 相对路径',
    (() => {
      const abs = mod.assetPathsFromArgs('read', { file_path: '/ws/.harness/specs/x.md' }, '/ws');
      const rel = mod.assetPathsFromArgs('bash', { command: 'sed -n 1,20p .harness/rules/core.md' }, '/ws');
      const outside = mod.assetPathsFromArgs('read', { file_path: '/ws/src/a.js' }, '/ws');
      return abs[0] === '.harness/specs/x.md' && rel[0] === '.harness/rules/core.md' && outside.length === 0;
    })());
  ok('调用分类：读/写/内容命令/扫描/其他',
    mod.classifyCall('read', {}) === 'read' && mod.classifyCall('edit', {}) === 'write'
    && mod.classifyCall('bash', { command: 'grep -n x .harness/a.md' }) === 'contentBash'
    && mod.classifyCall('bash', { command: 'ls -la .harness' }) === 'scanBash'
    && mod.classifyCall('glob', { pattern: '**' }) === 'other');
  ok('整份读判定：read 且无 offset/limit 且 ≥8K',
    mod.isWholeFileRead('read', {}, 9000) && !mod.isWholeFileRead('read', { offset: 1 }, 9000)
    && !mod.isWholeFileRead('read', {}, 100) && !mod.isWholeFileRead('bash', {}, 9000));

  const calls = [
    { sessionId: 's1', role: 'dev', tool: 'read', kind: 'read', paths: ['.harness/deliverables/t/design.md'], chars: 9000, offset: null, limit: null },
    { sessionId: 's1', role: 'dev', tool: 'read', kind: 'read', paths: ['.harness/deliverables/t/design.md'], chars: 9000, offset: null, limit: null },
    { sessionId: 's1', role: 'dev', tool: 'read', kind: 'read', paths: ['.harness/deliverables/t/design.md'], chars: 400, offset: 10, limit: 20 },
    { sessionId: 's1', role: 'dev', tool: 'bash', kind: 'contentBash', paths: ['.harness/deliverables/t/design.md'], chars: 300 },
    { sessionId: 's1', role: 'dev', tool: 'bash', kind: 'contentBash', paths: ['.harness/deliverables/t/design.md'], chars: 300 },
    { sessionId: 's1', role: 'dev', tool: 'bash', kind: 'contentBash', paths: ['.harness/deliverables/t'], chars: 200 },
    { sessionId: 's1', role: 'dev', tool: 'edit', kind: 'write', paths: ['.harness/deliverables/t/design.md'], chars: 10 },
    { sessionId: 's2', role: 'te', tool: 'bash', kind: 'scanBash', paths: ['.harness/deliverables/t'], chars: 100 },
  ];
  const agg = mod.aggregate(calls, { calls: 100, chars: 40000 });
  ok('聚合：真重复只算 read 同路径同位置', agg.dup.calls === 1 && agg.dup.chars === 9000 && Math.abs(agg.dupRate - 1 / 6) < 1e-9);
  ok('聚合：bash 反复读同一文件单独计', agg.bashRepeats.calls === 1 && agg.bashRepeats.chars === 300);
  ok('聚合：目录路径不进文件明细', agg.files.length === 1 && agg.files[0].path.endsWith('design.md') && agg.dirReads.calls === 1);
  ok('聚合：写回不计入内容读', agg.writeCalls === 1 && agg.contentReadCalls === 6);
  ok('聚合：整份读只算 read 工具且忽略分段读', agg.wholeFile.calls === 2);
  ok('聚合：占比以全部工具输出为分母', Math.abs(agg.share - 19310 / 40000) < 1e-9);
  ok('聚合：角色家族与返工信号', agg.rework.length === 0
    && agg.roleFamilies.find((r) => r.role === 'dev')?.sessions === 1
    && agg.roleFamilies.find((r) => r.role === 'te')?.sessions === 1);
  const src = fs.readFileSync(scriptPath, 'utf8');
  ok('逐文件明细标注仅本机', src.includes('仅本机、用于定位'));
  ok('--json 默认不含路径', (() => {
    // 源码层断言：files 只在显式 --files 时才写进 payload
    const hits = src.split('payload.files').length - 1;
    return hits === 1 && src.includes('if (files) payload.files =');
  })());
}

// ---------------------------------------------------------------- 文件浏览
section('panel.js：browseDir 工作区内文件浏览');
{
  const { browseDir } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'docs/需求.md', '# x\n');
  fake(ws, 'docs/api/spec.md', '# y\n');
  fake(ws, 'README.md', '# r\n');
  fake(ws, '.git/HEAD', 'ref\n');
  fake(ws, 'node_modules/pkg/index.js', 'x\n');

  const root = browseDir(ws, '');
  ok('根目录：目录优先 + 过滤 .git/node_modules', root.ok === true && root.dir === '' && root.parent === null
    && root.entries[0].name === 'docs' && root.entries[0].kind === 'dir'
    && root.entries.some((e) => e.name === 'README.md' && e.kind === 'file')
    && !root.entries.some((e) => e.name === '.git' || e.name === 'node_modules'));
  const sub = browseDir(ws, 'docs');
  ok('子目录：dir/parent 正确', sub.ok === true && sub.dir === 'docs' && sub.parent === ''
    && sub.entries.some((e) => e.name === 'api' && e.kind === 'dir') && sub.entries.some((e) => e.name === '需求.md' && e.kind === 'file'));
  ok('更深层 parent 链', browseDir(ws, 'docs/api').parent === 'docs');
  ok('越界拒绝（..）', browseDir(ws, '..').error === '目录越界');
  ok('越界拒绝（绝对路径）', browseDir(ws, '/etc').error !== undefined);
  ok('不存在目录报错', browseDir(ws, 'ghost').error === '目录不存在');
  ok('文件路径报错', browseDir(ws, 'README.md').error === '不是目录');
  // 符号链接逃逸 → 拒绝
  fs.symlinkSync(path.join(os.tmpdir()), path.join(ws, 'link-out'));
  ok('符号链接逃逸拒绝', browseDir(ws, 'link-out').error === '目录越界');
  // 尾斜杠/前导斜杠归一
  ok('斜杠归一', browseDir(ws, '/docs/').dir === 'docs');
}

// ---------------------------------------------------------------- 本机上传暂存
section('panel.js：本机参考材料上传暂存');
{
  const { registerPanelApi } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const { EventEmitter } = await import('node:events');
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/kit.json', JSON.stringify({ version: 1, pack: 'ai-coding', sources: [] }));
  const routes = new Map();
  const webServer = {
    exact: routes, prefixes: new Map(),
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
  };
  const registry = { list: () => [{ id: 'ws-stage', path: ws, title: 'stage', sessionIds: [] }] };
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
  };
  const disposers = registerPanelApi(ctx);
  const route = routes.get('/harness-kit/stage');
  const response = () => ({ code: 0, body: null, writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } });
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/harness-kit/stage?workspace=ws-stage&batch=stage-batch-01&name=proto.png';
  req.headers = { 'content-length': '9' };
  const postRes = response();
  const pending = route.handler(req, postRes);
  queueMicrotask(() => { req.emit('data', Buffer.from('png-bytes')); req.emit('end'); });
  await pending;
  const savedRel = postRes.body?.path ?? '';
  ok('上传文件写入 local/staging 并返回路径', postRes.code === 201 && savedRel.includes('.harness/local/staging/stage-batch-01/proto.png') && fs.existsSync(path.join(ws, savedRel)) && fs.readFileSync(path.join(ws, savedRel), 'utf8') === 'png-bytes');
  const del = new EventEmitter();
  del.method = 'DELETE';
  del.url = '/harness-kit/stage?workspace=ws-stage&batch=stage-batch-01';
  del.headers = {};
  const delRes = response();
  await route.handler(del, delRes);
  ok('取消立项清理上传批次', delRes.code === 200 && !fs.existsSync(path.join(ws, '.harness/local/staging/stage-batch-01')));
  disposers.forEach((d) => d());
}

// ---------------------------------------------------------------- 认领迁移路由
section('claim-board：遗留看板任务迁入成员分片');
{
  const { registerPanelApi } = await import(path.join(bundleRoot, 'kernel/panel.js'));
  const { EventEmitter } = await import('node:events');
  const ws = mkws();
  cleanups.push(ws);
  await run('hk-init', '', ws);
  await setMember(ws, '测试员', 'tester');
  fake(ws, '.harness/tasks/board.md', [
    '# 任务看板', '',
    '| 任务名 | 状态 | Profile | Apply进度 | 分支 | 上次活动 | 续接提示 |',
    '|--------|------|---------|-----------|------|---------|----------|',
    '| legacy-live | IN_PROGRESS | standard | — | — | 2026-11-27 10:00 | 待认领 |',
    '| legacy-done | DONE | standard | 已归档 | — | 2026-11-26 10:00 | 已归档 R0 |',
    '',
  ].join('\n'));
  const routes = new Map();
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register: (r) => { routes.set(r.path, r.handler); return () => routes.delete(r.path); }, exact: routes, prefixes: new Map() };
      if (name === 'workspaceRegistry') return { list: () => [{ id: 'ws-claim', path: ws, sessionIds: [] }] };
      if (name === 'connection') return { requestRejection: () => undefined };
      return null;
    },
  };
  const disposers = registerPanelApi(ctx);
  const handler = routes.get('/harness-kit/claim-board');
  const response = () => ({ code: 0, body: null, writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } });
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/harness-kit/claim-board';
  req.headers = {};
  const postRes = response();
  const pending = handler(req, postRes);
  queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify({ workspace: 'ws-claim', tasks: ['legacy-live', 'legacy-done'] }))); req.emit('end'); });
  await pending;
  ok('认领路由成功且只迁移进行中任务', postRes.code === 200 && postRes.body.moved.join(',') === 'legacy-live');
  const shard = fs.readFileSync(path.join(ws, '.harness/tasks/tester/board.md'), 'utf8');
  const legacy = fs.readFileSync(path.join(ws, '.harness/tasks/board.md'), 'utf8');
  ok('进行中任务迁入成员分片', shard.includes('| legacy-live | IN_PROGRESS |') && !legacy.includes('| legacy-live |'));
  ok('DONE 历史任务保留在遗留看板', legacy.includes('| legacy-done | DONE |') && !shard.includes('| legacy-done |'));
  // 头像路由：POST 上传 → GET 读回 → DELETE 删除
  const avRes = response();
  const avReq = new EventEmitter();
  avReq.method = 'POST';
  avReq.url = '/harness-kit/member-avatar?workspace=ws-claim';
  avReq.headers = {};
  const avPending = routes.get('/harness-kit/member-avatar')(avReq, avRes);
  queueMicrotask(() => { avReq.emit('data', Buffer.from('89504e470d0a1a0a', 'hex')); avReq.emit('end'); });
  await avPending;
  ok('头像上传成功', avRes.code === 200 && avRes.body.ok === true && avRes.body.ext === 'png');
  // 人工验收放行路由：写 test-report PASS 门禁记录（人不用敲命令）
  fake(ws, '.harness/deliverables/av-task/test-report.md', '# 报告\n\n## 结论\n\nBLOCK（环境阻塞）\n');
  const apRes = response();
  const apReq = new EventEmitter();
  apReq.method = 'POST';
  apReq.url = '/harness-kit/approve';
  apReq.headers = {};
  const apPending = routes.get('/harness-kit/approve')(apReq, apRes);
  queueMicrotask(() => {
    apReq.emit('data', Buffer.from(JSON.stringify({ workspace: 'ws-claim', task: 'av-task', note: '人工验收 2026-12-09' })));
    apReq.emit('end');
  });
  await apPending;
  const apRec = fs.readFileSync(path.join(ws, '.harness/deliverables/av-task/verdicts.jsonl'), 'utf8');
  ok('面板人工验收路由写 test-report PASS 记录', apRes.code === 200
    && apRec.includes('"gate":"test-report"') && apRec.includes('"verdict":"PASS"') && apRec.includes('"by":"human:tester"'));
  const missRes = response();
  const missReq = new EventEmitter();
  missReq.method = 'POST';
  missReq.url = '/harness-kit/approve';
  missReq.headers = {};
  const missPending = routes.get('/harness-kit/approve')(missReq, missRes);
  queueMicrotask(() => {
    missReq.emit('data', Buffer.from(JSON.stringify({ workspace: 'ws-claim', task: 'no-such-task' })));
    missReq.emit('end');
  });
  await missPending;
  ok('面板人工验收：任务不存在 → 404', missRes.code === 404);
  const badRes = response();
  const badReq = new EventEmitter();
  badReq.method = 'POST';
  badReq.url = '/harness-kit/member-avatar?workspace=ws-claim';
  badReq.headers = {};
  const badPending = routes.get('/harness-kit/member-avatar')(badReq, badRes);
  queueMicrotask(() => { badReq.emit('data', Buffer.from('gif89a-not-allowed')); badReq.emit('end'); });
  await badPending;
  ok('非 jpg/png 上传被拒', badRes.code === 400 && badRes.body.error.includes('JPG'));
  const getRes2 = response();
  let imgBody = null;
  getRes2.end = (b) => { imgBody = b; };
  await routes.get('/harness-kit/member-avatar')({ method: 'GET', url: '/harness-kit/member-avatar?workspace=ws-claim&slug=tester', headers: {} }, getRes2);
  ok('GET 读回头像字节', getRes2.code === 200 && Buffer.isBuffer(imgBody) && imgBody.length > 0);
  const delRes2 = response();
  await routes.get('/harness-kit/member-avatar')({ method: 'DELETE', url: '/harness-kit/member-avatar?workspace=ws-claim', headers: {} }, delRes2);
  ok('DELETE 删除头像', delRes2.code === 200 && delRes2.body.removed === true);
  disposers.forEach((d) => d());
}

// ---------------------------------------------------------------- 环境预检
section('env.js：向导环境预检');
{
  const { checkEnvironment } = await import(path.join(bundleRoot, 'kernel/env.js'));
  const probe = (versions, platform = 'darwin') => checkEnvironment({
    platform,
    runCommand: async (command, args = []) => versions[[command, ...args].join(' ')]
      ?? versions[command]
      ?? { code: 127, stdout: '', stderr: 'command not found' },
  });

  const all = await probe({
    git: { code: 0, stdout: 'git version 2.44.0\n' },
    python3: { code: 0, stdout: 'Python 3.12.4\n' },
  });
  ok('全部可用 → allOk', all.allOk === true && all.tools.length === 2);
  ok('版本取首行', all.tools.find((t) => t.id === 'git').version === 'git version 2.44.0');
  ok('可用项不带安装指引', !('install' in all.tools.find((t) => t.id === 'git')));

  const missing = await probe({
    git: { code: 0, stdout: 'git version 2.44.0' },
    python3: { code: 127, stdout: '', stderr: 'python3: command not found' },
  });
  const py = missing.tools.find((t) => t.id === 'python3');
  ok('缺失项 → allOk false', missing.allOk === false && py.ok === false);
  ok('macOS 安装提示', py.install.command.includes('brew') && py.install.url.startsWith('https://'));
  ok('缺失原因透出', py.error.includes('command not found'));

  const win = await probe({ git: { code: 127, stdout: '' }, python3: { code: 0, stdout: 'Python 3.12' } }, 'win32');
  ok('Windows 安装提示', win.tools.find((t) => t.id === 'git').install.command.includes('winget'));
  const linux = await probe({ git: { code: 127, stdout: '' }, python3: { code: 0, stdout: 'Python 3.12' } }, 'linux');
  ok('Linux 安装提示', linux.tools.find((t) => t.id === 'git').install.command.includes('apt'));
  const other = await probe({ git: { code: 127, stdout: '' }, python3: { code: 0, stdout: 'Python 3.12' } }, 'aix');
  ok('未知平台回退通用指引', other.tools.find((t) => t.id === 'git').install.url === 'https://git-scm.com/downloads');

  const winPython = await probe({
    git: { code: 0, stdout: 'git version 2.55.0.windows.3' },
    python: { code: 0, stdout: 'Python 3.12.4\r\n' },
  }, 'win32');
  const winPyTool = winPython.tools.find((t) => t.id === 'python3');
  ok('Windows 识别 python（不必有 python3）', winPython.allOk === true && winPyTool.command === 'python' && winPyTool.version === 'Python 3.12.4');
  const winPy = await probe({
    git: { code: 0, stdout: 'git version 2.55.0.windows.3' },
    'py -3 --version': { code: 0, stdout: 'Python 3.11.9' },
  }, 'win32');
  ok('Windows 回退 py -3', winPy.allOk === true && winPy.tools.find((t) => t.id === 'python3').version === 'Python 3.11.9');
  const winMissing = await probe({ git: { code: 0, stdout: 'git version 2.55.0' } }, 'win32');
  const winMissingPy = winMissing.tools.find((t) => t.id === 'python3');
  ok('Windows 全缺失仍给安装指引与尝试记录', winMissingPy.ok === false && winMissingPy.install.command.includes('winget') && winMissingPy.error.includes('未找到 Python 3'));
  ok('Windows 缺失提示重启 DSH（旧进程 PATH 不刷新）', winMissingPy.error.includes('重启 DeepSeek Harness'));

  // Windows：宿主进程持旧 PATH（python 不可见），注册表刷新后命中——刚装完 Python
  // 没重启 DSH 的真实场景，点「重新检查」应直接通过。
  {
    const regOut = [
      '',
      'HKEY_CURRENT_USER\\Environment',
      '    Path    REG_EXPAND_SZ    %USERPROFILE%\\Programs\\Python\\Python312;C:\\Windows\\system32',
      '',
    ].join('\r\n');
    let pythonCalls = 0;
    const winRefresh = await checkEnvironment({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\x', Path: 'C:\\Windows\\system32' },
      runCommand: async (command, args = [], opts = {}) => {
        if (command === 'git') return { code: 0, stdout: 'git version 2.55.0.windows.3' };
        if (command === 'reg') {
          return args.includes('HKCU\\Environment')
            ? { code: 0, stdout: regOut }
            : { code: 0, stdout: '' };
        }
        if (command === 'python') {
          pythonCalls += 1;
          if (String(opts.env?.Path ?? '').includes('Python312')) return { code: 0, stdout: 'Python 3.12.4\r\n' };
        }
        return { code: 127, stdout: '', stderr: 'not found' };
      },
    });
    const refreshedPy = winRefresh.tools.find((t) => t.id === 'python3');
    ok('Windows 注册表刷新 PATH 后命中 python', winRefresh.allOk === true && refreshedPy.command === 'python' && refreshedPy.version === 'Python 3.12.4');
    ok('注册表刷新是先失败后重试', pythonCalls >= 2);
  }

  // Windows：注册表也读不到 PATH 时，直查 python.org 默认安装目录。
  {
    const winDir = await checkEnvironment({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\system32' },
      findInstalls: () => ['C:\\Python312\\python.exe'],
      runCommand: async (command) => {
        if (command === 'git') return { code: 0, stdout: 'git version 2.55.0.windows.3' };
        if (command === 'reg') return { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.' };
        if (command === 'C:\\Python312\\python.exe') return { code: 0, stdout: 'Python 3.12.8' };
        return { code: 127, stdout: '', stderr: 'not found' };
      },
    });
    const dirPy = winDir.tools.find((t) => t.id === 'python3');
    ok('Windows 直查安装目录命中 python.exe', winDir.allOk === true && dirPy.command === 'C:\\Python312\\python.exe' && dirPy.version === 'Python 3.12.8');
  }

  const py2 = await probe({
    git: { code: 0, stdout: 'git version 2.44.0' },
    python3: { code: 0, stdout: 'Python 2.7.18' },
  });
  ok('拒绝 Python 2 冒充 Python 3', py2.tools.find((t) => t.id === 'python3').ok === false);
}

// ---------------------------------------------------------------- 审批材料可见性
section('flows：审批材料必须可见且带文件链接');
{
  const { loadFlow, compileFlowPrompt } = await import(path.join(bundleRoot, 'kernel/flows.js'));
  const ws = mkws();
  cleanups.push(ws);
  const compile = (name, phase) => {
    const loaded = loadFlow(ws, null, name);
    return compileFlowPrompt(loaded.flow, {
      task: 't', desc: 'd', artifacts: '.harness/deliverables/t', phase, flowFile: loaded.file, platform: 'darwin',
    });
  };
  for (const name of ['standard', 'quick', 'bugfix', 'refactor']) {
    const propose = compile(name, 'propose');
    const apply = compile(name, 'apply');
    ok(`${name} 审批 1 要求可见消息+文件链接`, propose.includes('可见消息') && propose.includes('ask_user_question') && propose.includes('.harness/deliverables/<任务名>/'));
    ok(`${name} 审批 2 要求可见消息+文件链接`, apply.includes('可见消息') && apply.includes('ask_user_question') && apply.includes('test-report.md'));
  }
  const fix = compile('fix');
  ok('fix 质量门要求可见消息+文件链接', fix.includes('可见消息') && fix.includes('bugfix.md'));
  const winLoaded = loadFlow(ws, null, 'standard');
  const winPrompt = compileFlowPrompt(winLoaded.flow, {
    task: 't', desc: 'd', artifacts: '.harness/deliverables/t', phase: 'propose', flowFile: winLoaded.file, platform: 'win32',
  });
  ok('Windows 剧本提示 python 回退', winPrompt.includes('本机为 Windows') && winPrompt.includes('py -3'));
  const macPrompt = compile('standard', 'propose');
  ok('非 Windows 剧本不注入回退提示', !macPrompt.includes('本机为 Windows'));
  const boot = compile('new');
  ok('bootstrap 定稿要求可见消息+文件链接', boot.includes('可见消息') && boot.includes('proposal.md'));
  const custom = compileFlowPrompt({ name: 'custom', stages: [{ name: 'gt', approval: '确认一下' }] }, {
    task: 't', desc: 'd', artifacts: '.harness/deliverables/t', flowFile: 'custom.yml',
  });
  ok('自定义流程审批也强制可见材料', custom.includes('审批材料必须可见'));
  const pm = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/agents/project-manager.md'), 'utf8');
  const core = fs.readFileSync(path.join(bundleRoot, 'packs/ai-coding/rules/core.md'), 'utf8');
  ok('PM 角色包含审批材料可见规则', pm.includes('审批材料必须可见可点'));
  ok('core 规则包含审批材料可见规则', core.includes('审批材料必须可见可点'));
  ok('PM 角色包含 handoff/等待纪律', pm.includes('handoff.md') && pm.includes('不要 5 分钟轮询') && pm.includes('3600000'));
  ok('core 规则包含等待/读取分级纪律', core.includes('子代理等待纪律') && core.includes('上下文读取纪律') && core.includes('L3 历史归档') && core.includes('单次 ≤300 行'));
  ok('PM/core 包含看板与命令批处理纪律', pm.includes('看板与命令批处理纪律') && core.includes('编排噪音纪律') && core.includes('阶段边界') && core.includes('合并'));
  const { dispatchSection } = await import(path.join(bundleRoot, 'kernel/models.js'));
  const dispatch = dispatchSection({}, [{ role: 'business-analyst', logical: 'fast' }]);
  ok('派发附录注入 handoff/等待纪律', dispatch.includes('handoff.md') && dispatch.includes('wait_agent') && dispatch.includes('3600000') && dispatch.includes('L3 历史归档'));
  ok('派发附录注入编排噪音纪律', dispatch.includes('看板只在阶段边界') && dispatch.includes('合并成一条 bash') && dispatch.includes('失败摘要'));
}

// ---------------------------------------------------------------- 会话内工作区提醒
section('插件版本更新检查');
{
  const { parseVersion, isNewerVersion, checkPluginUpdate, resetUpdateCache } = await import(path.join(bundleRoot, 'kernel/update.js'));
  ok('版本解析容忍 v 前缀', parseVersion('v0.2.3')?.join('.') === '0.2.3');
  ok('版本比较：新/同/旧', isNewerVersion('0.2.4', '0.2.3') && !isNewerVersion('0.2.3', '0.2.3') && !isNewerVersion('0.2.2', '0.2.3'));
  resetUpdateCache();
  let calls = 0;
  let now = Date.now();
  // 只数 registry 请求：看点请求（raw.githubusercontent.com）单独测试，不混进缓存断言。
  const fetchImpl = async (url) => {
    if (!String(url).includes('registry.npmjs.org')) return { ok: false, status: 404 };
    calls += 1;
    return { ok: true, json: async () => ({ version: '99.0.0' }) };
  };
  const first = await checkPluginUpdate({ fetchImpl, now: () => now });
  ok('检查到新版本', first.ok === true && first.latest === '99.0.0' && first.updateAvailable === true);
  now += 30 * 60 * 1000;
  await checkPluginUpdate({ fetchImpl, now: () => now });
  ok('1 小时内使用缓存', calls === 1);
  now += 31 * 60 * 1000;
  await checkPluginUpdate({ fetchImpl, now: () => now });
  ok('超过 1 小时重新检查', calls === 2);
  resetUpdateCache();
  const failed = await checkPluginUpdate({ fetchImpl: async () => ({ ok: false, status: 503 }), now: () => Date.now() });
  ok('registry 失败静默', failed.ok === false && failed.updateAvailable === false);

  // 本版看点：随 package.json 发布，取自同一次 registry 请求的 manifest，不额外联网。
  const { readHighlights, currentPluginVersion } = await import(path.join(bundleRoot, 'kernel/update.js'));
  ok('看点最多 3 条，非字符串与空串忽略',
    (() => {
      const list = readHighlights({ highlights: ['  一  ', '', 42, '二', '三', '四'] });
      return list.length === 3 && list[0] === '一' && list[1] === '二' && list[2] === '三';
    })());
  ok('看点超长按字符截断到 48', (() => {
    const [only] = readHighlights({ highlights: ['长'.repeat(60)] });
    return Array.from(only).length === 48 && only.endsWith('…');
  })());
  ok('没有 highlights 字段时为空', readHighlights({}).length === 0 && readHighlights(null).length === 0 && readHighlights({ highlights: 'x' }).length === 0);

  resetUpdateCache();
  const wired = await checkPluginUpdate({
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '99.0.0', highlights: ['新增设置页开关', '长任务更省'] }) }),
    now: () => Date.now(),
  });
  ok('更新可用时附带 manifest 里的看点',
    Array.isArray(wired.highlights) && wired.highlights.length === 2 && wired.highlights[0] === '新增设置页开关');

  const cachedHit = await checkPluginUpdate({
    fetchImpl: async () => { throw new Error('1 小时内不应再请求'); },
    now: () => Date.now() + 60 * 1000,
  });
  ok('缓存命中仍带看点', Array.isArray(cachedHit.highlights) && cachedHit.highlights.length === 2);

  resetUpdateCache();
  const bare = await checkPluginUpdate({
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: '99.0.0' }) }),
    now: () => Date.now(),
  });
  ok('新版没有 highlights 字段时不加看点', bare.updateAvailable === true && bare.highlights === undefined);

  resetUpdateCache();
  const same = await checkPluginUpdate({
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: currentPluginVersion(), highlights: ['x'] }) }),
    now: () => Date.now(),
  });
  ok('已是最新时不带看点', same.updateAvailable === false && same.highlights === undefined);

  const pkgHl = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'package.json'), 'utf8')).highlights;
  ok('package.json 的 highlights 合法或未设置（发版时由 release.sh 校验必须存在）',
    pkgHl === undefined || (Array.isArray(pkgHl) && pkgHl.length >= 1 && pkgHl.length <= 3
      && pkgHl.every((x) => typeof x === 'string' && Array.from(x).length <= 48)));

  const clientSrc = fs.readFileSync(path.join(bundleRoot, 'client.js'), 'utf8');
  ok('更新弹窗展示本版看点', clientSrc.includes('本版看点') && clientSrc.includes('updateInfo.highlights'));
}

section('client：工作区提醒');
{
  const clientSrc = fs.readFileSync(path.join(bundleRoot, 'client.js'), 'utf8');
  ok('会话输入区注册工作区提醒', clientSrc.includes("conversation.input.dock") && clientSrc.includes('AttentionDock'));
  ok('侧栏图标带提醒红点', clientSrc.includes('hk-alert-dot'));
  ok('提醒条复用面板 attention 接口', clientSrc.includes("fetch('/harness-kit/state')"));
  ok('模型映射含推理等级选择（默认 low 逻辑）', clientSrc.includes('reasoning_effort') && clientSrc.includes('推理等级') && clientSrc.includes("e.id === 'low'"));
  ok('模型配置优先显示模型名（保存仍用 id）',
    clientSrc.includes('modelOptionLabelOf')
    && clientSrc.includes('value: modelDisplayOf(m.provider, m.model)')
    && clientSrc.includes('const model = resolveModelInput(x.provider, v);')
    && clientSrc.includes('model: m.model.trim()'));
  ok('运行记录模型列优先模型名、回退模型 id', clientSrc.includes('a.modelName || a.model'));
  ok('插件更新检查入口与提示', clientSrc.includes('/harness-kit/update-check') && clientSrc.includes('Harness Kit 有新版本') && clientSrc.includes('插件版本'));
  ok('新版本弹窗每版本只提示一次', clientSrc.includes('harness-kit.updateModalShown.') && clientSrc.includes('updateModal') && clientSrc.includes('到 Plugins → Harness Kit → Update 一键更新'));
  ok('手动检查更新有加载与 toast 反馈', clientSrc.includes('onCheckUpdate({ notify: true })') && clientSrc.includes("updateChecking ? '检查中…'"));
  ok('新建工作区分支必填', clientSrc.includes("s.url.trim() && !s.branch.trim()") && clientSrc.includes('分支为空时不会创建并克隆子工程'));
  ok('新建任务弹窗不因点击遮罩关闭', (() => {
    const start = clientSrc.indexOf("modal && h('div', { style: S.overlayBox");
    const body = clientSrc.indexOf('style: S.modal', start);
    return start >= 0 && body > start && !clientSrc.slice(start, body).includes('setModal(null)') && clientSrc.includes("}, '取消')");
  })());
  ok('初始化进度丢失/超时兜底', clientSrc.includes('初始化进度丢失') && clientSrc.includes('30 分钟'));
  ok('provider 下拉不显示未启用项', !clientSrc.includes('（未启用）') && !clientSrc.includes('已声明但未启用'));
  ok('模型映射文案已精简', clientSrc.includes('未配置的角色走下一级或会话默认') && clientSrc.includes('推理等级随模型能力变化'));
  ok('活动/历史任务共用运行记录弹窗', clientSrc.includes('任务运行记录弹窗（活动/历史共用') && clientSrc.includes('运行记录 · ${insightModal.task}') && clientSrc.includes('setInsightModal(t)') && !clientSrc.includes('h(InsightView, { ins: insight[t.task]'));
  ok('运行记录拆分四项 token 统计', clientSrc.includes("'未缓存输入', '缓存读取', '输出', '缓存命中率'") && clientSrc.includes('tokenBreakdown') && clientSrc.includes('缓存命中率 ${pct(tb.rate)}'));
  ok('无未缓存输入指标时命中率也显示 —', clientSrc.includes('const rate = uncached == null'));
  ok('命中率精确到小数点后一位', clientSrc.includes('(r * 100).toFixed(1)'));
  ok('运行记录含上下文成本只读诊断卡',
    clientSrc.includes('上下文成本 · ') && clientSrc.includes('peakContextTokens')
    && clientSrc.includes('compactionThreshold') && clientSrc.includes('contextCostCard(d)')
    && !clientSrc.includes('复制配置片段'));
  ok('运行记录表含步数/工具调用/墙钟三列',
    clientSrc.includes("'轮次', '步数', '工具调用'") && clientSrc.includes('耗时（活跃/墙钟）')
    && clientSrc.includes('a.toolCalls') && clientSrc.includes('a.wallClockMs') && clientSrc.includes('const dur = (ms)'));
  ok('运行记录单列用户问答等待，避免把等人时间当活跃',
    clientSrc.includes('a.userWaitMs') && clientSrc.includes('t.userWaitMs')
    && clientSrc.includes('等用户') && clientSrc.includes('活跃不含 ask_user_question'));
  ok('多 Agent 时表格带合计行（单 Agent 不显示），墙钟取跨会话跨度',
    clientSrc.includes('agents.length > 1') && clientSrc.includes("'合计'") && clientSrc.includes('wallClockSpanMs')
    && clientSrc.includes("key: '__totals__'"));
  ok('压缩累计展示（次数 + 累计折叠）',
    clientSrc.includes('累计折叠') && clientSrc.includes('cp.count'));
  ok('上下文卡以 HK 预算为参照系，不再拿 DSH 阈值当主线',
    clientSrc.includes('t.contextBudgetTokens') && clientSrc.includes('DSH 自动压缩点'));
  ok('上下文成本卡不展示改法路径，改显示最近压缩与预算',
    clientSrc.includes('最近压缩') && clientSrc.includes("'预算'") && !clientSrc.includes('改法'));
  ok('设置页含上下文压缩开关、预算与轮首选项',
    clientSrc.includes('上下文自动压缩') && clientSrc.includes('turnStartCompact')
    && clientSrc.includes('saveConfig({ context:') && clientSrc.includes('触发预算'));
  ok('运行记录弹窗内部滚动而非撑长卡片', clientSrc.includes("height: '72vh'") && clientSrc.includes("flex: 1, minHeight: 0, overflow: 'auto'"));
  ok('运行记录主视图不展示失败次数', !clientSrc.includes("'失败'].map") && !clientSrc.includes('· 失败 ${d.totals'));
  ok('本机配置使用普通用户文案', clientSrc.includes('本机开发配置') && clientSrc.includes('不会提交到代码仓库') && !clientSrc.includes('本机配置（git-ignored）'));
  ok('本机配置支持逐文件选择', clientSrc.includes('同步选中（') && clientSrc.includes('toggleLocal') && clientSrc.includes('maxHeight: 230'));
  ok('本机配置展示已同步文件清单', clientSrc.includes('查看已同步文件（') && clientSrc.includes('s.approved.map'));
  ok('本机配置 POST 带 workspace query（兼容旧 Host）', clientSrc.includes("fetch(`/harness-kit/local?workspace=${encodeURIComponent(ws.id)}`"));
  ok('新建任务支持多参考材料/目录/本机上传', clientSrc.includes('参考材料（可选，可多选文件 / 图片 / 整个原型目录）') && clientSrc.includes('/harness-kit/stage') && clientSrc.includes('上传文件…'));
  ok('待归档任务提供「人工验收通过」按钮（写门禁记录，不改报告正文）',
    clientSrc.includes('/harness-kit/approve') && clientSrc.includes('人工验收通过')
    && clientSrc.includes('门禁只读记录'));
  ok('多文件路径带引号传给 /hk-new', clientSrc.includes('quoteArg(r.path)') && clientSrc.includes("` --file ${quoteArg(r.path)}`"));
  ok('快速修复与需求共用参考材料与文件选择', clientSrc.includes("const refs = modal.refs ?? [];") && clientSrc.includes("`/hk-fix ${name} ${modal.desc.trim()}${files}${base}`") && !clientSrc.includes("(modal.mode ?? 'new') === 'new' && h('div'"));
  ok('分支清单按需加载，不阻塞面板启动', clientSrc.includes("fetch(`/harness-kit/branches?workspace=${encodeURIComponent(ws.id)}`") && clientSrc.includes('loadBranches();'));
  ok('面板加载失败显示错误和重试（不永久转圈）', clientSrc.includes('加载失败：') && clientSrc.includes('请求超时（15s）') && clientSrc.includes("onClick: fetchState }, '重试'"));
  ok('state 不再每次轮询拉分支清单', (() => {
    const panelSrc = fs.readFileSync(path.join(bundleRoot, 'kernel/panel.js'), 'utf8');
    return !panelSrc.includes('gitBranches = await listAllGitBranches') && panelSrc.includes("path: '/harness-kit/branches'");
  })());
  ok('飞书配置步骤含个人版先建企业租户', clientSrc.includes('个人版账号：先创建企业租户') && clientSrc.includes('https://admin.feishu.cn/') && clientSrc.includes('旧应用不会迁移'));
  ok('飞书启用开关勾选即保存', clientSrc.includes('toggleFeishuEnabled') && clientSrc.includes('勾选/取消会立即保存') && clientSrc.includes('启用开关切换会立即保存'));
}


// ---------------------------------------------------------------- 新建任务模态：可用性提示
section('client：新建任务引导（任务名校验 / 参考材料「添加所选」）');
{
  const clientSrc = fs.readFileSync(path.join(bundleRoot, 'client.js'), 'utf8');
  ok('任务名校验规则与内核一致，且能识别中文',
    clientSrc.includes('const TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/')
    && clientSrc.includes('const taskNameError = (value) =>')
    && clientSrc.includes('/[\\u3400-\\u9fff\\uf900-\\ufaff]/'));
  ok('输入非法任务名即时提示原因，不再只是按钮变灰',
    clientSrc.includes('任务名不能含中文')
    && clientSrc.includes('taskNameErr = modal ? taskNameError(modal.name) : ')
    && clientSrc.includes("'aria-invalid': taskNameErr")
    && clientSrc.includes('清空任务名，改用自动起名'));
  ok('立项按钮旁显式说明为什么不可点',
    clientSrc.includes('const createBlockedReason = ')
    && clientSrc.includes('请先填写一句话需求描述')
    && clientSrc.includes('暂不能立项：${createBlockedReason}')
    && clientSrc.includes('title: createBlockedReason ||'));
  ok('「添加所选」有勾选时高亮为主按钮并带提示',
    clientSrc.includes("S.btn(false, true), padding: '4px 14px', fontSize: 12, fontWeight: 600")
    && clientSrc.includes('还没加入')
    && clientSrc.includes('才会生效')
    && clientSrc.includes('已勾选 ${(browse.selected ?? []).length} 项'));
  ok('参考材料区展示已加入清单/空状态引导',
    clientSrc.includes('已加入 ${(modal.refs ?? []).length} 项参考材料')
    && clientSrc.includes('尚未加入参考材料'));
  ok('收起浏览不静默丢弃勾选', clientSrc.includes('还有 ${browse.selected.length} 项已勾选但未加入参考材料'));
  ok('立项兜底带上忘了点「添加所选」的勾选', clientSrc.includes('const stragglers = (browse?.selected ?? [])')
    && clientSrc.includes('已顺带加入 ${stragglers.length} 项'));
  ok('加入参考材料后有 toast 反馈', clientSrc.includes('toast(`已加入 ${picked.length} 项参考材料'));
}


// ---------------------------------------------------------------- init 多语言探测
section('初始化：多语言探测 / 三档生成 / build 建议');
{
  const ws = mkws();
  cleanups.push(ws);
  // 已知栈：Java 多模块 + Vue 多 App + .NET src 布局
  fake(ws, 'services/java/pom.xml', '<project><modules><module>core</module></modules></project>\n');
  fake(ws, 'services/java/core/pom.xml', '<project/>\n');
  fake(ws, 'services/java/core/src/Main.java', 'class Main {}\n');
  fake(ws, 'services/dotnet/src/Api/Api.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n');
  fake(ws, 'services/vue/package.json', JSON.stringify({ dependencies: { vue: '3' }, scripts: { build: 'vite build', test: 'vitest' } }));
  fake(ws, 'services/vue/apps/admin/App.vue', '<template/>\n');
  // 未内置栈
  fake(ws, 'services/web/package.json', JSON.stringify({ dependencies: { react: '18' }, scripts: { build: 'vite build', test: 'vitest', lint: 'eslint .' }, packageManager: 'pnpm@9.0.0' }));
  fake(ws, 'services/web/pnpm-lock.yaml', 'lockfileVersion: 9\n');
  fake(ws, 'services/nest/package.json', JSON.stringify({ dependencies: { '@nestjs/core': '10' }, scripts: { build: 'nest build' } }));
  fake(ws, 'services/go-api/go.mod', 'module example.com/go-api\n\ngo 1.22\n');
  fake(ws, 'services/go-api/cmd/server/main.go', 'package main\nfunc main() {}\n');
  fake(ws, 'services/py-api/pyproject.toml', '[project]\nname = "py-api"\n');
  fake(ws, 'services/gradle-api/settings.gradle', 'rootProject.name = "g"\ninclude(":app")\n');
  fake(ws, 'services/gradle-api/build.gradle', 'plugins { id "java" }\n');
  fake(ws, 'services/gradle-api/app/build.gradle', 'plugins { id "java" }\n');
  fake(ws, 'services/rust-api/Cargo.toml', '[package]\nname = "rust-api"\n');
  fake(ws, 'services/rust-api/src/main.rs', 'fn main() {}\n');
  fake(ws, 'services/unknown/src/Main.kt', 'fun main() {}\n');
  fake(ws, 'services/legacy/package.json', JSON.stringify({ dependencies: { react: '18' } }));
  fake(ws, 'services/legacy/AGENTS.md', '# Legacy\n\n## Build\n\n`npm run build`\n');
  await run('hk-init', '', ws);

  // 自定义 path + 缺失来源：都必须在计划中可见
  fake(ws, 'code/custom/go.mod', 'module example.com/custom\n');
  const kit = readKitJson(ws);
  kit.sources.push({ name: 'custom', path: 'code/custom', role: 'backend' });
  kit.sources.push({ name: 'gone', path: 'services/gone', role: 'backend' });
  fs.writeFileSync(path.join(ws, '.harness/kit.json'), JSON.stringify(kit, null, 2));

  const python = execSync('python3 -c "import sys; print(sys.executable)"', { encoding: 'utf8' }).trim();
  const script = path.join(ws, '.harness/scripts/harness_init.py');
  execFileSync(python, [script, '--detect'], { cwd: ws, encoding: 'utf8' });
  const plan = JSON.parse(fs.readFileSync(path.join(ws, '.harness/.logs/workflow/harness-init-plan.json'), 'utf8'));
  const by = Object.fromEntries(plan.subprojects.map((p) => [p.name, p]));

  ok('plan schema 2 且 skipped=0', plan.schema === 2 && plan.summary.skipped === 0);
  ok('Go/Python/Rust/Gradle/Node 全部进计划', ['go-api', 'py-api', 'rust-api', 'gradle-api', 'web', 'nest'].every((n) => by[n]));
  ok('Go/Python/Rust 走专用模板', ['go-api', 'py-api', 'rust-api'].every((n) => by[n].template_dir !== 'generic' && by[n].tier === 'standard' && !!by[n].root_files['docs/CODE_STANDARDS.md']));
  ok('未知技术栈走 generic + minimal', by.unknown.template_dir === 'generic' && by.unknown.tier === 'minimal' && by.unknown.needs_manual);
  ok('React 不再被静默跳过且走 Node 专用模板', by.web.service_type === 'node-spa' && by.web.role === 'mobile' && by.web.template_dir === 'javascript/node-app' && by.web.tier === 'standard' && !!by.web.root_files['docs/CODE_STANDARDS.md']);
  ok('Nest 走 Node 专用模板', by.nest.service_type === 'node-backend' && by.nest.template_dir === 'javascript/node-app' && by.nest.tier === 'standard');
  ok('Gradle 可识别且走专用模板', by['gradle-api'].service_type === 'gradle-multimodule' && by['gradle-api'].template_dir === 'java/gradle' && by['gradle-api'].tier === 'standard');
  ok('Gradle 子项目被发现', by['gradle-api'].modules.some((m) => m.path === 'app'));
  ok('Java 专用模板 + standard 含规范', by.java.template_kind === 'dedicated' && by.java.tier === 'standard' && !!by.java.root_files['docs/CODE_STANDARDS.md']);
  ok('generic minimal 不生成规范', !by.unknown.root_files['docs/CODE_STANDARDS.md']);
  ok('.NET src 布局发现模块', by.dotnet.modules.some((m) => m.path === 'src/Api'));
  ok('Maven 顶层模块被发现', by.java.modules.some((m) => m.path === 'core'));
  ok('自定义 path 可见且路径正确', by.custom.path === 'code/custom');
  ok('缺失来源如实报告', plan.missing_sources.some((w) => w.path === 'services/gone'));
  ok('已有 AGENTS 的章节缺口被识别', (() => { const ms = by.legacy.root_files['AGENTS.md'].missing_sections; return ms.includes('项目概述') && ms.includes('参考文档') && !ms.includes('Build'); })());

  // 架构总览：只写标记块，保留人工内容
  fs.appendFileSync(path.join(ws, '.harness/codebase-guide/overview.md'), '\n人工架构说明。\n');
  const ov = execFileSync(python, [script, '--write-overview'], { cwd: ws, encoding: 'utf8' });
  const ovText = fs.readFileSync(path.join(ws, '.harness/codebase-guide/overview.md'), 'utf8');
  ok('overview 写入子工程地图', ov.includes('已写入') && ovText.includes('<!-- hk:overview:begin -->') && ovText.includes('| custom | go |') && ovText.includes('| dotnet | dotnet |'));
  ok('overview 保留人工内容', ovText.includes('人工架构说明。'));
  const ovAgain = execFileSync(python, [script, '--write-overview'], { cwd: ws, encoding: 'utf8' });
  ok('overview 重复执行不重复写', ovAgain.includes('未变化'));

  // --tier full 只影响本次计划
  execFileSync(python, [script, '--detect', '--tier', 'full'], { cwd: ws, encoding: 'utf8' });
  const full = JSON.parse(fs.readFileSync(path.join(ws, '.harness/.logs/workflow/harness-init-plan.json'), 'utf8'));
  const fullJava = full.subprojects.find((p) => p.name === 'java');
  ok('--tier full 生效且模块启用', fullJava.tier === 'full' && fullJava.modules_enabled === true && full.summary.full > 0);

  // build 建议：pnpm 锁文件 + scripts，且不覆盖人工值
  const dry = execFileSync(python, [script, '--write-build', 'web', '--dry-run'], { cwd: ws, encoding: 'utf8' });
  ok('build 建议识别 pnpm/build/lint', dry.includes('pnpm install --frozen-lockfile') && dry.includes('pnpm run build') && dry.includes('pnpm run lint'));
  execFileSync(python, [script, '--write-build', 'web'], { cwd: ws, encoding: 'utf8' });
  const webBuild = JSON.parse(fs.readFileSync(path.join(ws, 'services/web/.harness/build.json'), 'utf8'));
  ok('build.json 写入 install/compile/test/lint', webBuild.install === 'pnpm install --frozen-lockfile' && webBuild.compile === 'pnpm run build' && webBuild.test === 'pnpm test' && webBuild.lint === 'pnpm run lint');
  webBuild.compile = 'custom-build';
  fs.writeFileSync(path.join(ws, 'services/web/.harness/build.json'), JSON.stringify(webBuild, null, 2));
  execFileSync(python, [script, '--write-build', 'web'], { cwd: ws, encoding: 'utf8' });
  ok('人工改过的非默认 compile 不被覆盖', JSON.parse(fs.readFileSync(path.join(ws, 'services/web/.harness/build.json'), 'utf8')).compile === 'custom-build');

  // 恢复默认档位，避免 full 计划的临时 tier 影响校验断言
  execFileSync(python, [script, '--detect'], { cwd: ws, encoding: 'utf8' });
  // 校验器与计划同源：generic 项目也被检查（缺文档时 exit 1 属预期）
  let check = '';
  try {
    check = execFileSync(python, [path.join(ws, '.harness/scripts/codebase_guide_init.py'), '--check-only'], {
      cwd: ws, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    check = String(e.stdout || '');
  }
  ok('完整性校验覆盖 generic 与专用模板', check.includes('unknown (unknown, minimal)') && check.includes('go-api (go, standard)'));
}


// ---------------------------------------------------------------- 根 AGENTS 地图同步
section('初始化：根 AGENTS 子工程地图同步');
{
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, 'services/a/.git/HEAD', 'ref: refs/heads/dev');
  await run('hk-init', '', ws);
  let text = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
  ok('初始地图包含已登记子工程', text.includes('| a | `services/a`'));

  fs.appendFileSync(path.join(ws, 'AGENTS.md'), '\n## 人工补充\n\n保留这段。\n');
  fake(ws, 'services/extra/pom.xml', '<project/>\n');
  const added = await addSource(ws, { name: 'extra', path: 'services/extra', role: 'backend', branch: 'dev' });
  text = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
  ok('addSource 后地图增量更新', added.ok && text.includes('| extra | `services/extra` | backend | dev |'));
  ok('地图更新不动标记块外内容', text.includes('## 人工补充') && text.includes('保留这段。'));

  const again = await addSource(ws, { name: 'extra', path: 'services/extra', role: 'backend', branch: 'dev' });
  ok('重复登记不重复写地图', again.code === 'already-present' && (fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8').match(/services\/extra/g) || []).length === 1);

  const ws2 = mkws();
  cleanups.push(ws2);
  fake(ws2, 'AGENTS.md', '# 手工维护，无标记\n');
  fake(ws2, '.harness/kit.json', JSON.stringify({ version: 1, sources: [{ name: 'x', path: 'services/x', role: 'backend', branch: 'dev' }] }));
  const unmarked = syncRootAgents(ws2, null);
  ok('无标记的旧 AGENTS 不被改写', !unmarked.updated && unmarked.reason === 'unmarked' && fs.readFileSync(path.join(ws2, 'AGENTS.md'), 'utf8') === '# 手工维护，无标记\n');

  // 旧版 Harness Kit 生成、无标记 → 自动补标记并刷新地图；首行不匹配的手工文件不动
  const ws3 = mkws();
  cleanups.push(ws3);
  fake(ws3, 'AGENTS.md', '# 项目指南（Harness Kit 生成）\n\n## 子工程地图\n\n| 名称 | 路径 | 角色 | 分支 |\n|---|---|---|---|\n| old | `services/old` | backend | dev |\n\n## 工作区资源（.harness/）\n\n保留。\n');
  const migrated = syncRootAgents(ws3, { sources: [{ name: 'new', path: 'services/new', role: 'backend', branch: 'dev' }] });
  const migratedText = fs.readFileSync(path.join(ws3, 'AGENTS.md'), 'utf8');
  ok('旧版生成文件自动补标记并刷新', migrated.updated && migrated.migrated && migratedText.includes('<!-- hk:sources:begin -->') && migratedText.includes('| new | `services/new`') && !migratedText.includes('| old |'));
  ok('迁移保留表外内容', migratedText.includes('## 工作区资源（.harness/）') && migratedText.includes('保留。'));
}

// ------------------------------------------- 会话分析器 + 合成夹具（数据安全）
section('会话分析器与合成夹具：指标可比对、夹具不含真实数据');
{
  const fixtures = path.join(bundleRoot, 'test/fixtures/sessions');
  const baseline = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'test/fixtures/eval-baseline.json'), 'utf8'));
  const analyzer = path.join(bundleRoot, 'scripts/eval-session.mjs');
  const runJson = (name) => JSON.parse(execFileSync(process.execPath, [analyzer, path.join(fixtures, `${name}.jsonl`), '--json'], { encoding: 'utf8' }));

  const poller = runJson('poller');
  const disciplined = runJson('disciplined');
  ok('分析器输出与基线一致（poller）', JSON.stringify(poller) === JSON.stringify(baseline.poller));
  ok('分析器输出与基线一致（disciplined）', JSON.stringify(disciplined) === JSON.stringify(baseline.disciplined));
  ok('能识别轮询、探针重复、后端重启',
    poller.tools.sleep.count === 3 && poller.tools.sleep.targets.backend === 2
    && poller.tools.probe.repeatedScripts === 1 && poller.tools.backendStart.count === 2);
  ok('能识别就绪脚本与探针脚本，且无 sleep',
    disciplined.tools.sleep.count === 0 && disciplined.tools.waitReady.count === 2 && disciplined.tools.probe.count === 2);
  ok('超预算步数按窗口 20% 计算',
    poller.context.budget === 209_715 && poller.context.overBudgetSteps === 2 && disciplined.context.overBudgetSteps === 0);

  // --json 不得吐命令原文 / 路径 / 正文
  const raw = execFileSync(process.execPath, [analyzer, path.join(fixtures, 'poller.jsonl'), '--json'], { encoding: 'utf8' });
  ok('--json 输出不含命令原文与路径', !/sleep |mvn |java -jar|node \/|\/tmp\/|\.jar/.test(raw));

  // 夹具自身不得含真实项目痕迹（数据安全红线，见 AGENTS.md）
  const forbidden = [/\/Users\//, /iot-harnessKit|sie-iiot|sie-iot-web/, /sk-[A-Za-z0-9]{16,}/, /Bearer\s/i, /password\s*[:=]/i, /\b10\.\d+\.\d+\.\d+/];
  const leaks = [];
  for (const name of fs.readdirSync(fixtures)) {
    const text = fs.readFileSync(path.join(fixtures, name), 'utf8');
    for (const re of forbidden) if (re.test(text)) leaks.push(`${name}:${re}`);
  }
  ok('合成夹具不含真实路径/凭据/项目名', leaks.length === 0);
  ok('AGENTS.md 记录了数据安全红线',
    fs.readFileSync(path.join(bundleRoot, 'AGENTS.md'), 'utf8').includes('数据安全红线'));
}

// ---------------------------------------------------------------- 结论解析
section('结论解析：就绪/归档门禁的 PASS/BLOCK');
{
  const { lastConclusion } = await import(path.join(bundleRoot, 'kernel/commands.js'));
  // 2026-12-01 事故：RR 结论段首行写「**PASS（R2，0 项）**」、正文提「R1 的 BLOCK 项已闭环」
  // 旧实现取段内最后一个标记 → BLOCK，/hk-apply 被误拦
  ok('结论段首行 PASS、正文提历史 BLOCK → PASS',
    lastConclusion('## 结论\n\n**PASS（R2，0 项）**\n\nR1 的唯一 BLOCK 项已闭环；余下无回归。\n') === 'PASS');
  ok('段内显式「结论：BLOCK」优先', lastConclusion('## 结论\n\n结论：BLOCK（2 项）\n\nPASS 项若干\n') === 'BLOCK');
  ok('<details> 旧轮次存档不参与判定',
    lastConclusion('<details><summary>R1</summary>\n## 结论\n\nBLOCK\n</details>\n\n结论：PASS（R2）\n') === 'PASS');
  ok('没有结论标题时读全文显式结论', lastConclusion('结论：PASS（R2，0 项）\n\n明细…\n') === 'PASS');
  ok('自由行文取最后一个标记（上一轮 BLOCK，本轮 PASS）',
    lastConclusion('## 结论\n\n上一轮 BLOCK，本轮 PASS。\n') === 'PASS');
  ok('自由行文取最后一个标记（本轮 PASS 但仍有 BLOCK 风险）',
    lastConclusion('## 结论\n\n本轮 PASS，仍有 BLOCK 风险待观察。\n') === 'BLOCK');
  ok('无结论 → null', lastConclusion('# 报告\n\n只有明细，没有结论段。\n') === null);
  ok('加粗/列表符结论行可识别', lastConclusion('## 结论\n\n- **PASS（3 项）**\n') === 'PASS');
  // 2026-12-08 事故：人工特批把日期写进标题「## 结论（人工特批，2026-12-08）」，
  // 旧标题正则不认 → 最后结论回落到上一条 BLOCK，人已审批却无法归档。
  ok('标题带括号注解（人工特批/日期）仍算结论段',
    lastConclusion('## 结论\n\n**BLOCK（环境阻塞）**\n\n待裁决…\n\n'
      + '## 结论（人工特批，2026-12-08）\n\n**PASS（人工特批，2026-12-08）** — 人已验收。\n') === 'PASS');
  ok('注解标题下的 BLOCK 同样生效',
    lastConclusion('## 结论\n\nPASS（R1）\n\n## 结论（重试 2，2026-12-08）\n\nBLOCK（功能 bug）\n') === 'BLOCK');
  ok('非注解标题（结论与建议）不当作结论段',
    lastConclusion('## 结论\n\nPASS（R1，0 项）\n\n## 结论与建议\n\nBLOCK 风险清单…\n') === 'PASS');
  // 2026-12-09 事故：人工验收补充段首行写「**人工验收 PASS（2026-12-09）**。」（判定不在行首），
  // 下文又引用「原 BLOCK 判定保留为历史」，旧实现落到「段内最后一个标记」→ 误判 BLOCK。
  ok('人工验收补充段首行带说明词、正文引用原 BLOCK → PASS',
    lastConclusion('## 结论\n\n**BLOCK（环境阻塞）**\n\n待裁决…\n\n'
      + '## 结论（人工验收补充 · 2026-12-09）\n\n**人工验收 PASS（2026-12-09）**。\n\n'
      + '- **历史保留**：上文原 **BLOCK（环境阻塞）** 判定保留为历史，不被本段推翻。\n') === 'PASS');
  ok('补充段首行判 BLOCK、下文误引 PASS 仍判 BLOCK',
    lastConclusion('## 结论\n\nPASS（R1）\n\n## 结论（复测 · 2026-12-09）\n\n**复测仍 BLOCK（2 项）**。\n\n'
      + '说明：R1 的 PASS 项未回归。\n') === 'BLOCK');
  ok('补充段首行同时出现 PASS 与 BLOCK 判为歧义，按末标记保守兜底',
    lastConclusion('## 结论\n\n**人工验收 PASS，原 BLOCK 已接受（2026-12-09）**。\n') === 'BLOCK');
}

// ---------------------------------------------------------------- 门禁记录
section('门禁记录：结构化判定取代正文解析');
{
  const { normalizeVerdict, writeVerdict, readVerdicts, lastVerdict, resolveVerdict, writeLocalAudit, verdictFile, gateValue } =
    await import(path.join(bundleRoot, 'kernel/verdicts.js'));
  const ws = mkws();
  cleanups.push(ws);
  fake(ws, '.harness/deliverables/vtask/test-report.md', '# t\n\n## 结论\n\nBLOCK\n');

  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  ok('未知 gate 拒绝写入', throws(() => normalizeVerdict({ gate: 'nope', verdict: 'PASS' })));
  ok('非法判定拒绝写入', throws(() => normalizeVerdict({ gate: 'test-report', verdict: 'MAYBE' })));
  ok('人工门值域只收 APPROVED（proposal 不收 PASS）', throws(() => normalizeVerdict({ gate: 'proposal', verdict: 'PASS' }))
    && normalizeVerdict({ gate: 'proposal', verdict: 'approved' }).verdict === 'APPROVED');
  ok('质量门值域只收 LIGHT/FULL', normalizeVerdict({ gate: 'quality-gate', verdict: 'light' }).verdict === 'LIGHT'
    && throws(() => normalizeVerdict({ gate: 'quality-gate', verdict: 'PASS' })));

  const rec = normalizeVerdict({
    gate: 'test-report',
    verdict: 'pass',
    by: 'human:tester',
    note: '人工验收 2026-12-09\n原 BLOCK：环境阻塞',
    evidence: ['test-report.md', '/abs/secret.json', '../up.md', 'a\\b.md', 'test-report.md'],
    session: 'session-xxx',
    quote: '不该落盘',
  });
  ok('规范化：PASS 大写、note 单行、source 由 by 推导', rec.verdict === 'PASS' && rec.source === 'human' && !/\n/.test(rec.note));
  ok('规范化：证据只留任务相对路径并去重', JSON.stringify(rec.evidence) === JSON.stringify(['test-report.md', 'a/b.md']));
  ok('规范化：共享记录不含 session/quote（数据红线）', !('session' in rec) && !('quote' in rec));

  writeVerdict(ws, 'vtask', { gate: 'ready', verdict: 'BLOCK', by: 'RR', note: '方案缺口' });
  writeVerdict(ws, 'vtask', { gate: 'test-report', verdict: 'PASS', by: 'human:tester', note: '人工验收' });
  ok('记录追加到 verdicts.jsonl 且可读回', fs.readFileSync(verdictFile(ws, 'vtask'), 'utf8').trim().split('\n').length === 2
    && lastVerdict(ws, 'vtask', 'test-report')?.verdict === 'PASS');
  ok('按 gate 取最后一条（ready 仍是 BLOCK）', lastVerdict(ws, 'vtask', 'ready')?.verdict === 'BLOCK');
  fs.appendFileSync(verdictFile(ws, 'vtask'), '{broken json\n');
  ok('损坏行不影响读取（invalid 计数）', readVerdicts(ws, 'vtask').invalid === 1 && readVerdicts(ws, 'vtask').records.length === 2);

  const wins = resolveVerdict(ws, 'vtask', 'test-report', 'BLOCK');
  ok('记录 PASS 优先于正文 BLOCK', wins.verdict === 'PASS' && wins.adopted === false);

  const ws2 = mkws();
  cleanups.push(ws2);
  fake(ws2, '.harness/deliverables/ltask/readiness-report.md', '# r\n\n## 结论\n\nPASS\n');
  const adopted = resolveVerdict(ws2, 'ltask', 'ready', 'PASS');
  ok('无记录时按正文 PASS 采纳一次，标记 legacy', adopted.verdict === 'PASS' && adopted.adopted === true && adopted.record.source === 'legacy');
  ok('采纳后再判定只看记录（正文变化不再影响）',
    resolveVerdict(ws2, 'ltask', 'ready', 'BLOCK').verdict === 'PASS');
  ok('正文 BLOCK 不采纳（不留陈旧记录）',
    resolveVerdict(ws2, 'ltask', 'test-report', 'BLOCK').verdict === 'BLOCK'
    && lastVerdict(ws2, 'ltask', 'test-report') === null);
  ok('无正文且无记录 → null', resolveVerdict(ws2, 'ltask', 'test-report', null).verdict === null);
  ok('人工门旧正文 APPROVED 同样采纳一次',
    resolveVerdict(ws2, 'xtask', 'proposal', 'APPROVED').adopted === true);
  ok('质量门旧正文 LIGHT 采纳一次',
    resolveVerdict(ws2, 'qtask', 'quality-gate', 'LIGHT').verdict === 'LIGHT'
    && lastVerdict(ws2, 'qtask', 'quality-gate')?.source === 'legacy');
  ok('gateValue 记录优先、无记录回退正文值',
    gateValue(ws2, 'xtask', 'proposal', 'DRAFT') === 'APPROVED'
    && gateValue(ws2, 'ytask', 'proposal', 'APPROVED') === 'APPROVED');

  writeLocalAudit(ws, { task: 'vtask', gate: 'test-report', verdict: 'PASS', by: 'human:tester', session: 'session-abc', quote: '客户已验收' });
  const audit = fs.readFileSync(path.join(ws, '.harness/local/verdicts-audit.jsonl'), 'utf8');
  ok('本机审计记录会话与原话（不进共享仓库）', audit.includes('session-abc') && audit.includes('客户已验收')
    && !fs.readFileSync(verdictFile(ws, 'vtask'), 'utf8').includes('客户已验收'));
}

// ---------------------------------------------------------------- 读重复观测
section('读重复观测：只统计「同一段被反复读」，不改变任何行为');
{
  const { readDupStats, mergeReadDup, formatReadDup, readCategory, readArgsOf, DUP_OVERLAP } =
    await import(path.join(bundleRoot, 'kernel/readwatch.js'));
  const ev = (type, data) => ({ type, data });
  const readCall = (id, args) => ev('tool/call', { callId: id, name: 'read', arguments: JSON.stringify(args) });
  const readOk = (id, text) => ev('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } });
  const body = (n) => 'x'.repeat(n);

  ok('读参数解析：缺省 offset=1、limit 兜底 2000，坏参数返回 null',
    readArgsOf('{"path":"/ws/a.md"}')?.offset === 1
    && readArgsOf('{"path":"/ws/a.md"}')?.limit === 2000
    && readArgsOf('{bad') === null
    && readArgsOf('{}') === null);

  // 同一区间读两次 → 第二次算重复
  {
    const events = [
      readCall('c1', { path: '/ws/.harness/deliverables/t/design.md', offset: 1, limit: 200 }),
      readOk('c1', body(5000)),
      readCall('c2', { path: '/ws/.harness/deliverables/t/design.md', offset: 1, limit: 200 }),
      readOk('c2', body(4000)),
    ];
    const r = readDupStats(events);
    ok('同一区间读两次：第二次记重复（次数/字符）',
      r.calls === 2 && r.chars === 9000 && r.dupCalls === 1 && r.dupChars === 4000 && Math.round(r.dupRate * 100) === 44);
    ok('按交付物/源码分类，文件按字符排序',
      r.byKind.deliverables?.calls === 2 && r.byKind.deliverables?.dupCalls === 1
      && r.files[0]?.name === 'design.md' && r.files[0]?.dupCalls === 1);
    ok('分类函数：交付物 / .harness 其他 / 源码',
      readCategory('/ws/.harness/deliverables/t/design.md') === 'deliverables'
      && readCategory('/ws/.harness/local/x.json') === 'harness'
      && readCategory('C:\\ws\\services\\a.java') === 'source');
    ok('成行文本带比例与文件名', formatReadDup(r).includes('读重复') && formatReadDup(r).includes('44%') && formatReadDup(r).includes('design.md'));
  }

  // 相邻不重叠的两段 → 不算重复
  {
    const r = readDupStats([
      readCall('a', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('a', body(2000)),
      readCall('b', { path: '/ws/src/A.java', offset: 101, limit: 100 }), readOk('b', body(2000)),
    ]);
    ok('相邻两段不算重复', r.dupCalls === 0 && r.dupChars === 0);
  }

  // 部分重叠（≥80% 才记重复）
  {
    const r = readDupStats([
      readCall('a', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('a', body(2000)),
      readCall('b', { path: '/ws/src/A.java', offset: 30, limit: 100 }), readOk('b', body(2000)),
    ]);
    ok('重叠 70% 不算重复（阈值 80%）', r.dupCalls === 0 && DUP_OVERLAP === 0.8);
    const r2 = readDupStats([
      readCall('a', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('a', body(2000)),
      readCall('b', { path: '/ws/src/A.java', offset: 10, limit: 100 }), readOk('b', body(2000)),
    ]);
    ok('重叠 91% 记重复', r2.dupCalls === 1);
  }

  // write/edit 之后同路径不算「已读过」
  {
    const events = [
      readCall('a', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('a', body(2000)),
      ev('tool/call', { callId: 'w', name: 'edit', arguments: JSON.stringify({ path: '/ws/src/A.java' }) }),
      readCall('b', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('b', body(2000)),
    ];
    ok('编辑后重读同一段不算重复', readDupStats(events).dupCalls === 0);
  }

  // 压缩折叠之后，上文可能没了 → 覆盖作废
  {
    const events = [
      readCall('a', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('a', body(2000)),
      ev('compaction/prune', {}),
      readCall('b', { path: '/ws/src/A.java', offset: 1, limit: 100 }), readOk('b', body(2000)),
    ];
    ok('压缩之后重读同一段不算重复', readDupStats(events).dupCalls === 0);
  }

  // 合并多个会话
  {
    const one = readDupStats([
      readCall('a', { path: '/ws/.harness/deliverables/t/design.md', offset: 1, limit: 100 }), readOk('a', body(3000)),
      readCall('b', { path: '/ws/.harness/deliverables/t/design.md', offset: 1, limit: 100 }), readOk('b', body(3000)),
    ]);
    const two = readDupStats([
      readCall('c', { path: '/ws/src/B.java', offset: 1, limit: 100 }), readOk('c', body(1000)),
    ]);
    const m = mergeReadDup(one, two);
    ok('多会话合并：次数/字符/分类累加',
      m.calls === 3 && m.chars === 7000 && m.dupCalls === 1
      && m.byKind.deliverables?.calls === 2 && m.byKind.source?.calls === 1
      && formatReadDup(m).includes('交付物 2 次'));
  }

  ok('没有读取记录时不输出该行', formatReadDup(readDupStats([])) === '');
}

// ---------------------------------------------------------------- report

let pass = 0;
let fail = 0;
for (const r of results) {
  if (r.section) {
    console.log(`
== ${r.section}`);
    continue;
  }
  console.log(`${r.cond ? '✅' : '❌'} ${r.name}`);
  r.cond ? pass++ : fail++;
}
for (const d of cleanups) fs.rmSync(d, { recursive: true, force: true });
console.log(`
${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
