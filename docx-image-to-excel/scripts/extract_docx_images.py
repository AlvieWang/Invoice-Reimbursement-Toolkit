#!/usr/bin/env python3
"""从 docx 中提取全部图片，按文档出现顺序排列，并生成缩略图拼图（contact sheets）。

用法:
    python extract_docx_images.py <input.docx> <output_dir> [--sheet-cols 4] [--sheet-rows 4]

输出:
    <output_dir>/extracted/         解压后的 docx 原始内容（word/media 即图片）
    <output_dir>/order.txt          按文档顺序排列的媒体文件名（一行一个，含序号）
    <output_dir>/sheets/sheetN.png  缩略图拼图，每格标有 [序号] 文件名，供视觉识别用

依赖: Pillow（pip install pillow）
"""
import argparse
import os
import re
import shutil
import sys
import zipfile

from PIL import Image, ImageDraw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("docx")
    ap.add_argument("outdir")
    ap.add_argument("--sheet-cols", type=int, default=4)
    ap.add_argument("--sheet-rows", type=int, default=4)
    args = ap.parse_args()

    extracted = os.path.join(args.outdir, "extracted")
    if os.path.exists(extracted):
        shutil.rmtree(extracted)
    os.makedirs(args.outdir, exist_ok=True)

    # 1. 解压 docx（docx 即 zip）
    with zipfile.ZipFile(args.docx) as z:
        z.extractall(extracted)

    # 2. 解析 document.xml 中 r:embed 引用顺序 + rels 映射 → 文档真实图片顺序
    doc_xml = os.path.join(extracted, "word", "document.xml")
    rels_xml = os.path.join(extracted, "word", "_rels", "document.xml.rels")
    with open(doc_xml, encoding="utf-8") as f:
        xml = f.read()
    with open(rels_xml, encoding="utf-8") as f:
        rels = f.read()
    mapping = dict(
        (m.group(1), m.group(2))
        for m in re.finditer(r'Id="(rId\d+)"[^>]*Target="media/([^"]+)"', rels)
    )
    order = re.findall(r'r:embed="(rId\d+)"', xml)
    files = [mapping[r] for r in order if r in mapping]

    with open(os.path.join(args.outdir, "order.txt"), "w", encoding="utf-8") as f:
        for i, name in enumerate(files, 1):
            f.write(f"{i}\t{name}\n")
    print(f"共 {len(files)} 张图片（按文档顺序）")

    # 3. 生成缩略图拼图（每格 380x240），用于批量视觉识别
    media = os.path.join(extracted, "word", "media")
    cell_w, cell_h = 380, 240
    cols, rows = args.sheet_cols, args.sheet_rows
    per_sheet = cols * rows
    sheets_dir = os.path.join(args.outdir, "sheets")
    os.makedirs(sheets_dir, exist_ok=True)
    n_sheets = (len(files) + per_sheet - 1) // per_sheet
    for s in range(n_sheets):
        sheet = Image.new("RGB", (cols * cell_w, rows * cell_h), "white")
        dr = ImageDraw.Draw(sheet)
        for i in range(per_sheet):
            idx = s * per_sheet + i
            if idx >= len(files):
                break
            im = Image.open(os.path.join(media, files[idx])).convert("RGB")
            im.thumbnail((cell_w - 16, cell_h - 30))
            x = (i % cols) * cell_w + (cell_w - im.width) // 2
            y = (i // cols) * cell_h + 14
            sheet.paste(im, (x, y))
            dr.text(((i % cols) * cell_w + 6, y + im.height + 2),
                    f"[{idx + 1}] {files[idx]}", fill="red")
        out = os.path.join(sheets_dir, f"sheet{s + 1}.png")
        sheet.save(out)
    print(f"拼图已生成: {sheets_dir}/sheet1..{n_sheets}.png")
    print(f"图片目录: {media}")


if __name__ == "__main__":
    sys.exit(main())
