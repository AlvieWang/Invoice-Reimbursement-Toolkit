#!/usr/bin/env python3
"""从 JSON 数据文件生成商品验收表 Excel。

用法:
    python build_excel.py <items.json> <output.xlsx> [--sheet-name 商品验收表] [--sign-text 上述商品已签收]

items.json 格式（两种记录类型，可只含其一）:
{
  "items": [
    {"name": "产品名称", "spec": "规格型号", "qty": 1, "price": 2.63}
  ],
  "other_records": [
    {"type": "顺丰快递签收", "desc": "SF1571911719119", "amount": "-"}
  ]
}

输出:
    - Sheet「商品验收表」: 序号/产品名称/规格型号/数量/单价/金额，末尾合计行 + 签收声明
    - Sheet「其他记录」: 非商品付款/签收记录（快递、转账、检测费等），可选

依赖: openpyxl（pip install openpyxl）
"""
import argparse
import json
import sys

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

thin = Side(style="thin", color="000000")
BORDER = Border(left=thin, right=thin, top=thin, bottom=thin)
HEAD_FILL = PatternFill("solid", fgColor="E7E6E6")
TOTAL_FILL = PatternFill("solid", fgColor="FFF2CC")


def build_items_sheet(ws, items, sign_text):
    ws.title = "商品验收表"
    ws.merge_cells("A1:F1")
    ws["A1"] = "商品验收表"
    ws["A1"].font = Font(name="微软雅黑", size=16, bold=True)
    ws["A1"].alignment = Alignment(horizontal="center", vertical="center")
    ws.row_dimensions[1].height = 30

    headers = ["序号", "产品名称", "规格型号", "数量", "单价（元）", "金额（元）"]
    for c, h in enumerate(headers, 1):
        cell = ws.cell(row=3, column=c, value=h)
        cell.font = Font(name="微软雅黑", size=11, bold=True)
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.fill = HEAD_FILL
        cell.border = BORDER

    row = 4
    for i, it in enumerate(items, 1):
        total = round(it["qty"] * it["price"], 2)
        data = [i, it["name"], it.get("spec", ""), it["qty"], it["price"], total]
        for c, v in enumerate(data, 1):
            cell = ws.cell(row=row, column=c, value=v)
            cell.font = Font(name="微软雅黑", size=10)
            cell.alignment = Alignment(
                horizontal="center" if c in (1, 4, 5, 6) else "left",
                vertical="center", wrap_text=True)
            cell.border = BORDER
        ws.cell(row=row, column=5).number_format = "0.00"
        ws.cell(row=row, column=6).number_format = "0.00"
        row += 1
    row_end = row - 1

    # 合计行
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=5)
    ws.cell(row=row, column=1, value="合计")
    ws.cell(row=row, column=1).font = Font(name="微软雅黑", size=11, bold=True)
    ws.cell(row=row, column=1).alignment = Alignment(horizontal="center", vertical="center")
    total_sum = round(sum(round(it["qty"] * it["price"], 2) for it in items), 2)
    c6 = ws.cell(row=row, column=6, value=total_sum)
    c6.font = Font(name="微软雅黑", size=11, bold=True)
    c6.alignment = Alignment(horizontal="center", vertical="center")
    c6.number_format = "0.00"
    for c in range(1, 7):
        ws.cell(row=row, column=c).border = BORDER
        ws.cell(row=row, column=c).fill = TOTAL_FILL

    # 签收声明
    row += 2
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=6)
    sc = ws.cell(row=row, column=1, value=sign_text)
    sc.font = Font(name="微软雅黑", size=12, bold=True)
    sc.alignment = Alignment(horizontal="center", vertical="center")

    for col, w in zip("ABCDEF", (8, 45, 32, 10, 12, 14)):
        ws.column_dimensions[col].width = w
    return total_sum


def build_other_sheet(ws, records):
    ws.title = "其他记录"
    ws.merge_cells("A1:D1")
    ws["A1"] = "非商品付款/签收记录"
    ws["A1"].font = Font(name="微软雅黑", size=14, bold=True)
    ws["A1"].alignment = Alignment(horizontal="center", vertical="center")
    ws.row_dimensions[1].height = 26
    for c, h in enumerate(["序号", "类型", "说明", "金额（元）"], 1):
        cell = ws.cell(row=3, column=c, value=h)
        cell.font = Font(name="微软雅黑", size=11, bold=True)
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.fill = HEAD_FILL
        cell.border = BORDER
    for i, rec in enumerate(records, 1):
        vals = [i, rec["type"], rec["desc"], rec.get("amount", "-")]
        for c, v in enumerate(vals, 1):
            cell = ws.cell(row=3 + i, column=c, value=v)
            cell.alignment = Alignment(
                horizontal="center" if c in (1, 4) else "left",
                vertical="center", wrap_text=True)
            cell.border = BORDER
        if vals[3] not in ("-", None):
            ws.cell(row=3 + i, column=4, value=float(vals[3])).number_format = "0.00"
    for col, w in zip("ABCD", (8, 22, 38, 14)):
        ws.column_dimensions[col].width = w


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("json_path")
    ap.add_argument("out_path")
    ap.add_argument("--sheet-name", default="商品验收表")
    ap.add_argument("--sign-text", default="上述商品已签收")
    args = ap.parse_args()

    with open(args.json_path, encoding="utf-8") as f:
        data = json.load(f)
    items = data.get("items", [])
    other = data.get("other_records", [])

    wb = Workbook()
    total = build_items_sheet(wb.active, items, args.sign_text)
    if other:
        build_other_sheet(wb.create_sheet(), other)
    wb.save(args.out_path)
    print(f"Saved: {args.out_path}")
    print(f"商品条数: {len(items)}  合计: {total:.2f}  其他记录: {len(other)}")


if __name__ == "__main__":
    sys.exit(main())
