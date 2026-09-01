---
name: docx-image-to-excel
description: 从纯图片集合的 Word 文档（docx 内嵌大量截图、无正文文字）中提取图片、按文档顺序排列、逐张视觉识别商品/金额信息，并生成规范排版的 Excel 商品验收表（含合计与签收声明）。适用于用户交付付款记录/订单截图合集的 docx，要求整理为「产品-金额」验收表、采购清单、报销汇总表等场景。触发词：图片集合 docx、付款记录整理、验收表、订单截图汇总、截图转 Excel。
agent_created: true
---

# 图片集合 docx → Excel 验收表

## Overview

将「Word 文档中塞满付款/订单截图、几乎没有文字」的原始材料，转化为结构化的 Excel 商品验收表。核心流程：解压 docx 提取图片 → 按文档真实顺序排列 → 逐张视觉识别 → 生成带合计与签收声明的 Excel。

## 工作流程

### 第 1 步：提取图片并按文档顺序排列

```bash
python <skill_dir>/scripts/extract_docx_images.py <input.docx> <work_dir>
```

产出：
- `<work_dir>/order.txt` — 按文档出现顺序的图片文件名清单
- `<work_dir>/sheets/sheetN.png` — 每张 16 格的缩略图拼图（格内标 `[序号] 文件名`）
- `<work_dir>/extracted/word/media/` — 原始图片

注意：图片顺序必须来自 `document.xml` 的 `r:embed` 引用顺序，不能按文件名排序（详见 references/workflow.md）。

### 第 2 步：视觉识别

1. 先 Read 各 sheetN.png 拼图，整体浏览图片类型（电商订单截图 / 转账截图 / 快递签收单 / 发票等）。
2. 再逐张 Read 原图，提取：产品名称、规格型号、数量、单价、金额。
3. 字号太小看不清时，用 Pillow 裁剪局部（如价格列）并按 2~3x LANCZOS 放大后 Read。
4. 去重：同一订单的详情页与摘要页只计一次；相同商品但独立付款两次的各计一条。

识别细节、去重规则、常见坑（如淘宝「实付款」vs 标价）见 `references/workflow.md`。

### 第 3 步：整理为 JSON 并生成 Excel

将识别结果写入 `<work_dir>/items.json`：

```json
{
  "items": [
    {"name": "不锈钢焊锡丝", "spec": "50G", "qty": 1, "price": 7.67}
  ],
  "other_records": [
    {"type": "顺丰快递签收", "desc": "SF1571911719119", "amount": "-"}
  ]
}
```

生成 Excel：

```bash
python <skill_dir>/scripts/build_excel.py <work_dir>/items.json <output.xlsx> \
    [--sign-text "上述商品已签收"]
```

产出两个 sheet：
- **商品验收表**：序号 / 产品名称 / 规格型号 / 数量 / 单价 / 金额，末尾黄底合计行 + 居中加粗签收声明
- **其他记录**（有 other_records 时）：快递签收、转账、检测费等非商品付款记录

### 第 4 步：交付与提示

- 用 present_files 展示 xlsx。
- 提醒用户：截图分辨率限制下个别条目可能有误差，建议抽查；说明去重处理方式（哪些图被判定为重复未计入）。

## 运行环境

- Python 3.10+；依赖 Pillow、openpyxl（`pip install pillow openpyxl`）。
- 沙箱内优先使用托管 Python：`/Users/alvie/.workbuddy/binaries/python/envs/default/bin/python`（包已装在该 venv）。

## Resources

- `scripts/extract_docx_images.py` — 解压 docx、按文档顺序提取图片、生成缩略图拼图
- `scripts/build_excel.py` — 从 items.json 生成验收表 Excel（排版/合计/签收声明已内置）
- `references/workflow.md` — 视觉识别策略、去重规则、Excel 排版约定、常见坑
