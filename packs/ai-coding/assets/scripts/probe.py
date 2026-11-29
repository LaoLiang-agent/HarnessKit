#!/usr/bin/env python3
"""probe.py — 带整体超时的一次性探针运行器。

背景：agent 手写的 Playwright 探针没有整体超时，实测出现过单次 22.7 分钟的挂起；
macOS 没有 `timeout` 命令，`timeout 90 node x.js` 会直接报 command not found。

用法:
  python3 .harness/scripts/probe.py /tmp/check.js --timeout 90
  python3 .harness/scripts/probe.py /tmp/check.js --timeout 30 --tail 60 -- --gateway

行为:
  - 前台运行 `node <script> [extra...]`，超过 --timeout 秒整组杀掉（含子进程）；
  - 只回尾部日志（默认 40 行），避免把整份浏览器日志灌进上下文；
  - 退出码透传 node 的；超时返回 124；用法或环境错误返回 2。
"""
from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
from shutil import which


def _tail(text: str, lines: int) -> str:
    rows = text.rstrip().splitlines()
    if len(rows) <= lines:
        return "\n".join(rows)
    return "\n".join(["…（前略 %d 行）" % (len(rows) - lines), *rows[-lines:]])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="probe.py", description="带超时的 node 探针运行器")
    parser.add_argument("script", help="要运行的 node 脚本路径")
    parser.add_argument("--timeout", type=float, default=90.0, help="整体超时秒数（默认 90）")
    parser.add_argument("--tail", type=int, default=40, help="回显最后几行日志（默认 40）")
    parser.add_argument("--node", default=None, help="node 可执行文件（默认从 PATH 找）")
    args, extra = parser.parse_known_args(argv)

    node = args.node or which("node")
    if not node:
        print("PROBE ERROR: 找不到 node（PATH 里没有）", file=sys.stderr)
        return 2
    if not os.path.isfile(args.script):
        print(f"PROBE ERROR: 脚本不存在：{args.script}", file=sys.stderr)
        return 2
    if args.timeout <= 0:
        print("PROBE ERROR: --timeout 必须大于 0", file=sys.stderr)
        return 2

    extra = [x for x in extra if x != "--"]
    started = time.monotonic()
    proc = subprocess.Popen(
        [node, args.script, *extra],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        start_new_session=True,
    )
    timed_out = False
    try:
        out, _ = proc.communicate(timeout=args.timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            proc.kill()
        out, _ = proc.communicate()
    elapsed = time.monotonic() - started
    body = _tail(out or "", max(1, args.tail))
    if body:
        print(body)
    if timed_out:
        print(f"PROBE TIMEOUT {elapsed:.1f}s（超过 --timeout {args.timeout:g}s，已杀进程组）")
        return 124
    code = proc.returncode or 0
    print(f"PROBE {'OK' if code == 0 else 'FAIL'} {elapsed:.1f}s exit={code}")
    return code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
