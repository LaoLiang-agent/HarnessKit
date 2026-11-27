// Python 3 运行时解析：Windows 上 python.org 安装包通常只提供 `python` / `py -3`，
// 不提供 `python3`（Microsoft Store 别名还可能指向安装页）。因此所有内核脚本调用
// 都先解析出真正可用的命令，避免环境检查误报「Python 3 缺失」。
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
 * @param {{ platform?: NodeJS.Platform, runCommand?: typeof run }} options
 * @returns {Promise<{ ok: boolean, command?: string, prefixArgs?: string[], version?: string,
 *   error?: string, tried?: string[] }>}
 */
export async function resolvePython({ platform = process.platform, runCommand = run } = {}) {
  const tried = [];
  for (const probe of pythonProbes(platform)) {
    const label = describe(probe);
    const result = await runCommand(probe.command, [...probe.args, '--version'], { timeoutMs: 10_000 });
    const output = firstLine(result.stdout) || firstLine(result.stderr);
    if (result.code === 0 && looksLikePython3(output)) {
      return { ok: true, command: probe.command, prefixArgs: probe.args, version: output, tried };
    }
    if (result.code === 0) tried.push(`${label}（${output || '不是 Python 3'}）`);
    else tried.push(`${label}（${firstLine(result.stderr) || `exit ${result.code}`}）`);
  }
  const hints = platform === 'win32' ? 'python / py -3 / python3' : 'python3 / python';
  return { ok: false, error: `未找到 Python 3：已尝试 ${hints}（${tried.join('；')}）`, tried };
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
