#!/usr/bin/env python3
"""发票-订单核验：比对发票 PDF 解析结果与订单截图读取结果，输出差错报告 JSON。

用法:
    python reconcile.py <invoices.json> <orders.json> <report.json> [--tol 5.0]

核验规则（源自 PR 反馈）:
1. 发票按文件名序号排序，与订单截图顺序名义一一对应；金额不一致时用金额+品名匹配重定位。
2. 金额匹配容差 --tol（默认5元）：实付金额与发票价税合计相差在容差内视为「疑似立减/优惠差异」。
3. 检测项：
   - 发票号码重复（同号发票 → 疑似重复开票/重复提交）
   - 发票序号缺失（订单有、发票无 → 疑似漏发）
   - 发票无对应订单截图（→ 疑似多发或对应截图遗漏）
   - 订单无对应发票（→ 漏开发票或该单不报销）
   - 金额差异（实付 vs 发票，含退款剔除后的可报销金额）
4. 退款处理：订单中 refund>0 的部分已从可报销金额 receivable 剔除。
5. 运费/维修费等非商品费用：由订单读取阶段归入 shipping/service 字段，单独统计。
"""
import argparse
import json
import sys


def name_similarity(a, b):
    """粗略字符重合度 0~1。"""
    if not a or not b:
        return 0.0
    a, b = set(a), set(b)
    return len(a & b) / max(1, min(len(a), len(b)))


def subset_sum(orders, target, max_n=6, tol=0.05):
    """在 orders 中找一笔组合，其 receivable 之和≈target（合并开票场景）。"""
    import itertools
    for n in range(2, max_n + 1):
        for combo in itertools.combinations(orders, n):
            s = sum(o.get("receivable", 0) for o in combo)
            if abs(s - target) <= tol:
                return list(combo)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("invoices_json")
    ap.add_argument("orders_json")
    ap.add_argument("report_json")
    ap.add_argument("--tol", type=float, default=5.0)
    args = ap.parse_args()

    invoices = json.load(open(args.invoices_json, encoding="utf-8"))
    orders = json.load(open(args.orders_json, encoding="utf-8"))["orders"]

    issues = []          # 差错清单
    pairings = []        # 发票↔订单配对结果

    # ---------- 1. 发票内部检查 ----------
    by_no = {}
    for inv in invoices:
        if inv.get("invoice_no"):
            by_no.setdefault(inv["invoice_no"], []).append(inv)
    for no, group in by_no.items():
        if len(group) > 1:
            issues.append({
                "level": "严重", "type": "发票号码重复",
                "detail": f"发票号码 {no} 出现在 {len(group)} 个文件: "
                          + ", ".join(g["file"] for g in group)
                          + f"（金额均为 ¥{group[0]['total']}）",
                "suggestion": "疑似重复开票或重复提交，人工确认是否为同一张发票的两份拷贝；若为两笔交易误用同号，需重新开票",
            })
    seqs = sorted([i["seq"] for i in invoices if i["seq"] is not None])
    if seqs:
        missing_seq = [s for s in range(min(seqs), max(seqs) + 1) if s not in seqs]
        for s in missing_seq:
            issues.append({
                "level": "严重", "type": "发票序号缺失",
                "detail": f"序号 {s} 的发票在文件包中不存在（现有序号 {min(seqs)}–{max(seqs)}）",
                "suggestion": "确认该序号对应的订单截图是否漏开发票，或发票文件遗漏",
            })
    for inv in invoices:
        if inv.get("needs_vision"):
            issues.append({
                "level": "提示", "type": "发票为扫描件",
                "detail": f"{inv['file']} 无法提取文本，需人工/视觉识别",
                "suggestion": "请人工核对该发票金额",
            })

    # ---------- 2. 配对（三阶段：精确1:1 → 组合多对多 → 容差匹配） ----------
    used_orders = set()
    order_by_shot = {o["shot"]: o for o in orders}

    def active_orders():
        return [o for o in orders
                if o["shot"] not in used_orders
                and not o["type"].endswith("辅助页")
                and o.get("receivable", 0) > 0
                and "重复截图" not in o.get("note", "")]

    def name_sim_inv_ord(inv, o):
        inv_names = "".join(i["name"] + i.get("spec", "") for i in inv["items"])
        ord_names = "".join(i["name"] for i in o["items"])
        return name_similarity(inv_names, ord_names)

    # 2.0 同号同额发票 → 判定重复文件，仅第一份参与配对
    dup_files = set()
    seen_no = {}
    for inv in invoices:
        no = inv.get("invoice_no")
        if not no or inv.get("needs_vision"):
            continue
        if no in seen_no and abs((seen_no[no]["total"] or 0) - (inv["total"] or 0)) < 0.005:
            dup_files.add(inv["seq"])
        else:
            seen_no[no] = inv

    # 2.1 精确 1:1 匹配
    pairings = []
    active_invoices = [i for i in invoices
                       if i["seq"] is not None and not i.get("needs_vision")
                       and i["seq"] not in dup_files]

    def try_pair(inv, orders_pool, tol):
        """在 orders_pool 中为发票找最佳订单（金额容差内，按品名重合度择优）。"""
        best, best_score = None, -1.0
        for o in orders_pool:
            r = o.get("receivable", o["paid"])
            diff = abs(r - inv["total"])
            if diff > tol:
                continue
            score = name_sim_inv_ord(inv, o) - diff * 0.01
            if score > best_score:
                best, best_score = o, score
        return best

    for inv in sorted(active_invoices, key=lambda x: -x["total"]):
        o = try_pair(inv, active_orders(), 0.005)
        if o:
            used_orders.add(o["shot"])
            pairings.append((inv, [o], "一致"))

    # 2.2 组合匹配：一张发票覆盖多笔订单（合并开票），组合金额须近乎精确
    for inv in sorted(active_invoices, key=lambda x: -x["total"]):
        if any(p[0] is inv for p in pairings):
            continue
        pool = sorted(active_orders(), key=lambda o: -o.get("receivable", 0))
        found = subset_sum(pool, inv["total"], max_n=6, tol=0.05)
        if found:
            for o in found:
                used_orders.add(o["shot"])
            pairings.append((inv, found, "组合开票"))

    # 2.3 容差匹配（剩余，疑似立减/零差）
    for inv in sorted(active_invoices, key=lambda x: -x["total"]):
        if any(p[0] is inv for p in pairings):
            continue
        o = try_pair(inv, active_orders(), args.tol)
        if o:
            used_orders.add(o["shot"])
            pairings.append((inv, [o], "金额差异(疑似立减/优惠)"))

    # 输出 pairings
    pairings_out = []
    used_invoices = set()
    for inv, os_, status in sorted(pairings, key=lambda p: p[0]["seq"] or 0):
        used_invoices.add(inv["seq"])
        rec = {
            "invoice_seq": inv["seq"], "invoice_file": inv["file"],
            "invoice_no": inv["invoice_no"], "invoice_total": inv["total"],
            "invoice_seller": inv.get("seller"),
            "shots": [o["shot"] for o in os_],
            "shops": [o["shop"] for o in os_],
            "order_paid": round(sum(o["paid"] for o in os_), 2),
            "order_refund": round(sum(o.get("refund", 0) for o in os_), 2),
            "order_receivable": round(sum(o.get("receivable", 0) for o in os_), 2),
        }
        rec["diff"] = round(rec["order_receivable"] - inv["total"], 2)
        rec["status"] = status if abs(rec["diff"]) < 0.005 else f"{status}（差 ¥{rec['diff']}）"
        pairings_out.append(rec)

    for rec in pairings_out:
        if len(rec["shots"]) == 1 and rec["shots"][0] != rec["invoice_seq"]:
            issues.append({
                "level": "提示", "type": "顺序错位",
                "detail": f"发票序号 {rec['invoice_seq']}（¥{rec['invoice_total']}）实际对应截图 "
                          f"{rec['shots'][0]}（{rec['shops'][0]}），与名义顺序不一致",
                "suggestion": "人工标注顺序有偏差，合并打印 PDF 时以核对表为准即可",
            })

    # 订单无发票
    for o in orders:
        if o["shot"] in used_orders or o["type"].endswith("辅助页"):
            continue
        r = o.get("receivable", o["paid"])
        if o.get("receivable", 1) == 0 and "重复" in o.get("note", ""):
            continue
        issues.append({
            "level": "警告", "type": "订单截图无对应发票",
            "detail": f"截图 {o['shot']}（{o['shop']}，实付 ¥{o['paid']}"
                      + (f"，退款后可报销 ¥{r}" if o.get("refund") else "")
                      + "）没有金额匹配的发票",
            "suggestion": "确认是否漏开发票，或该订单不属于本次报销范围",
        })

    # 未配对发票清单（供核对表列出并标注）：未配对 + 同号重复文件
    paired_seqs = set(p["invoice_seq"] for p in pairings_out)
    unpaired_invoices = []
    for inv in sorted(invoices, key=lambda x: x["seq"] or 0):
        if inv["seq"] is None or inv.get("needs_vision"):
            reason = "扫描件，未能自动解析"
        elif inv["seq"] in dup_files:
            reason = "同号重复发票文件（另一份已参与核对，本行不计入合计）"
        elif inv["seq"] not in paired_seqs:
            reason = "未配对到订单截图"
        else:
            continue
        unpaired_invoices.append({
            "invoice_seq": inv["seq"], "invoice_file": inv["file"],
            "invoice_no": inv.get("invoice_no"), "invoice_seller": inv.get("seller"),
            "invoice_total": inv["total"], "reason": reason,
        })

    # ---------- 3. 统计 ----------
    shipping_total = round(sum(o.get("shipping", 0) or 0 for o in orders
                               if not o["type"].endswith("辅助页")
                               and o.get("receivable", 0) > 0), 2)
    refund_total = round(sum(o.get("refund", 0) or 0 for o in orders), 2)
    receivable_total = round(sum(o.get("receivable", 0) or 0 for o in orders
                                 if not o["type"].endswith("辅助页")), 2)
    invoice_total = round(sum(i["total"] for i in invoices
                              if i["seq"] in used_invoices), 2)

    report = {
        "summary": {
            "发票张数": len(invoices),
            "重复发票文件": len(dup_files),
            "订单截图张数": len(orders),
            "有效订单数": len([o for o in orders if not o["type"].endswith("辅助页")]),
            "配对成功": len(pairings_out),
            "发票未配对": len([i for i in active_invoices if i["seq"] not in used_invoices]),
            "订单无对应发票": len([i for i in issues if i["type"] == "订单截图无对应发票"]),
            "可报销金额(订单口径)": receivable_total,
            "发票金额合计(已配对)": invoice_total,
            "总差额": round(receivable_total - invoice_total, 2),
            "退款合计": refund_total,
            "运费合计": shipping_total,
            "差错条数": len(issues),
        },
        "pairings": pairings_out,
        "unpaired_invoices": unpaired_invoices,
        "issues": issues,
    }
    with open(args.report_json, "w", encoding="utf-8") as fp:
        json.dump(report, fp, ensure_ascii=False, indent=2)
    print(json.dumps(report["summary"], ensure_ascii=False, indent=2))
    print(f"\n差错 {len(issues)} 条，详见 {args.report_json}")


if __name__ == "__main__":
    sys.exit(main())
