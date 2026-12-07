#!/usr/bin/env python3
"""根据核验报告生成报销核对 Excel（发票核对表 + 差错清单 + 订单明细）。

用法:
    python build_reconcile_excel.py <report.json> <orders.json> <output.xlsx>
"""
import json
import sys

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

THIN = Side(style="thin", color="CCCCCC")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
HEADER_FILL = PatternFill("solid", fgColor="4472C4")
HEADER_FONT = Font(bold=True, color="FFFFFF")
TOTAL_FILL = PatternFill("solid", fgColor="FFD966")
CENTER = Alignment(horizontal="center", vertical="center")
WRAP = Alignment(vertical="center", wrap_text=True)

LEVEL_FILL = {"严重": PatternFill("solid", fgColor="FFC7CE"),
              "警告": PatternFill("solid", fgColor="FFEB9C"),
              "提示": PatternFill("solid", fgColor="DDEBF7")}


def style_header(ws, row, ncols):
    for c in range(1, ncols + 1):
        cell = ws.cell(row=row, column=c)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = CENTER
        cell.border = BORDER


def main():
    report = json.load(open(sys.argv[1], encoding="utf-8"))
    orders = json.load(open(sys.argv[2], encoding="utf-8"))["orders"]
    out_path = sys.argv[3]
    pairings = report["pairings"]
    issues = report["issues"]
    summary = report["summary"]

    wb = Workbook()

    # ---------- Sheet1 发票核对表 ----------
    ws = wb.active
    ws.title = "发票核对表"
    ws.merge_cells("A1:L1")
    ws["A1"] = "发票-订单核对表"
    ws["A1"].font = Font(bold=True, size=14)
    ws["A1"].alignment = CENTER

    headers = ["发票序号", "发票文件", "发票号码", "销方名称", "发票金额",
               "对应截图", "店铺名称", "订单实付", "退款项", "可报销金额(实付-退款)",
               "运费", "差额", "核对状态", "备注"]
    ws.append([])
    ws.append(headers)
    style_header(ws, 3, len(headers))

    # 截图 -> 运费映射（运费/维修费等非商品费用在订单读取阶段归入 shipping）
    shot_shipping = {o["shot"]: o.get("shipping", 0) or 0 for o in orders}

    anomaly_rows = []
    for p in pairings:
        shots = ",".join(map(str, p.get("shots", []))) or "—"
        shops = "；".join(p.get("shops", [])) or "—"
        ship = round(sum(shot_shipping.get(s, 0) for s in p.get("shots", [])), 2)
        inv_t = p["invoice_total"]
        recv = p["order_receivable"]
        diff = round(recv - inv_t, 2)
        # 单项校验：|可报销 - 发票金额| ≤ 发票金额的 10%
        remark = ""
        if inv_t > 0 and abs(diff) > 0.10 * inv_t:
            pct = diff / inv_t * 100
            remark = f"⚠ 异常：可报销金额与发票金额差 ¥{abs(diff):.2f}（{pct:+.1f}%），超过发票金额10%浮动阈值，请人工核实"
            anomaly_rows.append(p["invoice_seq"])
        elif abs(diff) >= 0.005:
            pct = diff / inv_t * 100 if inv_t > 0 else 0
            remark = f"差额 ¥{diff:.2f}（{pct:+.1f}%），在10%浮动阈值内（疑似立减/优惠）"
        if len(p.get("shots", [])) > 1:
            remark = ("合并开票：" + "、".join(f"截图{s}" for s in p["shots"]) + " 合并为此一张发票；") + remark
        ws.append([p["invoice_seq"], p["invoice_file"], p.get("invoice_no", ""),
                   p.get("invoice_seller", ""), inv_t,
                   shots, shops, p["order_paid"], p["order_refund"] or "",
                   recv, ship, diff, p["status"], remark])

    # 无订单的发票 / 无发票的订单 → 独立成行并在备注标清
    unpaired = report.get("unpaired_invoices", [])
    covered_shots = set(s for p in pairings for s in p.get("shots", []))
    missing_orders = []
    for o in orders:
        if (o["shot"] not in covered_shots
                and o.get("receivable", 0) > 0
                and not o["type"].endswith("辅助页")
                and "重复截图" not in o.get("note", "")):
            missing_orders.append(o)
    missing_orders.sort(key=lambda o: o["shot"])

    for u in unpaired:
        remark = f"⚠ {u['reason']}，请人工核实"
        ws.append([u["invoice_seq"], u["invoice_file"], u.get("invoice_no") or "—",
                   u.get("invoice_seller") or "—", u["invoice_total"],
                   "—", "—", "—", "—", "—", "—", "—", "未配对", remark])
    for o in missing_orders:
        remark = (f"⚠ 缺失发票：该订单实付 ¥{o['paid']:.2f}"
                  + (f"、退款 ¥{o.get('refund', 0):.2f}" if o.get("refund") else "")
                  + f"、可报销 ¥{o['receivable']:.2f}"
                  + (f"、运费 ¥{o.get('shipping', 0):.2f}" if o.get("shipping") else "")
                  + "，无对应发票。请补开发票或确认是否报销；若确认不报销，应从可报销合计中剔除")
        ws.append(["—", "—", "—", "—", "—", o["shot"], o["shop"],
                   o["paid"], o.get("refund", 0) or "—", o["receivable"],
                   o.get("shipping", 0) or 0, "—", "缺失发票", remark])

    n = ws.max_row
    status_col = 13
    remark_col = 14
    for r in range(4, n + 1):
        st = ws.cell(row=r, column=status_col).value or ""
        fill = None
        if st in ("未配对", "缺失发票") or "不符" in st:
            fill = LEVEL_FILL["严重"]
        elif "差异" in st or "组合" in st:
            fill = LEVEL_FILL["警告"]
        elif st == "一致":
            fill = PatternFill("solid", fgColor="C6EFCE")
        for c in range(1, len(headers) + 1):
            cell = ws.cell(row=r, column=c)
            cell.border = BORDER
            cell.alignment = WRAP if c in (2, 3, 4, 7, remark_col) else CENTER
            if fill:
                cell.fill = fill
        # 10% 异常项整行标红 + 备注红字
        if ws.cell(row=r, column=1).value in anomaly_rows:
            for c in range(1, len(headers) + 1):
                ws.cell(row=r, column=c).fill = LEVEL_FILL["严重"]
            ws.cell(row=r, column=remark_col).font = Font(bold=True, color="9C0006")
        # 未配对/缺失发票行备注加粗红字
        if st in ("未配对", "缺失发票"):
            ws.cell(row=r, column=remark_col).font = Font(bold=True, color="9C0006")
        for c in (5, 8, 10, 11, 12):
            ws.cell(row=r, column=c).number_format = "#,##0.00"

    # 合计 = 全口径（配对 + 未配对非重复发票 + 缺失发票订单），与总金额验证口径一致
    inv_sum = round(sum(p["invoice_total"] for p in pairings)
                    + sum(u["invoice_total"] for u in unpaired
                          if "不计入合计" not in u.get("reason", "")), 2)
    recv_sum = round(sum(p["order_receivable"] for p in pairings)
                     + sum(o["receivable"] for o in missing_orders), 2)
    ship_sum = round(sum(shot_shipping.get(s, 0) for p in pairings for s in p.get("shots", []))
                     + sum(o.get("shipping", 0) or 0 for o in missing_orders), 2)
    ws.append(["合计", "", "", "", inv_sum, "", "", "", "", recv_sum, ship_sum,
               round(recv_sum - inv_sum, 2), "", ""])
    tr = ws.max_row
    for c in range(1, len(headers) + 1):
        cell = ws.cell(row=tr, column=c)
        cell.fill = TOTAL_FILL
        cell.font = Font(bold=True)
        cell.border = BORDER
        cell.alignment = CENTER
        if c in (5, 8, 10, 11, 12):
            cell.number_format = "#,##0.00"

    # 总金额验证：合计行已是全口径（含未配对发票与缺失发票订单）
    all_recv, all_inv = recv_sum, inv_sum
    total_diff = round(all_recv - all_inv, 2)
    total_pct = (total_diff / all_inv * 100) if all_inv > 0 else 0
    extra_note = ""
    if abs(total_diff) >= 0.005:
        parts = []
        if missing_orders:
            parts.append(f"{len(missing_orders)} 笔无对应发票的订单")
        if any("不计入合计" not in u.get("reason", "") for u in unpaired):
            parts.append("未配对发票")
        if parts:
            extra_note = "；差额来自 " + "与".join(parts) + "（见上方标红行）"
        else:
            extra_note = "；请核查上方标红行"
    if abs(total_pct) > 10:
        verdict = f"⚠ 总金额验证异常：全部订单可报销 ¥{all_recv:,.2f} 与发票合计 ¥{all_inv:,.2f} 相差 ¥{abs(total_diff):,.2f}（{total_pct:+.1f}%），超过10%阈值，请逐项核查！"
    else:
        verdict = f"✓ 总金额验证通过：全部订单可报销 ¥{all_recv:,.2f} 与发票合计 ¥{all_inv:,.2f} 相差 ¥{abs(total_diff):,.2f}（{total_pct:+.1f}%），在10%阈值内{extra_note}"
    ws.append([verdict])
    vr = ws.max_row
    ws.merge_cells(start_row=vr, start_column=1, end_row=vr, end_column=len(headers))
    vc = ws.cell(row=vr, column=1)
    vc.font = Font(bold=True, color="9C0006" if abs(total_pct) > 10 else "006100")
    vc.alignment = Alignment(horizontal="left", vertical="center")
    if abs(total_pct) > 10:
        for c in range(1, len(headers) + 1):
            ws.cell(row=vr, column=c).fill = LEVEL_FILL["严重"]

    # 单项10%异常数提示
    if anomaly_rows:
        ws.append([f"⚠ 共 {len(anomaly_rows)} 个项目超过发票金额10%浮动阈值：发票序号 {', '.join(map(str, anomaly_rows))}，已在上方备注列标红说明。"])
        ws.merge_cells(start_row=ws.max_row, start_column=1, end_row=ws.max_row, end_column=len(headers))
        ws.cell(row=ws.max_row, column=1).font = Font(bold=True, color="9C0006")

    ws.append([])
    ws.append(["上述商品已核对签收，报销金额以订单截图实付金额-退款为准，单项目允许发票金额±10%浮动。"])
    ws.cell(row=ws.max_row, column=1).font = Font(bold=True)

    widths = [9, 22, 24, 20, 10, 14, 26, 10, 8, 15, 8, 8, 24, 46]
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A4"

    # ---------- Sheet2 差错清单 ----------
    ws2 = wb.create_sheet("差错清单")
    h2 = ["级别", "类型", "详情", "处理建议"]
    ws2.append(h2)
    style_header(ws2, 1, len(h2))
    for i in issues:
        ws2.append([i["level"], i["type"], i["detail"], i["suggestion"]])
    for r in range(2, ws2.max_row + 1):
        lv = ws2.cell(row=r, column=1).value
        for c in range(1, 5):
            cell = ws2.cell(row=r, column=c)
            cell.border = BORDER
            cell.alignment = WRAP
            if lv in LEVEL_FILL and c == 1:
                cell.fill = LEVEL_FILL[lv]
    for i, w in enumerate([8, 20, 62, 40], 1):
        ws2.column_dimensions[get_column_letter(i)].width = w
    ws2.freeze_panes = "A2"

    # ---------- Sheet3 订单明细 ----------
    ws3 = wb.create_sheet("订单明细")
    h3 = ["截图序号", "类型", "店铺", "订单号", "商品明细",
          "商品小计", "运费", "优惠", "实付金额", "退款项", "可报销(实付-退款)", "对应发票", "备注"]
    ws3.append(h3)
    style_header(ws3, 1, len(h3))
    shot_to_inv = {}
    for p in pairings:
        for s in p.get("shots", []):
            shot_to_inv[s] = f"票{p['invoice_seq']}"
    for o in orders:
        if o["type"].endswith("辅助页"):
            continue
        items = "；".join(f"{it['name']}×{it['qty']}" for it in o["items"])
        ws3.append([o["shot"], o["type"], o["shop"], o.get("order_no", ""),
                    items, o.get("goods_total", ""), o.get("shipping", 0),
                    o.get("discount", 0), o["paid"], o.get("refund", 0) or "",
                    o.get("receivable", 0), shot_to_inv.get(o["shot"], "—"),
                    o.get("note", o.get("refund_note", ""))])
    for r in range(2, ws3.max_row + 1):
        for c in range(1, len(h3) + 1):
            cell = ws3.cell(row=r, column=c)
            cell.border = BORDER
            cell.alignment = WRAP if c in (3, 4, 5, 13) else CENTER
            if c in (6, 7, 8, 9, 10, 11):
                cell.number_format = "#,##0.00"
    total_row = ["合计", "", "", "", "",
                 round(sum(o.get("goods_total", 0) for o in orders if not o["type"].endswith("辅助页")), 2),
                 summary["运费合计"], round(sum(o.get("discount", 0) for o in orders if not o["type"].endswith("辅助页")), 2),
                 round(sum(o["paid"] for o in orders if not o["type"].endswith("辅助页")), 2),
                 summary["退款合计"], summary["可报销金额(订单口径)"], "", ""]
    ws3.append(total_row)
    for c in range(1, len(h3) + 1):
        cell = ws3.cell(row=ws3.max_row, column=c)
        cell.fill = TOTAL_FILL
        cell.font = Font(bold=True)
        cell.border = BORDER
        cell.alignment = CENTER
        if c >= 6:
            cell.number_format = "#,##0.00"
    for i, w in enumerate([9, 10, 24, 26, 52, 9, 7, 7, 9, 8, 9, 9, 28], 1):
        ws3.column_dimensions[get_column_letter(i)].width = w
    ws3.freeze_panes = "A2"

    # ---------- Sheet4 汇总 ----------
    ws4 = wb.create_sheet("汇总")
    ws4.append(["项目", "数值"])
    style_header(ws4, 1, 2)
    for k, v in summary.items():
        ws4.append([k, v])
        ws4.cell(row=ws4.max_row, column=1).border = BORDER
        ws4.cell(row=ws4.max_row, column=2).border = BORDER
    ws4.column_dimensions["A"].width = 28
    ws4.column_dimensions["B"].width = 14

    wb.save(out_path)
    print(f"已生成 {out_path}")


if __name__ == "__main__":
    main()
