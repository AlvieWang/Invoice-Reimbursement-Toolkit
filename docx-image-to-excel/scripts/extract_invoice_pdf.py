#!/usr/bin/env python3
"""批量解析发票 PDF（文本型全电发票为主），输出 JSON 供核验。

用法:
    python extract_invoice_pdf.py <invoices_dir> <output.json>

- 目录下按文件名自然排序（序号前缀 → 数值排序），序号来自文件名前缀（人工标定）。
- 每张发票提取：序号、文件名、发票号码、开票日期、购买方、销售方、价税合计（小写）、
  商品行（名称/规格/金额）、原始文本词数（用于判断扫描件）。
- 词数过少（<30/页）视为扫描件/图片型 PDF，标记 needs_vision=true，需 AI 视觉识别兜底。

依赖: pymupdf（pip install pymupdf）
"""
import argparse
import json
import os
import re
import sys

import pymupdf

Y_TOL = 4.0  # 同一行的 y 容差


def natural_key(name):
    m = re.match(r"(\d+)", os.path.basename(name))
    return (int(m.group(1)) if m else 10 ** 9, name)


def row_of(y, rows):
    for r in rows:
        if abs(r - y) < Y_TOL:
            return r
    rows.append(y)
    return y


def parse_invoice(path):
    doc = pymupdf.open(path)
    page = doc[0]
    words = page.get_text("words")  # [x0,y0,x1,y1,text,...]
    info = {
        "file": os.path.basename(path),
        "pages": len(doc),
        "needs_vision": False,
        "invoice_no": None,
        "date": None,
        "buyer": None,
        "seller": None,
        "total": None,       # 价税合计（小写）数值
        "items": [],         # [{name, spec, amount}]
        "words_count": len(words),
    }

    if len(words) < 30:
        info["needs_vision"] = True
        return info

    # 按 y 聚成行
    rows = []
    lines = {}  # row_y -> list of (x0, text)
    for w in sorted(words, key=lambda w: (w[1], w[0])):
        y, x, t = w[1], w[0], w[4]
        ry = row_of(y, rows)
        lines.setdefault(ry, []).append((x, t))
    for ry in lines:
        lines[ry].sort()

    def find_label(label, startswith=False):
        for ry, ws in lines.items():
            joined = "".join(t for _, t in ws)
            if (joined.startswith(label) if startswith else label in joined):
                return ry, ws
        return None, None

    # 发票号码 / 开票日期：标签同行右侧
    for label, key in (("发票号码", "invoice_no"), ("开票日期", "date")):
        ry, ws = find_label(label)
        if ws:
            for x, t in ws:
                if t == label or t.rstrip("：:") == label:
                    continue
                if x > 300:  # 标签在 x≈438，值在其右侧
                    v = t
                    # 若值与标签合并在同一词（如 "发票号码:2633..."）
                    m = re.search(r"(\d{15,})", t)
                    if key == "invoice_no" and m:
                        v = m.group(1)
                    if key == "invoice_no" and re.fullmatch(r"\d{15,}", v):
                        info[key] = v
                    if key == "date" and "年" in v:
                        info[key] = v
                    break

    # 购/销方名称：两个 "名称：" 标签行，买方 x<300，卖方 x>300
    name_rows = [(ry, ws) for ry, ws in lines.items()
                 if any(t.rstrip("：:") == "名称" and x < 60 for x, t in ws)]
    for ry, ws in name_rows[:2]:
        for x, t in ws:
            if x < 60 or t == "名称：":
                continue
            if x < 300 and info["buyer"] is None:
                info["buyer"] = t
            elif x > 300 and info["seller"] is None:
                info["seller"] = t

    # 价税合计（小写）
    ry, ws = find_label("小写")
    if ws:
        joined = "".join(t for _, t in ws)
        m = re.search(r"[¥¥]?([0-9,]+\.\d{2})", joined)
        if m:
            info["total"] = float(m.group(1).replace(",", ""))
        else:
            for x, t in ws:
                m2 = re.search(r"[¥¥]([0-9,]+\.\d{2})", t)
                if m2:
                    info["total"] = float(m2.group(1).replace(",", ""))
                    break

    # 商品行：表头行 y 与「合计/大写/小写」行 y 之间
    hdr_y = None
    for ry, ws in lines.items():
        if "项目名称" in "".join(t for _, t in ws):
            hdr_y = ry
            break
    end_y = None
    if hdr_y is not None:
        for ry in sorted(lines):
            if ry > hdr_y:
                j = "".join(t for _, t in lines[ry])
                if re.search(r"合\s*计|大写|小写", j):
                    end_y = ry
                    break
        item_rows = [ry for ry in sorted(lines)
                     if hdr_y + 2 < ry < (end_y - 2 if end_y is not None else 10 ** 9)]
        for ry in item_rows:
            ws = sorted(lines[ry])
            texts = [t for _, t in ws if t not in ("¥",)]
            name_parts = [t for x, t in ws if x < 118]
            spec_parts = [t for x, t in ws if 118 <= x < 190]
            amt = None
            for x, t in ws:
                if re.fullmatch(r"[¥¥]?[0-9,]+\.\d{2}", t) and 390 < x < 460:
                    amt = float(t.lstrip("¥¥").replace(",", ""))
                    break
            if not name_parts and amt is None:
                continue
            info["items"].append({
                "name": "".join(name_parts),
                "spec": "".join(spec_parts),
                "amount": amt,
            })
    return info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("invoices_dir")
    ap.add_argument("out_json")
    args = ap.parse_args()

    files = sorted(
        [f for f in os.listdir(args.invoices_dir) if f.lower().endswith(".pdf")],
        key=natural_key,
    )
    results = []
    for f in files:
        seq = None
        m = re.match(r"(\d+)", f)
        if m:
            seq = int(m.group(1))
        info = parse_invoice(os.path.join(args.invoices_dir, f))
        info["seq"] = seq
        results.append(info)
        tag = "VISION" if info["needs_vision"] else f"¥{info['total']}"
        print(f"{info['file']}: seq={seq} no={info['invoice_no']} total={tag} items={len(info['items'])}")

    with open(args.out_json, "w", encoding="utf-8") as fp:
        json.dump(results, fp, ensure_ascii=False, indent=2)
    print(f"\n共 {len(results)} 张，输出: {args.out_json}")


if __name__ == "__main__":
    sys.exit(main())
