#!/usr/bin/env python3
"""打印 Markdown 章节表（行号 + 标题 + 首行摘要），供 agent 定位后局部读取。

用法：
    python3 .harness/scripts/doc_index.py <文件> [<文件>...] [--max-level 3] [--json]

行号是现场扫描出来的，不写死在文档里——文档改动后依然准确。
"""
import argparse
import json
import re
import sys

HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*$")


def first_sentence(lines, start, limit=4):
    """标题后第一段正文的首句，作为该节摘要；跳过空行、引用、表格与代码块。"""
    for j in range(start, min(start + limit, len(lines))):
        text = lines[j].strip()
        if not text or HEADING.match(text) or text.startswith((">", "|", "```", "-", "*")):
            continue
        return re.sub(r"[`*_]", "", text)[:60]
    return ""


def scan(path, max_level):
    with open(path, encoding="utf-8") as f:
        lines = f.read().split("\n")
    rows = []
    for i, line in enumerate(lines):
        m = HEADING.match(line)
        if not m or len(m.group(1)) > max_level:
            continue
        rows.append({
            "line": i + 1,
            "level": len(m.group(1)),
            "title": m.group(2).strip(),
            "summary": first_sentence(lines, i + 1),
        })
    return rows


def main(argv=None):
    parser = argparse.ArgumentParser(description="打印 Markdown 章节表")
    parser.add_argument("files", nargs="+")
    parser.add_argument("--max-level", type=int, default=3, help="只列到几级标题（默认 3）")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    args = parser.parse_args(argv)

    payload = {}
    for path in args.files:
        try:
            payload[path] = scan(path, args.max_level)
        except OSError as e:
            print(f"doc_index: 读取失败 {path}: {e}", file=sys.stderr)
            return 1

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    for path, rows in payload.items():
        print(f"# {path}  ({len(rows)} 个标题)")
        for r in rows:
            indent = "  " * max(0, r["level"] - 1)
            tail = f"  — {r['summary']}" if r["summary"] else ""
            print(f"L{r['line']:>5}  {indent}{r['title']}{tail}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
