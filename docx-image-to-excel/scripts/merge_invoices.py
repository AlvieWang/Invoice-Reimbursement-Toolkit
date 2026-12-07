#!/usr/bin/env python3
"""按订单截图顺序合并发票 PDF，真正缺失发票的订单插入占位提示页。

用法:
    python merge_invoices.py <invoices_dir> <report.json> <output.pdf> [--orders orders.json]

规则:
1. 以核验报告的配对表为准，按每张发票对应的最小截图序号升序排列。
2. 同号重复发票只合并一份（其余跳过并在日志中标注）。
3. 有可报销金额、但没有任何发票覆盖的订单（排除重复截图/辅助页）→ 各插入一张占位页。
4. 重复截图、辅助页（订单完成页、支付流水页等）不生成占位页。
"""
import argparse
import json
import os
import sys

import pymupdf


def add_placeholder(doc, title, note):
    ph = doc.new_page(width=595, height=842)
    ph.insert_text((110, 300), title, fontsize=22, fontname="china-s")
    ph.insert_text((110, 360), note, fontsize=13, fontname="china-s")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("invoices_dir")
    ap.add_argument("report_json")
    ap.add_argument("output_pdf")
    ap.add_argument("--orders", help="orders.json，用于识别无发票订单并插入占位页")
    args = ap.parse_args()

    report = json.load(open(args.report_json, encoding="utf-8"))
    pairings = report["pairings"]

    # 发票 seq -> 文件（文件名前缀数字）
    seq_file = {}
    for f in sorted(os.listdir(args.invoices_dir)):
        if not f.lower().endswith(".pdf"):
            continue
        seq_str = ""
        for ch in f[:-4]:
            if ch.isdigit():
                seq_str += ch
            else:
                break
        if seq_str:
            seq_file.setdefault(int(seq_str), f)

    # 同号重复发票：只保留第一份参与合并
    dup_seqs = set()
    seen_no = set()
    for p in pairings:
        no = p.get("invoice_no")
        if no and no in seen_no:
            dup_seqs.add(p["invoice_seq"])
        else:
            seen_no.add(no)

    # 配对发票按最小截图序号排序；未配对的排末尾
    entries = {}
    for p in pairings:
        seq = p["invoice_seq"]
        if seq not in seq_file or seq in entries:
            continue
        key = min(p["shots"]) if p.get("shots") else 10**9
        entries[seq] = (key, p)
    entries = sorted(((k, seq, p) for seq, (k, p) in entries.items()),
                     key=lambda e: e[0])

    # 无发票订单（占位页候选）：排除已配对截图、重复截图、辅助页
    placeholder_orders = []
    if args.orders:
        orders = json.load(open(args.orders, encoding="utf-8"))["orders"]
        covered = set(s for p in pairings for s in p.get("shots", []))
        for o in orders:
            if (o["shot"] not in covered
                    and o.get("receivable", 0) > 0
                    and not o["type"].endswith("辅助页")
                    and "重复截图" not in o.get("note", "")):
                placeholder_orders.append(o)
        placeholder_orders.sort(key=lambda o: o["shot"])

    out = pymupdf.open()
    log = []
    pi = 0  # placeholder 指针
    for key, seq, p in entries:
        while pi < len(placeholder_orders) and placeholder_orders[pi]["shot"] < key:
            o = placeholder_orders[pi]
            add_placeholder(out, f"截图序号 {o['shot']} 无对应发票",
                            f"{o['shop']}  实付 ¥{o['paid']}  可报销 ¥{o['receivable']}"
                            " — 请补开发票或确认是否报销")
            log.append(f"  ! 占位页：截图{o['shot']}（{o['shop']}，¥{o['receivable']}）无发票")
            pi += 1
        f = seq_file[seq]
        src = pymupdf.open(os.path.join(args.invoices_dir, f))
        out.insert_pdf(src)
        src.close()
        shots_str = ",".join(map(str, p.get("shots", []))) or "未配对"
        tag = "  [同号重复，仅并入一份]" if seq in dup_seqs else ""
        log.append(f"  + {f} (票{seq}, ¥{p['invoice_total']}) ↔ 截图[{shots_str}]{tag}")
    for o in placeholder_orders[pi:]:
        add_placeholder(out, f"截图序号 {o['shot']} 无对应发票",
                        f"{o['shop']}  实付 ¥{o['paid']}  可报销 ¥{o['receivable']}"
                        " — 请补开发票或确认是否报销")
        log.append(f"  ! 占位页：截图{o['shot']}（{o['shop']}，¥{o['receivable']}）无发票")

    out.save(args.output_pdf)
    # 未并入的发票文件（缺失/同号重复）
    merged_seqs = set(e[1] for e in entries)
    for seq in sorted(seq_file):
        if seq not in merged_seqs:
            log.append(f"  - 未并入 {seq_file[seq]}（票{seq}）：{'同号重复已去重' if seq in dup_seqs else '未配对到截图'}")
    print(f"合并完成: {args.output_pdf}，共 {len(out)} 页")
    print("\n".join(log))


if __name__ == "__main__":
    sys.exit(main())
