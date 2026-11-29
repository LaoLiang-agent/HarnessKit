// Python 3 运行时解析：Windows 上 python.org 安装包通常只提供 `python` / `py -3`，
// 不提供 `python3`（Microsoft Store 别名还可能指向安装页）。因此所有内核脚本调用
// 都先解析出真正可用的命令，避免环境检查误报「Python 3 缺失」。
import fs from 'node:fs';
import path from 'node:path';
import { run } from './exec.js';

/** 按平台给出候选命令（含前缀参数）；顺序按命中概率排列，不修改 argv。 */
export function pythonProbes(platform = process.platform) {
  const posix = [
    { command: 'python3', args: [] },
    { command: 'python', args: [] },
  ];
  if (platform !== 'win32') return posix;
  // Windows 优先 `python`（python.org / Store 安装都会提供），再 `py -3`，
  // 最后才试 `python3`（Git Bash、MSYS 或手工别名）。
  return [
    { command: 'python', args: [] },
    { command: 'py', args: ['-3'] },
    { command: 'python3', args: [] },
  ];
}

function firstLine(text) {
  return String(text ?? '').trim().split('\n')[0]?.trim() ?? '';
}

function describe(probe) {
  return [probe.command, ...probe.args].join(' ');
}

function looksLikePython3(output) {
  return /^Python 3\./i.test(output);
}

/**
 * 依次探测候选命令。只有退出码 0 且版本首行是 `Python 3.x` 才算命中，
 * 避免把 Microsoft Store 占位别名或 Python 2 当成可用运行时。
 * Windows 首轮失败后会先做注册表 PATH 刷新重试、再直查常见安装目录：
 * 安装器写入的 PATH 只对新进程生效，运行中的宿主进程仍持旧 PATH，不兜底会误报缺失。
 * @param {{ platform?: NodeJS.Platform, runCommand?: typeof run,
 *   env?: NodeJS.ProcessEnv, findInstalls?: (env: NodeJS.ProcessEnv) => string[] }} options
 * @returns {Promise<{ ok: boolean, command?: string, prefixArgs?: string[], version?: string,
 *   error?: string, tried?: string[] }>}
 */
export async function resolvePython({ platform = process.platform, runCommand = run, env = process.env, findInstalls } = {}) {
  const tried = [];
  const attempt = async (probe, extraEnv, suffix = '') => {
    const label = describe(probe);
    const opts = { timeoutMs: 10_000 };
    if (extraEnv) opts.env = extraEnv;
    const result = await runCommand(probe.command, [...probe.args, '--version'], opts);
    const output = firstLine(result.stdout) || firstLine(result.stderr);
    if (result.code === 0 && looksLikePython3(output)) {
      return { ok: true, command: probe.command, prefixArgs: probe.args, version: output, tried };
    }
    if (result.code === 0) tried.push(`${label}${suffix}（${output || '不是 Python 3'}）`);
    else tried.push(`${label}${suffix}（${firstLine(result.stderr) || `exit ${result.code}`}）`);
    return null;
  };

  for (const probe of pythonProbes(platform)) {
    const hit = await attempt(probe);
    if (hit) return hit;
  }

  if (platform === 'win32') {
    // 1) 注册表里的 Machine+User PATH 是最新的，用它重试，覆盖「刚装完没重启」的场景。
    const fresh = await refreshedWindowsPath(runCommand, env);
    if (fresh) {
      const retryEnv = { [pathKey(env)]: fresh };
      for (const probe of pythonProbes(platform)) {
        const hit = await attempt(probe, retryEnv, '·刷新PATH');
        if (hit) return hit;
      }
    }
    // 2) PATH 不可靠时直查 python.org 默认安装目录。
    for (const exe of (findInstalls ?? defaultFindInstalls)(env)) {
      const hit = await attempt({ command: exe, args: [] });
      if (hit) return hit;
    }
  }

  const hints = platform === 'win32' ? 'python / py -3 / python3' : 'python3 / python';
  const tail = platform === 'win32'
    ? '；若确认已安装，请完全退出并重启 DeepSeek Harness 后重新检查（PATH 只在进程启动时读取）'
    : '';
  return { ok: false, error: `未找到 Python 3：已尝试 ${hints}（${tried.join('；')}）${tail}`, tried };
}

// ---------------------------------------------------------------------------
// Windows 兜底：注册表 PATH 刷新 + 常见安装目录直查

/** Windows 环境变量名大小写不敏感，沿用已有键名避免 env 块出现 Path/PATH 双键。 */
function pathKey(env) {
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
}

/** 展开 REG_EXPAND_SZ 里的 %VAR%（按 Windows 语义大小写不敏感）。 */
function expandWindowsVars(value, env) {
  return value.replace(/%([^%]+)%/g, (raw, name) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === String(name).toLowerCase());
    return key ? env[key] : raw;
  });
}

async function readRegistryPath(runCommand, root, env) {
  const res = await runCommand('reg', ['query', root, '/v', 'Path'], { timeoutMs: 5_000 });
  if (res.code !== 0) return '';
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(res.stdout || '');
  return m ? expandWindowsVars(m[1].trim(), env) : '';
}

/** 新进程拿到的 PATH = Machine PATH + User PATH；读不到时返回空串表示无法刷新。 */
async function refreshedWindowsPath(runCommand, env) {
  try {
    const machine = await readRegistryPath(runCommand, 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', env);
    const user = await readRegistryPath(runCommand, 'HKCU\\Environment', env);
    return [machine, user].filter(Boolean).join(';');
  } catch {
    return '';
  }
}

/** python.org 安装器默认位置：%LOCALAPPDATA%\Programs\Python\Python3xx（每用户）与
 *  %ProgramFiles%\Python3xx（全机）。版本号高的排前面。 */
function defaultFindInstalls(env) {
  const roots = [];
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'Programs', 'Python'));
  if (env.ProgramFiles) roots.push(env.ProgramFiles);
  if (env['ProgramFiles(x86)']) roots.push(env['ProgramFiles(x86)']);
  const found = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^Python3\d*/i.test(entry.name)) continue;
      const exe = path.join(root, entry.name, 'python.exe');
      if (fs.existsSync(exe)) found.push(exe);
    }
  }
  return found.sort().reverse();
}

// 同一进程内缓存成功结果，避免 doctor/归档等连续调用反复探测；
// 失败不缓存——用户装完 Python 后「重新检查」或下一条命令可立即生效。
const runtimeCache = new Map();

/**
 * 用解析到的 Python 3 执行脚本，自动补上 `py -3` 这类前缀参数。
 * 解析失败返回 code 127（与 shell 的 command not found 一致），由调用方展示。
 */
export async function runPython(args, opts = {}) {
  const platform = opts.platform ?? process.platform;
  let resolved = runtimeCache.get(platform);
  if (!resolved) {
    resolved = await resolvePython({ platform, runCommand: opts.runCommand });
    if (resolved.ok) runtimeCache.set(platform, resolved);
  }
  if (!resolved.ok) return { code: 127, stdout: '', stderr: resolved.error };
  return run(resolved.command, [...resolved.prefixArgs, ...args], opts);
}
