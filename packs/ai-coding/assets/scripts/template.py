#!/usr/bin/env python3
# .harness/scripts/template.py
"""模板取数：内置在插件里，可选项目覆写（不物化到工作区）。

用法:
  python3 .harness/scripts/template.py <相对路径>          # 输出模板内容（覆写优先）
  python3 .harness/scripts/template.py --path <相对路径>    # 输出实际命中的文件路径
  python3 .harness/scripts/template.py --list [前缀]        # 列出可用模板（覆写项标注 overridden）

查找根来自 .harness/local/template-roots.json（插件内核写入）：
  overrides = .harness/template-overrides（项目定制，默认不存在）
  templates = 插件内置模板根（随插件升级更新）
"""
import sys

import lib


def _list(prefix: str) -> int:
    roots = lib.template_roots()
    names = set()
    for base in roots:
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(base).as_posix()
            if prefix and not rel.startswith(prefix):
                continue
            names.add(rel)
    for rel in sorted(names):
        overridden = len(roots) > 1 and (roots[0] / rel).is_file()
        print(f"{rel}  (overridden)" if overridden else rel)
    return 0


def main(argv) -> int:
    args = list(argv)
    if not args or args[0] in ("-h", "--help"):
        print(__doc__.strip())
        return 2 if not args else 0
    mode = "cat"
    prefix = ""
    if args[0] == "--path":
        mode = "path"
        args = args[1:]
    elif args[0] == "--list":
        prefix = args[1] if len(args) > 1 else ""
        return _list(prefix)
    if not args:
        print("缺少模板相对路径", file=sys.stderr)
        return 2
    rel = args[0]
    path = lib.template_file(rel)
    if not path.is_file():
        roots = ", ".join(str(r) for r in lib.template_roots())
        print(f"模板不存在：{rel}（查找根：{roots}）", file=sys.stderr)
        return 1
    if mode == "path":
        print(path)
        return 0
    sys.stdout.write(path.read_text(encoding="utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
