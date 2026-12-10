#!/usr/bin/env python3
"""Maintain layered engineering memory: hot views per scope, cold index, metrics.

Layout (under .harness/memory/):
  entries/<file>.md   事实源；frontmatter 含 id/date/scope/tags/areas/symptoms/status…
  index.md            路由表 + 通用法则（来自 .harness/rules/engineering.md）
  views/<scope>.md    分域视图：只含该域 hot 条目，任务涉及哪个域才读哪个
  cold.md             全部 cold 条目（默认不读，用 search 按需查）

设计要点（2026-12-09）：
- hot 不是「最近写入队列」，按 scope 配额 + 使用信号排序；新条目默认 cold。
- 一个全局 30 条榜单会拿「新的模块专有坑」挤掉「老的通用坑」，改为分域视图后
  一个 PHM 任务只加载 backend 视图，其余域不进上下文。
- 淘汰看使用信号（use_count/last_used/pinned/confidence），不再只看创建日期。

Usage:
  memory_index.py sync [--root PATH] [--json]
  memory_index.py search --terms "kafka,timeout" [--scope backend] [--areas phm] [--limit 5] [--json]
  memory_index.py add --file <draft.md> [--task <task>] [--supersedes ID] [--force] [--json]
  memory_index.py cool [--days 90] [--apply] [--json]
  memory_index.py promote <id>
  memory_index.py touch <id> | --from-reads [--days 7]
  memory_index.py check [--json]
  memory_index.py stats [--json] [--write-trend]
  memory_index.py encode

退出码：check 存在 ERROR → 1，否则 0。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
from pathlib import Path

SCOPES = ("backend", "frontend", "mobile", "tooling", "infra", "shared")
# 配额按「使用密度」而非写入量分配（2026-12-09 实测：backend 85 条只 6 条被用过，
# tooling 35 条有 13 条被用过）。hot 是每域视图的上限，不是全局榜单。
QUOTA = {"backend": 12, "frontend": 8, "mobile": 6, "tooling": 10, "infra": 8, "shared": 5}
PINNED_MAX = 6
DEFAULT_COOL_DAYS = 90
STATUSES = ("hot", "cold", "retired")
CONFIDENCES = ("single", "team")
SEARCH_LIMIT = 5


# ── 路径 ────────────────────────────────────────────────────────────────
def memory_root(args) -> Path:
    if getattr(args, "root", None):
        return Path(args.root).resolve()
    return Path(__file__).resolve().parents[1] / "memory"


def workspace_root(root: Path) -> Path:
    """memory 目录的上一级就是 .harness。"""
    return root.parent


def local_path(root: Path, name: str) -> Path:
    return workspace_root(root) / "local" / name


def rules_path(root: Path) -> Path:
    return workspace_root(root) / "rules" / "engineering.md"


# ── 读写工具（Windows GBK/UTF-16 兼容） ─────────────────────────────────
def _decode(raw: bytes):
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16"), "utf-16"
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8"), "utf-8 (BOM)"
    for enc in ("utf-8", "gb18030"):
        try:
            return raw.decode(enc), enc
        except UnicodeDecodeError:
            continue
    return None, None


def read_text_any(path: Path, normalize: bool = False):
    raw = path.read_bytes()
    text, encoding = _decode(raw)
    if text is None:
        return None, None
    if normalize and encoding != "utf-8":
        data = text.encode("utf-8")
        if data != raw:
            path.write_bytes(data)
            print(f"normalized: {path.name} ({encoding} -> utf-8)")
    return text, encoding


def split_frontmatter(text: str):
    if not text.startswith("---"):
        return {}, text
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n?", text, re.S)
    if not m:
        return {}, text
    fm = {}
    for line in m.group(1).splitlines():
        if ":" not in line or line.lstrip().startswith("#"):
            continue
        key, val = line.split(":", 1)
        fm[key.strip()] = val.strip()
    return fm, text[m.end():]


def parse_list(value: str):
    value = (value or "").strip()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return [x.strip().strip("'\"") for x in value.split(",") if x.strip()]


def parse_bool(value: str) -> bool:
    return str(value).strip().lower() in ("1", "true", "yes", "y")


def parse_date(value: str):
    value = (value or "").strip().strip("'\"")
    try:
        return _dt.date.fromisoformat(value[:10])
    except (ValueError, TypeError):
        return None


def set_frontmatter(path: Path, updates: dict) -> None:
    text, _encoding = read_text_any(path, normalize=True)
    if text is None:
        raise SystemExit(f"不是 UTF-8/GBK 可解码的文本，请用 UTF-8 重新保存：{path}")
    if not text.startswith("---"):
        text = "---\n---\n" + text
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n?", text, re.S)
    if not m:
        raise SystemExit(f"bad frontmatter: {path}")
    body = text[m.end():]
    lines = m.group(1).splitlines()
    rendered = {}
    for key, value in updates.items():
        if isinstance(value, bool):
            rendered[key] = "true" if value else "false"
        elif isinstance(value, (list, tuple)):
            rendered[key] = "[" + ", ".join(str(x) for x in value) + "]"
        else:
            rendered[key] = str(value)
    seen = set()
    out = []
    for line in lines:
        key = line.split(":", 1)[0].strip() if ":" in line else ""
        if key in rendered:
            out.append(f"{key}: {rendered[key]}")
            seen.add(key)
        else:
            out.append(line)
    for key, value in rendered.items():
        if key not in seen:
            out.append(f"{key}: {value}")
    path.write_text("---\n" + "\n".join(out) + "\n---\n" + body, encoding="utf-8")


# ── 条目 ────────────────────────────────────────────────────────────────
def load_entries(root: Path, normalize: bool = False):
    """Return (entries, problems)。problems 是不可解码的文件（check 据此报错）。"""
    entries = []
    problems = []
    for path in sorted((root / "entries").glob("*.md")):
        text, encoding = read_text_any(path, normalize=normalize)
        if text is None:
            problems.append(f"无法解码：entries/{path.name}（不是 UTF-8/GBK/UTF-16，请用 UTF-8 重新保存）")
            continue
        if encoding != "utf-8" and not normalize:
            problems.append(f"非 UTF-8 编码：entries/{path.name}（{encoding}）")
        fm, body = split_frontmatter(text)
        has_frontmatter = bool(re.match(r"^---\s*\n.*?\n---", text, re.S))
        title = ""
        for line in body.splitlines():
            if line.startswith("# "):
                title = line[2:].strip()
                break
        scope = (fm.get("scope") or "shared").strip().lower()
        if scope not in SCOPES:
            scope = "shared"
        status = (fm.get("status") or "hot").strip().lower()
        if status not in STATUSES:
            status = "hot"
        confidence = (fm.get("confidence") or "single").strip().lower()
        if confidence not in CONFIDENCES:
            confidence = "single"
        entries.append({
            "path": path,
            "file": path.name,
            "id": (fm.get("id") or path.stem).strip(),
            "scope": scope,
            "date": (fm.get("date") or "").strip(),
            "tags": parse_list(fm.get("tags", "")),
            "areas": parse_list(fm.get("areas", "")),
            "symptoms": parse_list(fm.get("symptoms", "")),
            "pinned": parse_bool(fm.get("pinned", "")),
            "last_used": (fm.get("last_used") or "").strip(),
            "use_count": int(fm.get("use_count") or 0),
            "status": status,
            "confidence": confidence,
            "symptom_key": (fm.get("symptom_key") or "").strip(),
            "supersedes": (fm.get("supersedes") or "").strip(),
            "source_task": (fm.get("source_task") or "").strip(),
            "has_status": "status" in fm,
            "has_frontmatter": has_frontmatter,
            "has_areas": bool(parse_list(fm.get("areas", ""))),
            "has_symptoms": bool(parse_list(fm.get("symptoms", ""))),
            "title": title or (fm.get("id") or path.stem),
        })
    return entries, problems


# ── 排序与配额 ──────────────────────────────────────────────────────────
def score(entry: dict, today: _dt.date) -> int:
    """可解释的排序分：pinned > 使用次数 > 新鲜度 > 团队确认 > 有 areas。"""
    ref = parse_date(entry["last_used"]) or parse_date(entry["date"])
    recency = 0
    if ref is not None:
        days = (today - ref).days
        recency = 30 if days <= 7 else 20 if days <= 30 else 10 if days <= 90 else 0
    usage = min(entry["use_count"], 5) * 8
    conf = 20 if entry["confidence"] == "team" else 4
    area = 4 if entry["has_areas"] else 0
    return (100 if entry["pinned"] else 0) + usage + recency + conf + area


def order_hot(items, today):
    return sorted(items, key=lambda e: (not e["pinned"], -score(e, today), e["date"] or "", e["file"]))


def enforce_quota(hot, today):
    """按域配额收缩 hot，返回被降级的条目。pinned 不参与降级。"""
    demoted = []
    by_scope = {}
    for e in hot:
        by_scope.setdefault(e["scope"], []).append(e)
    keep = []
    for scope, items in by_scope.items():
        limit = QUOTA.get(scope, QUOTA["shared"])
        ranked = order_hot(items, today)
        for i, e in enumerate(ranked):
            if i < limit or e["pinned"]:
                keep.append(e)
            else:
                demoted.append(e)
    return keep, demoted


# ── 索引渲染 ────────────────────────────────────────────────────────────
def cell(value: str, limit: int = 220) -> str:
    value = re.sub(r"\s+", " ", value or "").strip().replace("|", "\\|")
    return value if len(value) <= limit else value[: limit - 1] + "…"


def render_table(entries):
    lines = ["| scope | tags | 症状 / 触发 | entry |", "|---|---|---|---|"]
    for e in entries:
        tags = ", ".join(e["tags"][:5]) or "—"
        extra = []
        if e["areas"]:
            extra.append("area: " + ", ".join(e["areas"][:3]))
        if e["symptoms"]:
            extra.append("symptom: " + ", ".join(e["symptoms"][:3]))
        symptom = cell(e["title"])
        if extra:
            symptom += "（" + cell("; ".join(extra), 120) + "）"
        lines.append(f"| {cell(e['scope'], 20)} | {cell(tags, 100)} | {symptom} | [link](entries/{e['file']}) |")
    return lines


def read_rules(root: Path):
    path = rules_path(root)
    if path.is_file():
        text, _enc = read_text_any(path)
        return (text or "").strip(), True
    return "", False


def write_indexes(root: Path):
    """生成 index.md / views/<scope>.md / cold.md；返回 (hot, cold, retired, demoted)。"""
    today = _dt.date.today()
    entries, _problems = load_entries(root, normalize=True)
    for e in entries:
        e["score"] = score(e, today)
    hot_all = [e for e in entries if e["status"] == "hot"]
    cold = [e for e in entries if e["status"] == "cold"]
    retired = [e for e in entries if e["status"] == "retired"]

    # sync 只重建视图，不做隐式降级：配额超限由 cool 处理、check 点名，
    # 避免「跑一次 sync 就有条目悄悄离开 hot」。
    hot = order_hot(hot_all, today)
    demoted = []

    views = {}
    for scope in SCOPES:
        views[scope] = order_hot([e for e in hot if e["scope"] == scope], today)

    rules_text, rules_exists = read_rules(root)
    rules_block = rules_text or "（`.harness/rules/engineering.md` 尚未填写：跨模块必守的工程经验写在那里）"

    router = [
        "# 工程记忆索引（hot 路由表）",
        "",
        "> 默认只读本文件：先看「通用法则」，再按本任务涉及的域打开 `views/<scope>.md`；",
        "> cold 条目用 `memory_index.py search --terms …` 或翻 `cold.md` 按需查。",
        f"> hot {len(hot)} · cold {len(cold)} · retired {len(retired)} · 更新 {today.isoformat()}",
        "",
        "## 通用法则（每次必读）",
        "",
        rules_block,
        "",
        "## 按域查看（只读与任务相关的域）",
        "",
        "| scope | hot | 配额 | areas 摘要 | 视图 |",
        "|---|---|---|---|---|",
    ]
    for scope in SCOPES:
        items = views[scope]
        areas = sorted({a.split("/")[-2] if a.rstrip("/**").count("/") >= 1 else a.strip("*") for e in items for a in e["areas"]})
        areas = [a for a in areas if a][:4]
        link = f"[views/{scope}.md](views/{scope}.md)"
        router.append(f"| {scope} | {len(items)} | {QUOTA.get(scope, QUOTA['shared'])} | {cell(', '.join(areas) or '—', 60)} | {link} |")
    recent = sorted([e for e in entries if e["status"] != "retired"], key=lambda e: (e["date"] or "", e["file"]), reverse=True)[:5]
    router += ["", "## 最近新增（观察位，默认 cold）", ""]
    if recent:
        for e in recent:
            router.append(f"- {e['date'] or '?'} {e['scope']} `{e['status']}` [{cell(e['title'], 80)}](entries/{e['file']})")
    else:
        router.append("（暂无条目）")
    router.append("")
    (root / "index.md").write_text("\n".join(router), encoding="utf-8")

    views_dir = root / "views"
    views_dir.mkdir(exist_ok=True)
    for scope in SCOPES:
        items = views[scope]
        lines = [
            f"# 记忆视图 — {scope}（hot {len(items)} / 配额 {QUOTA.get(scope, QUOTA['shared'])}）",
            "",
            "> 只在本任务涉及该域时读本文件；cold 条目用 `memory_index.py search --scope "
            f"{scope} --terms …` 查。",
            "",
        ]
        if items:
            lines += render_table(items)
        else:
            lines.append("本域暂无 hot 条目。")
        lines.append("")
        (views_dir / f"{scope}.md").write_text("\n".join(lines), encoding="utf-8")

    cold_lines = [
        "# 工程记忆冷索引（cold）",
        "",
        "> 默认不读。用 `memory_index.py search` 按 scope/areas/症状关键词检索后，再读命中的 entry。",
        f"> cold {len(cold)} 条 · 条目文件仍在 `entries/`，不删除。",
        "",
        "## cold 条目",
        "",
    ] + render_table(sorted(cold, key=lambda e: (e["scope"], e["date"], e["file"]))) + [""]
    (root / "cold.md").write_text("\n".join(cold_lines), encoding="utf-8")
    return hot, cold, retired, demoted


# ── 检索 ────────────────────────────────────────────────────────────────
def _norm_tokens(values):
    tokens = set()
    for value in values:
        for t in re.split(r"[^a-z0-9\u4e00-\u9fff]+", str(value).lower()):
            if len(t) >= 2 and not t.isdigit():
                tokens.add(t)
    return tokens


def _jaccard(a, b):
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _trigrams(text: str):
    s = re.sub(r"\s+", "", (text or "").lower())
    return {s[i:i + 3] for i in range(max(0, len(s) - 2))}


def _area_keys(areas):
    keys = set()
    for a in areas:
        value = a.rstrip("/*").strip("/")
        if not value:
            continue
        parts = [p for p in value.split("/") if p]
        keys.add(parts[-1] if parts else value)
    return keys


def similarity(a: dict, b: dict) -> float:
    """确定性相似度（0~1）：symptoms 为主，tags/areas 辅助。"""
    if a.get("symptom_key") and a.get("symptom_key") == b.get("symptom_key"):
        return 1.0
    s = _jaccard(_norm_tokens(a["symptoms"]), _norm_tokens(b["symptoms"]))
    t = _jaccard({x.lower() for x in a["tags"]}, {x.lower() for x in b["tags"]})
    area_hit = bool(_area_keys(a["areas"]) & _area_keys(b["areas"]))
    g = _jaccard(_trigrams(a["title"]), _trigrams(b["title"]))
    return max(s, t * (1.0 if area_hit else 0.5), g * (0.8 if area_hit else 0.6))


def dup_suspects(entries, target=None, threshold=0.5):
    """返回 [(score, entry)]，按相似度降序。target 为空时做全库两两检查（只报一次）。"""
    pool = [e for e in entries if e["status"] != "retired"]
    found = []
    if target is not None:
        for e in pool:
            if e["file"] == target["file"] or e["id"] == target["id"]:
                continue
            if e["scope"] != target["scope"]:
                continue
            value = similarity(target, e)
            if value >= threshold:
                found.append((value, e))
        return sorted(found, key=lambda x: -x[0])
    seen = set()
    for i, a in enumerate(pool):
        for b in pool[i + 1:]:
            if a["scope"] != b["scope"]:
                continue
            value = similarity(a, b)
            if value < threshold:
                continue
            key = tuple(sorted((a["id"], b["id"])))
            if key in seen:
                continue
            seen.add(key)
            found.append((value, a, b))
    return sorted(found, key=lambda x: -x[0])


def cmd_search(args):
    root = memory_root(args)
    entries, problems = load_entries(root)
    terms = [t.strip().lower() for t in re.split(r"[,;\s]+", args.terms or "") if t.strip()]
    areas = [a.strip().lower() for a in re.split(r"[,;\s]+", args.areas or "") if a.strip()]
    scope = (args.scope or "").strip().lower()
    today = _dt.date.today()
    hits = []
    for e in entries:
        if e["status"] == "retired":
            continue
        if scope and e["scope"] != scope:
            continue
        haystack = " ".join([e["title"], " ".join(e["tags"]), " ".join(e["symptoms"]), " ".join(e["areas"])]).lower()
        if terms and not all(t in haystack for t in terms):
            continue
        if areas and not any(a in " ".join(e["areas"]).lower() or a in " ".join(e["symptoms"]).lower() for a in areas):
            continue
        points = 0
        for t in terms:
            if t in {x.lower() for x in e["tags"]}:
                points += 6
            if t in " ".join(e["symptoms"]).lower():
                points += 5
            if t in e["title"].lower():
                points += 3
            if t in " ".join(e["areas"]).lower():
                points += 4
        points += 4 if scope and e["scope"] == scope else 0
        points += 3 if e["status"] == "hot" else 0
        ref = parse_date(e["last_used"]) or parse_date(e["date"])
        if ref is not None and (today - ref).days <= 30:
            points += 2
        hits.append((points, e))
    hits.sort(key=lambda x: (-x[0], x[1]["status"] != "hot", x[1]["date"] or "", x[1]["file"]))
    shown = hits[: max(1, args.limit)]
    cold_hits = sum(1 for _p, e in shown if e["status"] == "cold")
    log = local_path(root, "memory-search.jsonl")
    if args.log:
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": _dt.datetime.now().isoformat(timespec="seconds"),
                                 "scope": scope or None, "terms": len(terms),
                                 "hits": len(shown), "coldHits": cold_hits}, ensure_ascii=False) + "\n")
    rows = [{
        "id": e["id"], "status": e["status"], "scope": e["scope"], "date": e["date"],
        "score": p, "title": e["title"], "file": e["file"],
    } for p, e in shown]
    if args.json:
        print(json.dumps({"terms": terms, "scope": scope or None, "hits": rows, "problems": problems}, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print(f"no match（terms={','.join(terms) or '-'} scope={scope or '-'}）；可去掉 --scope 或换关键词再试")
        return 0
    for r in rows:
        print(f"{r['score']:>3} {r['status']:<5} {r['scope']:<8} {r['date'] or '?'} {r['id']}  {cell(r['title'], 60)}")
        print(f"    read .harness/memory/entries/{r['file']}")
    print(f"→ {len(rows)} 条（cold {cold_hits}）；真读过并起作用的条目用 touch 保活")
    return 0


# ── 写入口 ──────────────────────────────────────────────────────────────
def _slugify(text: str) -> str:
    text = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return text[:60] or "entry"


def cmd_add(args):
    root = memory_root(args)
    src = Path(args.file)
    if not src.is_file():
        raise SystemExit(f"草稿不存在：{src}")
    text, encoding = read_text_any(src)
    if text is None:
        raise SystemExit(f"草稿不是 UTF-8/GBK/UTF-16：{src}")
    fm, body = split_frontmatter(text)
    missing = [k for k in ("id", "date", "scope", "tags") if not (fm.get(k) or "").strip()]
    if missing:
        raise SystemExit(f"草稿缺少 frontmatter 字段：{', '.join(missing)}（模板见 memory/templates/entry.md）")
    scope = fm["scope"].strip().lower()
    if scope not in SCOPES:
        raise SystemExit(f"scope 非法：{scope}（只能是 {'/'.join(SCOPES)}）")
    entries, _problems = load_entries(root)
    ident = fm["id"].strip()
    if any(e["id"] == ident for e in entries):
        raise SystemExit(f"id 已存在：{ident}（合并请用 --supersedes；确需覆盖用 --force）")
    date = fm["date"].strip()[:10]
    prefix = f"M-{date.replace('-', '')}-{scope}-"
    slug = (fm.get("slug") or "").strip()
    if not slug and ident.startswith(prefix):
        slug = ident[len(prefix):]
    if not slug:
        slug = ident.split("-")[-1]
    file_name = f"{date}_{scope}_{_slugify(slug)}.md"
    if src.name.endswith(".md") and re.match(r"^\d{4}-\d{2}-\d{2}_", src.name):
        file_name = src.name
    title = ""
    for line in body.splitlines():
        if line.startswith("# "):
            title = line[2:].strip()
            break
    target = {
        "file": file_name, "id": ident, "scope": scope, "title": title,
        "date": date, "tags": parse_list(fm.get("tags", "")),
        "areas": parse_list(fm.get("areas", "")), "symptoms": parse_list(fm.get("symptoms", "")),
        "symptom_key": (fm.get("symptom_key") or "").strip(),
        "status": "cold", "confidence": (fm.get("confidence") or "single").strip().lower(),
    }
    if args.supersedes:
        target["supersedes"] = args.supersedes
    suspects = dup_suspects(entries, target=target)
    if suspects and not args.force:
        top = suspects[:3]
        lines = [f"疑似重复（{len(suspects)} 条，最高 {top[0][0]:.2f}）："]
        for value, e in top:
            lines.append(f" - {value:.2f} {e['id']}  {cell(e['title'], 70)}")
        lines.append("确认是同一问题：不要新建，把新信息合并进现有条目；确属新问题：加 --force 或写 --supersedes <id> 后重跑。")
        raise SystemExit("\n".join(lines))
    abs_path = root / "entries" / file_name
    if abs_path.exists() and not args.force:
        raise SystemExit(f"条目文件已存在：entries/{file_name}")
    status = target["status"]
    conf = target["confidence"] if target["confidence"] in CONFIDENCES else "single"
    header = [
        "---",
        f"id: {ident}",
        f"date: {date}",
        f"scope: {scope}",
        "tags: [" + ", ".join(target["tags"]) + "]",
        "areas: [" + ", ".join(target["areas"]) + "]",
        "symptoms: [" + ", ".join(target["symptoms"]) + "]",
        f"pinned: {'true' if parse_bool(fm.get('pinned', '')) else 'false'}",
        "last_used:",
        "use_count: 0",
        f"status: {status}",
        f"confidence: {conf}",
    ]
    if target.get("symptom_key"):
        header.append(f"symptom_key: {target['symptom_key']}")
    if target.get("supersedes"):
        header.append(f"supersedes: {target['supersedes']}")
    if args.task:
        header.append(f"source_task: {args.task}")
    header.append("---")
    abs_path.write_text("\n".join(header) + "\n" + body.lstrip("\n"), encoding="utf-8")
    if target.get("supersedes"):
        for e in entries:
            if e["id"] == target["supersedes"]:
                set_frontmatter(e["path"], {"status": "retired"})
                break
    hot, cold, retired, demoted = write_indexes(root)
    out = {
        "created": f".harness/memory/entries/{file_name}", "id": ident, "scope": scope,
        "status": status, "confidence": conf,
        "supersedes": target.get("supersedes") or None,
        "suspects": [{"id": e["id"], "score": round(v, 2)} for v, e in suspects[:3]],
        "hot": len(hot), "cold": len(cold),
    }
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    print(f"created: entries/{file_name}（{scope}，status={status}，confidence={conf}）")
    if out["supersedes"]:
        print(f"superseded: {out['supersedes']} → retired")
    print(f"hot={len(hot)} cold={len(cold)}；条目默认 cold，被本任务实际读取后再 touch 升 hot")
    return 0


# ── 同步 / 降温 / 提升 / 计数 ───────────────────────────────────────────
def cmd_sync(args):
    root = memory_root(args)
    hot, cold, retired, demoted = write_indexes(root)
    if args.json:
        print(json.dumps({"hot": len(hot), "cold": len(cold), "retired": len(retired),
                          "demoted": [e["id"] for e in demoted]}, ensure_ascii=False))
        return 0
    for e in demoted:
        print(f"DEMOTE {e['scope']:<8} {e['id']}（超出 {e['scope']} 配额 {QUOTA.get(e['scope'], QUOTA['shared'])}）")
    print(f"memory indexes synced: hot={len(hot)} cold={len(cold)} retired={len(retired)}")
    return 0


def cmd_cool(args):
    root = memory_root(args)
    today = _dt.date.today()
    cutoff = today - _dt.timedelta(days=max(1, args.days))
    entries, _problems = load_entries(root, normalize=True)
    candidates = []
    for e in entries:
        if e["status"] != "hot" or e["pinned"]:
            continue
        ref = parse_date(e["last_used"]) or parse_date(e["date"])
        if ref is not None and ref <= cutoff:
            candidates.append(e)
    # 年龄是主信号；某域仍超配额时，按分数从低到高降温（不再全局按日期淘汰）。
    # pinned 永不自动降温：即使配额因此超限也保留，由 check 提示调配额。
    dropped = {e["file"] for e in candidates}
    for scope, limit in QUOTA.items():
        remaining = [e for e in entries if e["status"] == "hot" and e["scope"] == scope and e["file"] not in dropped]
        overflow = len(remaining) - limit
        if overflow <= 0:
            continue
        rest = order_hot([e for e in remaining if not e["pinned"]], today)
        for e in rest[:overflow]:
            candidates.append(e)
            dropped.add(e["file"])
    for e in candidates:
        print(f"COOL {e['scope']:8} {e['date'] or '?':10} {e['file']}")
    if not candidates:
        print(f"no hot entries older than {args.days} days (cutoff {cutoff.isoformat()})")
        return 0
    if args.apply:
        for e in candidates:
            set_frontmatter(e["path"], {"status": "cold"})
        hot, cold, retired, demoted = write_indexes(root)
        print(f"applied: moved {len(candidates)} entries to cold（hot={len(hot)} cold={len(cold)}）")
    else:
        print("dry-run: pass --apply to move them to cold")
    return 0


def cmd_promote(args):
    root = memory_root(args)
    entries, _problems = load_entries(root, normalize=True)
    e = find_entry(entries, args.id)
    set_frontmatter(e["path"], {"status": "hot", "last_used": _dt.date.today().isoformat()})
    write_indexes(root)
    print(f"promoted: {e['id']}")
    return 0


def find_entry(entries, ident: str):
    ident = ident.strip()
    for e in entries:
        if e["id"] == ident or e["file"] == ident or e["file"].startswith(ident):
            return e
    raise SystemExit(f"memory entry not found: {ident}")


def cmd_touch(args):
    root = memory_root(args)
    today = _dt.date.today()
    ids = []
    if args.from_reads:
        log = local_path(root, "memory-reads.jsonl")
        if not log.is_file():
            print("no reads recorded（本机还没有 memory 读取记录）")
            return 0
        cutoff = _dt.date.today() - _dt.timedelta(days=max(1, args.days))
        seen = set()
        for line in log.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            at = parse_date(str(row.get("at", "")))
            ident = str(row.get("id") or row.get("file") or "")
            if not ident or (at is not None and at < cutoff):
                continue
            if ident in seen:
                continue
            seen.add(ident)
            ids.append(ident)
        if not ids:
            print(f"no reads in last {args.days} days")
            return 0
    elif args.id:
        ids = [args.id]
    else:
        raise SystemExit("用法：memory_index.py touch <id> | --from-reads [--days 7]")
    entries, _problems = load_entries(root, normalize=True)
    touched = []
    for ident in ids:
        try:
            e = find_entry(entries, ident)
        except SystemExit:
            continue
        set_frontmatter(e["path"], {
            "status": "hot",
            "last_used": today.isoformat(),
            "use_count": e["use_count"] + 1,
        })
        touched.append(e["id"])
    if not touched:
        print("no entry matched")
        return 0
    write_indexes(root)
    print(f"touched {len(touched)} entries: {', '.join(touched[:10])}{'…' if len(touched) > 10 else ''}")
    return 0


# ── 校验 ────────────────────────────────────────────────────────────────
def cmd_check(args):
    root = memory_root(args)
    today = _dt.date.today()
    entries, problems = load_entries(root)
    errors = list(problems)
    warnings = []

    ids = {}
    for e in entries:
        if e["id"] in ids:
            errors.append(f"duplicate id: {e['id']} ({ids[e['id']]} / {e['file']})")
        ids[e["id"]] = e["file"]

    by_scope_key = {}
    for e in entries:
        if e["status"] == "retired":
            continue
        if e["symptom_key"]:
            k = (e["scope"], e["symptom_key"])
            if k in by_scope_key:
                errors.append(f"symptom_key 重复：{e['scope']}/{e['symptom_key']}（{by_scope_key[k]} / {e['file']}）")
            by_scope_key[k] = e["file"]

    # index.md 只做路由（「最近新增」里也有 entry 链接），不算索引归属；cold/views 才算。
    router = root / "index.md"
    if not router.exists():
        errors.append("missing: index.md（运行 memory_index.py sync 生成）")
    else:
        text, encoding = read_text_any(router)
        if text is None:
            errors.append("无法解码：index.md（不是 UTF-8/GBK/UTF-16，请用 UTF-8 重新保存）")
        else:
            if encoding != "utf-8":
                errors.append(f"非 UTF-8 编码：index.md（{encoding}）")
            for rel in re.findall(r"\(entries/([^)]+\.md)\)", text):
                if not (root / "entries" / rel).is_file():
                    errors.append(f"broken link in index.md: {rel}")

    indexed = {}
    for name in ["cold.md"] + [f"views/{scope}.md" for scope in SCOPES]:
        path = root / name
        if not path.exists():
            errors.append(f"missing: {name}（运行 memory_index.py sync 生成）")
            continue
        text, encoding = read_text_any(path)
        if text is None:
            errors.append(f"无法解码：{name}（不是 UTF-8/GBK/UTF-16，请用 UTF-8 重新保存）")
            continue
        if encoding != "utf-8":
            errors.append(f"非 UTF-8 编码：{name}（{encoding}）")
        for rel in re.findall(r"\(entries/([^)]+\.md)\)", text):
            if not (root / "entries" / rel).is_file():
                errors.append(f"broken link in {name}: {rel}")
            if rel in indexed:
                errors.append(f"entry appears in both indexes: {rel} ({indexed[rel]} / {name})")
            indexed[rel] = name

    hot = [e for e in entries if e["status"] == "hot"]
    cold = [e for e in entries if e["status"] == "cold"]
    for e in hot:
        if e["file"] not in indexed:
            errors.append(f"hot entry missing from view: {e['file']}（views/{e['scope']}.md）")
        elif indexed[e["file"]] != f"views/{e['scope']}.md":
            errors.append(f"hot entry in wrong view: {e['file']}（应为 views/{e['scope']}.md）")
    for e in cold:
        if indexed.get(e["file"]) != "cold.md":
            errors.append(f"cold entry missing from cold.md: {e['file']}")

    for scope, limit in QUOTA.items():
        n = len([e for e in hot if e["scope"] == scope])
        if n > limit:
            errors.append(f"{scope} hot {n} > quota {limit}（运行 cool --apply 自动降温）")
    pinned = [e for e in hot if e["pinned"]]
    if len(pinned) > PINNED_MAX:
        warnings.append(f"pinned 条目 {len(pinned)} 条，超过建议上限 {PINNED_MAX}")

    missing_frontmatter = [e for e in entries if not e["has_frontmatter"]]
    if missing_frontmatter:
        warnings.append(f"{len(missing_frontmatter)} 条缺 frontmatter（无法参与检索/排序），例：{missing_frontmatter[0]['file']}")
    missing_status = [e for e in entries if not e["has_status"]]
    missing_areas = [e for e in entries if not e["has_areas"]]
    missing_symptoms = [e for e in entries if not e["has_symptoms"]]
    for label, items in (("status", missing_status), ("areas", missing_areas), ("symptoms", missing_symptoms)):
        if items:
            warnings.append(f"{len(items)} 条缺 {label}（影响检索/排序质量），例：{items[0]['file']}")

    suspects = dup_suspects(entries)
    if suspects:
        a, b = suspects[0][1], suspects[0][2]
        warnings.append(f"疑似重复 {len(suspects)} 组，最高 {suspects[0][0]:.2f}：{a['id']} / {b['id']}（考虑合并 + supersedes）")

    if problems:
        errors.append("修复：python3 .harness/scripts/memory_index.py encode（Windows 用 PowerShell Add-Content/重定向写的文件通常不是 UTF-8）")

    if args.json:
        print(json.dumps({"ok": not errors, "hot": len(hot), "cold": len(cold),
                          "errors": errors, "warnings": warnings}, ensure_ascii=False, indent=2))
        return 0 if not errors else 1
    if errors:
        print("memory index check FAILED")
        for item in errors:
            print(" -", item)
    for item in warnings:
        print(" ! ", item)
    if errors:
        return 1
    print(f"memory index check PASS (hot={len(hot)} cold={len(cold)} entries={len(entries)})")
    return 0


# ── 指标 ────────────────────────────────────────────────────────────────
def _read_jsonl(path: Path):
    rows = []
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return rows


def collect_stats(root: Path):
    today = _dt.date.today()
    entries, problems = load_entries(root)
    hot = [e for e in entries if e["status"] == "hot"]
    cold = [e for e in entries if e["status"] == "cold"]
    retired = [e for e in entries if e["status"] == "retired"]
    recent_cut = today - _dt.timedelta(days=30)

    def within30(value):
        d = parse_date(value)
        return d is not None and d >= recent_cut

    hot_by_scope = {s: len([e for e in hot if e["scope"] == s]) for s in SCOPES}
    quota_usage = {s: {"hot": hot_by_scope[s], "quota": QUOTA[s],
                       "pct": round(hot_by_scope[s] / QUOTA[s], 3)} for s in SCOPES}

    index_path = root / "index.md"
    index_text = index_path.read_text(encoding="utf-8") if index_path.is_file() else ""
    index_rows = len([l for l in index_text.splitlines() if l.startswith("| ") and not l.startswith("| scope | hot")])
    views = {}
    for s in SCOPES:
        p = root / "views" / f"{s}.md"
        text = p.read_text(encoding="utf-8") if p.is_file() else ""
        views[s] = {"rows": len([l for l in text.splitlines() if l.startswith("| ") and not l.startswith("| scope")]),
                    "chars": len(text)}
    rules_text, rules_exists = read_rules(root)

    zero_use = [e for e in entries if e["use_count"] == 0 and not within30(e["last_used"])]
    reads = _read_jsonl(local_path(root, "memory-reads.jsonl"))
    searches = _read_jsonl(local_path(root, "memory-search.jsonl"))
    reads30 = [r for r in reads if within30(str(r.get("at", "")))]
    searches30 = [r for r in searches if within30(str(r.get("at", "")))]
    cold_candidates = sum(int(r.get("coldHits") or 0) for r in searches30)
    distinct_reads = len({str(r.get("id")) for r in reads30 if r.get("id")})
    cold_hit_rate = round(min(1.0, distinct_reads / cold_candidates), 3) if cold_candidates else None
    suspects = dup_suspects(entries)

    stats = {
        "generatedAt": _dt.datetime.now().isoformat(timespec="seconds"),
        "entries": {"total": len(entries), "hot": len(hot), "cold": len(cold), "retired": len(retired),
                    "pinned": len([e for e in hot if e["pinned"]])},
        "hotByScope": hot_by_scope,
        "quota": dict(QUOTA),
        "quotaUsage": quota_usage,
        "index": {"rows": index_rows, "chars": len(index_text)},
        "views": views,
        "rules": {"exists": rules_exists, "chars": len(rules_text)},
        "contractGaps": {
            "missingFrontmatter": len([e for e in entries if not e["has_frontmatter"]]),
            "missingStatus": len([e for e in entries if not e["has_status"]]),
            "missingAreas": len([e for e in entries if not e["has_areas"]]),
            "missingSymptoms": len([e for e in entries if not e["has_symptoms"]]),
        },
        "use": {
            "zeroUse30d": round(len(zero_use) / len(entries), 3) if entries else None,
            "touchedDistinct30d": len({e["id"] for e in entries if within30(e["last_used"])}),
            "reads30d": len(reads30),
            "distinctReads30d": distinct_reads,
            "searches30d": len(searches30),
            "coldCandidates30d": cold_candidates,
            "coldHitRate30d": cold_hit_rate,
        },
        "dup": {"suspects": len(suspects)},
        "churn": {"added30d": len([e for e in entries if within30(e["date"])])},
        "problems": problems,
    }
    return stats


def cmd_stats(args):
    root = memory_root(args)
    stats = collect_stats(root)
    if args.write_trend:
        trend = local_path(root, "memory-stats.jsonl")
        trend.parent.mkdir(parents=True, exist_ok=True)
        with trend.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(stats, ensure_ascii=False) + "\n")
    if args.json:
        print(json.dumps(stats, ensure_ascii=False, indent=2))
        return 0
    e = stats["entries"]
    print(f"entries {e['total']}（hot {e['hot']} / cold {e['cold']} / retired {e['retired']} / pinned {e['pinned']}）")
    print("hot 配额：" + "  ".join(f"{s} {stats['hotByScope'][s]}/{QUOTA[s]}" for s in SCOPES))
    u = stats["use"]
    print(f"近 30 天：零使用 {u['zeroUse30d'] if u['zeroUse30d'] is not None else '-'} · 读 {u['reads30d']} 次 / {u['distinctReads30d']} 条 · 检索 {u['searches30d']} 次 · cold 命中率 {u['coldHitRate30d'] if u['coldHitRate30d'] is not None else '-'}")
    print(f"索引 {stats['index']['chars']} 字符 · 通用法则 {stats['rules']['chars']} 字符 · 疑似重复 {stats['dup']['suspects']} 组 · 近 30 天新增 {stats['churn']['added30d']}")
    return 0


# ── 转码 ────────────────────────────────────────────────────────────────
def cmd_encode(args):
    root = memory_root(args)
    entries, problems = load_entries(root, normalize=True)
    for name in ("index.md", "cold.md", "README.md", "templates/entry.md"):
        path = root / name
        if path.is_file():
            read_text_any(path, normalize=True)
    for scope in SCOPES:
        p = root / "views" / f"{scope}.md"
        if p.is_file():
            read_text_any(p, normalize=True)
    if problems:
        print("memory encode FAILED")
        for item in problems:
            print(" -", item)
        return 1
    print(f"memory files normalized to utf-8: entries={len(entries)}")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", help="memory directory (default: .harness/memory next to this script)")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("sync", help="regenerate index.md/views/cold.md from frontmatter")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_sync)

    p = sub.add_parser("search", help="search hot+cold entries by keywords/scope/areas")
    p.add_argument("--terms", default="")
    p.add_argument("--scope", default="")
    p.add_argument("--areas", default="")
    p.add_argument("--limit", type=int, default=SEARCH_LIMIT)
    p.add_argument("--json", action="store_true")
    p.add_argument("--no-log", dest="log", action="store_false", help="do not record search metrics")
    p.set_defaults(func=cmd_search, log=True)

    p = sub.add_parser("add", help="validate + dedupe + write a new entry (default cold)")
    p.add_argument("--file", required=True)
    p.add_argument("--task", default="")
    p.add_argument("--supersedes", default="")
    p.add_argument("--force", action="store_true")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_add)

    p = sub.add_parser("cool", help="demote unused hot entries (age + per-scope quota)")
    p.add_argument("--days", type=int, default=DEFAULT_COOL_DAYS)
    p.add_argument("--max-hot", type=int, default=0, help="legacy，忽略（配额见 QUOTA）")
    p.add_argument("--apply", action="store_true")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_cool)

    p = sub.add_parser("promote", help="promote an entry to hot")
    p.add_argument("id")
    p.set_defaults(func=cmd_promote)

    p = sub.add_parser("touch", help="record use (id or --from-reads) and keep it hot")
    p.add_argument("id", nargs="?")
    p.add_argument("--from-reads", action="store_true")
    p.add_argument("--days", type=int, default=7)
    p.set_defaults(func=cmd_touch)

    p = sub.add_parser("check", help="validate entries, views, quotas and duplicates")
    p.add_argument("--json", action="store_true")
    p.add_argument("--max-hot", type=int, default=0, help="legacy，忽略")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("stats", help="print memory metrics (JSON with --json)")
    p.add_argument("--json", action="store_true")
    p.add_argument("--write-trend", action="store_true", help="append to .harness/local/memory-stats.jsonl")
    p.set_defaults(func=cmd_stats)

    p = sub.add_parser("encode", help="rewrite entries/indexes saved as GBK/UTF-16 into UTF-8")
    p.set_defaults(func=cmd_encode)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    try:
        code = main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 - CLI 只输出一行原因，不把 traceback 抛给人
        print(f"memory_index: {type(exc).__name__}: {exc}", file=sys.stderr)
        code = 1
    raise SystemExit(code)
