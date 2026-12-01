#!/usr/bin/env python3
"""wait_ready.py — 就绪等待，替代 sleep 轮询。

背景：bash 工具默认 timeoutMs=60000，`sleep 90` 会被杀在 60 秒然后只能重发；
一次 standard 任务因此产生 131 次轮询、约 2.9 小时纯等待。用本脚本一次调用完成等待。

用法:
  python3 .harness/scripts/wait_ready.py --port 127.0.0.1:9778 --timeout 300
  python3 .harness/scripts/wait_ready.py --url http://127.0.0.1:9778/api/health --timeout 120
  python3 .harness/scripts/wait_ready.py --file /tmp/be.log --grep 'Started IIOTApplication' --timeout 300
  python3 .harness/scripts/wait_ready.py 127.0.0.1:9778          # 位置参数自动判定

  位置参数自动判定：http(s):// → URL；HOST:PORT → TCP；其余 → 文件路径。
  --file 配合 --grep 时，等待文件中出现该文本（默认子串，加 --regex 用正则）。

  --pid <PID>       进程已退出 → 立即失败（不再盲等到超时）
  --fail-on <TEXT>  日志命中致命标记（可重复）→ 立即失败，回尾部 20 行（与 --regex 同用）

退出码: 0 就绪 / 2 超时 / 3 进程已退出或命中致命标记 / 1 用法或环境错误
输出: 成功一行 `READY …`；超时一行 `TIMEOUT … (last: …)`；快速失败一行 `FAILED …`；
      进度与失败明细写 stderr，每 30 秒一行。
"""
from __future__ import annotations

import argparse
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.request

PROGRESS_EVERY = 30.0
READ_TAIL_BYTES = 4 * 1024 * 1024


class NotReady(Exception):
    """一次探测未就绪。message 会作为超时时 last: 的内容。"""


def _log(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def check_url(url: str, attempt_timeout: float, expect_status: int | None) -> str:
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "harness-wait-ready/1"})
    try:
        with urllib.request.urlopen(req, timeout=attempt_timeout) as resp:
            code = int(resp.status)
    except urllib.error.HTTPError as exc:
        code = int(exc.code)
        try:
            exc.close()
        except Exception:
            pass
    except Exception as exc:  # 连接被拒、超时、DNS 失败等
        raise NotReady(str(exc) or exc.__class__.__name__)
    if expect_status is not None:
        if code != expect_status:
            raise NotReady(f"HTTP {code}")
    elif code >= 500:  # 5xx 视为未就绪（启动中的 503 很常见）
        raise NotReady(f"HTTP {code}")
    return f"HTTP {code}"


def check_port(spec: str, attempt_timeout: float) -> str:
    host, _, port = spec.rpartition(":")
    if not host or not port.isdigit():
        raise ValueError(f"端口目标应为 HOST:PORT，收到 {spec!r}")
    try:
        with socket.create_connection((host, int(port)), timeout=attempt_timeout):
            pass
    except OSError as exc:
        raise NotReady(exc.strerror or str(exc) or exc.__class__.__name__)
    return "TCP open"


def _read_tail(path: str) -> str:
    """只读文件尾部，避免把几 MB 日志整份读进内存。"""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > READ_TAIL_BYTES:
                fh.seek(size - READ_TAIL_BYTES)
            return fh.read().decode("utf-8", errors="replace")
    except OSError as exc:
        raise NotReady(exc.strerror or str(exc))


def check_file(path: str, pattern: str | None, is_regex: bool) -> str:
    if not os.path.isfile(path):
        raise NotReady("file missing")
    if pattern is None:
        return "file exists"
    text = _read_tail(path)
    try:
        hit = re.search(pattern, text) if is_regex else (pattern in text)
    except re.error as exc:
        raise ValueError(f"--grep 正则非法: {exc}")
    if not hit:
        raise NotReady("pattern not found")
    return "pattern found"


def resolve_target(args: argparse.Namespace) -> tuple[str, str]:
    """返回 (kind, value)。"""
    explicit = [k for k, v in (("url", args.url), ("port", args.port), ("file", args.file)) if v]
    if explicit and args.target:
        raise ValueError("位置参数与 --url/--port/--file 不能同时使用")
    if len(explicit) > 1:
        raise ValueError("--url / --port / --file 一次只能用一个")
    if explicit:
        return explicit[0], getattr(args, explicit[0])
    if not args.target:
        raise ValueError("缺目标：给位置参数，或用 --url / --port / --file")
    t = args.target
    if t.startswith(("http://", "https://")):
        return "url", t
    if re.fullmatch(r"[^\s/:]+:\d+", t):
        return "port", t
    return "file", t


def process_alive(pid: int) -> bool:
    """跨平台判断进程是否存活（只读，不发信号、不误杀）。"""
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        SYNCHRONIZE = 0x00100000
        WAIT_TIMEOUT = 0x00000102
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def fatal_marker(path: str | None, markers, is_regex: bool) -> str | None:
    """日志尾部命中任一致命标记则返回该标记。"""
    if not markers or not path or not os.path.isfile(path):
        return None
    text = _read_tail(path)
    for marker in markers:
        try:
            hit = re.search(marker, text) if is_regex else (marker in text)
        except re.error as exc:
            raise ValueError(f"--fail-on 正则非法: {exc}")
        if hit:
            return marker
    return None


def _tail_excerpt(path: str, lines: int = 20, width: int = 300) -> str:
    """失败时回一段日志尾部，帮人/模型直接看到原因。"""
    try:
        text = _read_tail(path)
    except NotReady:
        return ""
    tail = text.splitlines()[-lines:]
    return "\n".join(line[:width] for line in tail)


def describe(kind: str, value: str, args: argparse.Namespace) -> str:
    if kind == "file" and args.grep:
        return f"{value} contains {args.grep!r}"
    return f"{kind} {value}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="wait_ready.py",
        description="等 URL / TCP 端口 / 日志标记就绪，替代 sleep 轮询。",
        add_help=True,
    )
    parser.add_argument("target", nargs="?", help="http(s)://… | HOST:PORT | 文件路径")
    parser.add_argument("--url", help="等待 HTTP(S) 可访问（<500 视为就绪）")
    parser.add_argument("--port", help="等待 TCP 端口可连接，形如 127.0.0.1:9778")
    parser.add_argument("--file", help="等待文件存在")
    parser.add_argument("--grep", help="配合 --file：等待该文本出现")
    parser.add_argument("--regex", action="store_true", help="--grep 按正则匹配")
    parser.add_argument("--timeout", type=float, default=180.0, help="总超时秒数（默认 180）")
    parser.add_argument("--interval", type=float, default=2.0, help="探测间隔秒数（默认 2）")
    parser.add_argument("--attempt-timeout", type=float, default=3.0, help="单次探测超时秒数（默认 3）")
    parser.add_argument("--expect-status", type=int, help="--url 要求精确 HTTP 状态码")
    parser.add_argument("--pid", type=int, help="进程 PID：进程退出即失败（退出码 3），不再盲等")
    parser.add_argument("--fail-on", action="append", default=None, metavar="TEXT",
                        help="配合 --file：日志命中该致命标记（可重复）即失败（退出码 3）；与 --regex 同用")
    parser.add_argument("--quiet", action="store_true", help="不输出进度，只保留最终一行")
    args = parser.parse_args(argv)

    try:
        kind, value = resolve_target(args)
    except ValueError as exc:
        _log(f"wait_ready: {exc}")
        return 1
    if args.timeout < 0 or args.interval <= 0 or args.attempt_timeout <= 0:
        _log("wait_ready: --timeout 不能为负，--interval / --attempt-timeout 必须大于 0")
        return 1
    if args.grep and kind != "file":
        _log("wait_ready: --grep 只能配合 --file 使用")
        return 1
    if args.fail_on and kind != "file":
        _log("wait_ready: --fail-on 只能配合 --file 使用（没有日志就无从判致命标记）")
        return 1
    if args.pid is not None and args.pid <= 0:
        _log("wait_ready: --pid 必须为正整数")
        return 1

    label = describe(kind, value, args)
    log_path = args.file or (value if kind == "file" else None)
    deadline = time.monotonic() + args.timeout
    started = time.monotonic()
    next_progress = started + PROGRESS_EVERY
    tries = 0
    last = ""

    while True:
        tries += 1
        if args.pid is not None and not process_alive(args.pid):
            print(f"FAILED {label}: process {args.pid} exited before ready (tries={tries})")
            return 3
        try:
            marker = fatal_marker(log_path, args.fail_on, args.regex)
        except ValueError as exc:
            _log(f"wait_ready: {exc}")
            return 1
        if marker is not None:
            print(f"FAILED {label}: matched fatal marker {marker!r} (tries={tries})")
            if log_path:
                _log(_tail_excerpt(log_path))
            return 3
        try:
            if kind == "url":
                detail = check_url(value, args.attempt_timeout, args.expect_status)
            elif kind == "port":
                detail = check_port(value, args.attempt_timeout)
            else:
                detail = check_file(value, args.grep, args.regex)
            elapsed = time.monotonic() - started
            print(f"READY {label} in {elapsed:.1f}s (tries={tries}, {detail})")
            return 0
        except NotReady as exc:
            last = str(exc)
        except ValueError as exc:
            _log(f"wait_ready: {exc}")
            return 1

        now = time.monotonic()
        if now >= deadline:
            print(f"TIMEOUT {label} after {now - started:.1f}s (tries={tries}, last: {last})")
            return 2
        if not args.quiet and now >= next_progress:
            _log(f"[wait_ready] {now - started:.0f}s … still waiting ({last})")
            next_progress = now + PROGRESS_EVERY
        time.sleep(min(max(args.interval, 0.2), max(deadline - now, 0.05)))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        _log("wait_ready: aborted")
        sys.exit(130)
