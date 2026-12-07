---
name: docx-image-to-excel
description: 发票报销核对工具包。输入发票 PDF 文件包（文件名带人工序号）与订单截图 docx，自动核验发票-订单一致性（重复发票/序号缺失/金额差异/组合开票/退款剔除/运费维修费统计），产出报销核对 Excel（可报销=实付-退款、运费列、单项与总额 10% 浮动校验、缺失项标红备注、差错清单）+ 按截图顺序合并的发票 PDF 便于打印提交。旧「商品验收表」模式仅限用户明确要求且无发票材料时使用。触发词：发票核验、报销核对、发票合并打印、订单截图汇总、截图转 Excel、验收表。
agent_created: true
---

# 发票报销核对工具包：发票 PDF + 订单截图 docx → 报销核对表 + 合并发票 PDF

## Overview

**默认且唯一的报销产出流程是「发票核验模式」**：发票 PDF 包 + 订单截图 docx → 发票-订单核对 → 差错清单 + 报销核对 Excel（可报销=实付-退款、运费列、10% 浮动校验、缺失项标红备注）+ 按截图顺序合并的发票 PDF。

旧的「商品验收表」（产品-金额简单表）**已弃用为报销场景输出**：`build_excel.py` 仅在用户明确表示「没有发票材料、只要一张产品-金额的简单清单」时使用；只要材料里含发票 PDF，一律走发票核验模式，禁止产出旧商品验收表，避免金额口径（实付-退款）与核验能力缺失。

## 提取与识别（两种模式共用的前置步骤）

```bash
python <skill_dir>/scripts/extract_docx_images.py <input.docx> <work_dir>
```

产出：
- `<work_dir>/order.txt` — 按文档出现顺序的图片文件名清单
- `<work_dir>/sheets/sheetN.png` — 每张 16 格的缩略图拼图（格内标 `[序号] 文件名`）
- `<work_dir>/extracted/word/media/` — 原始图片

注意：图片顺序必须来自 `document.xml` 的 `r:embed` 引用顺序，不能按文件名排序（详见 references/workflow.md）。

### 2. 视觉识别

1. 先 Read 各 sheetN.png 拼图，整体浏览图片类型（电商订单截图 / 转账截图 / 快递签收单 / 发票等）。
2. 再逐张 Read 原图，提取：产品名称、规格型号、数量、单价、金额；**发票核验场景还需提取运费、优惠、退款、实付款**。
3. 字号太小看不清时，用 Pillow 裁剪局部（如价格列）并按 2~3x LANCZOS 放大后 Read。
4. 去重：同一订单的详情页与摘要页只计一次；相同商品但独立付款两次的各计一条。

识别细节、去重规则、常见坑（如淘宝「实付款」vs 标价）见 `references/workflow.md`。

## 默认流程：发票核验模式（前置步骤完成后进入）

输入：发票 PDF 文件包（文件名带人工序号，如 `1.pdf`、`15平衡充.pdf`，序号与 docx 截图顺序名义对应）+ 订单截图 docx。

### 第 A 步：解析发票 PDF

```bash
python <skill_dir>/scripts/extract_invoice_pdf.py <invoices_dir> invoices.json
```

- 优先文本型 PDF（pymupdf 按坐标聚类重建行）：提取发票号码、销方、商品行、价税合计。
- 扫描件标记 `needs_vision`，需转视觉识别或人工。
- 输出 JSON：`[{seq, file, invoice_no, seller, total, items:[{name,spec,qty,amount}], needs_vision}]`

### 第 B 步：读取订单截图（同前置的提取与识别步骤）

结果写入 `<work_dir>/orders.json`，每条截图记录：

```json
{"shot": 6, "type": "淘宝订单", "shop": "排线仓库", "order_no": "...",
 "items": [{"name": "FPC转接板", "qty": 10, "amount": 2.80}],
 "goods_total": 28.00, "shipping": 5.00, "discount": 0,
 "paid": 33.00, "refund": 0, "receivable": 33.00}
```

关键字段约定：
- **paid** = 截图实付款（财务报销依据）；**receivable** = 剔除退款后可报销金额。
- **refund**：已成功退款的商品金额剔除出 receivable（如淘宝「极速退款」），退款的商品不再要求发票。
- **shipping**：运费单独记录（订单截图常把运费从商品价里拆出来，发票则含运费开票——必须归集统计）。
- **维修费/检测费等非商品费**：也归入 shipping 类字段或 type 标注（如「顺丰月结」整单运费）。
- **type 以「辅助页」结尾**：无金额的物流/订单完成页，不参与金额统计与配对。
- **note 含「重复截图」**：同一订单的重复截图，receivable 置 0。

### 第 C 步：核验配对

```bash
python <skill_dir>/scripts/reconcile.py invoices.json orders.json report.json --tol 5
```

核验规则：
1. **三阶段配对**：精确 1:1（金额差 <0.005）→ 组合多对多（一张发票合并开票覆盖多笔订单，subset-sum 组合）→ 容差匹配（--tol 默认 5 元，吸收银行卡立减/优惠零差）。
2. **同号同额发票**判为重复文件，仅第一份参与配对。
3. **差错检测**：发票号码重复（严重）、发票序号缺失（严重）、发票无对应订单（警告）、订单无对应发票（警告）、顺序错位（提示）。
4. 汇总统计：可报销金额（订单口径）、发票金额合计、总差额、退款合计、运费合计。

### 第 D 步：产出交付物

```bash
# 按截图顺序合并发票 PDF（无发票的订单插入占位提示页，重复发票自动去重）
python <skill_dir>/scripts/merge_invoices.py <invoices_dir> report.json 合并发票.pdf --orders orders.json

# 生成报销核对 Excel
python <skill_dir>/scripts/build_reconcile_excel.py report.json orders.json 报销核对表.xlsx
```

- **合并发票.pdf**：发票按对应截图序号升序排列；同号重复只并一份并日志标注；无发票的可报销订单插入占位页（写明店铺与金额）。
- **报销核对表.xlsx** 四个 sheet：发票核对表（绿=一致/黄=差异/红=不符，末尾合计+总金额验证+签收声明）、差错清单（级别着色）、订单明细（含运费/优惠/退款项/可报销(实付-退款)/对应发票列）、汇总。
- **核验阈值**（用户约定，内置于 build_reconcile_excel.py）：
  - 可报销金额 = 实付款 − 退款项（逐行与合计均按此口径）。
  - 单项校验：每个项目的可报销金额与发票金额差距 **不得超过发票金额的 10%**，超过则在备注列标红写明差额与百分比。
  - 总金额验证：全部订单可报销合计 vs 全部发票合计，超过 10% 判为异常；差额来源（如无发票订单）在验证行注明。
  - 发票核对表含运费列（组合开票时为各截图运费之和）。
- present_files 同时展示 xlsx 与合并 PDF，差错清单逐条口头摘要，请用户人工复核「严重/警告」项。

### 已知坑（真实案例教训）

- 发票存在**合并开票**：嘉立创等多笔 PCB/PI 膜订单合成一张发票（如票 ¥2026.29 = 6 笔订单组合），1:1 匹配必然失败，必须走组合匹配。
- 发票文件可能**重复提交**（同号同额两份，如 7.pdf 与 13.pdf）。
- 人工序号与截图顺序**普遍错位 1-3 位**，不可按序号硬对应，必须金额+品名匹配。
- 发票 PDF 文本顺序被打乱，须按词坐标 y 聚类重建行再解析。
- 「实付款」与发票价税合计的零差源于**银行卡立减**，容差 5 元内不算差错但要在状态列标出。

## 运行环境

- Python 3.10+；依赖 Pillow、openpyxl、pymupdf（`pip install pillow openpyxl pymupdf`）。
- 沙箱内优先使用托管 Python：`/Users/alvie/.workbuddy/binaries/python/envs/default/bin/python`（包已装在该 venv）。

## 旧基础模式（弃用，仅在明确无发票需求时使用）

用户**明确表示没有发票材料、只要产品-金额简单清单**时，才走以下旧流程；否则一律走上面的发票核验模式：

1. 识别结果写入 `<work_dir>/items.json`：`{"items": [{"name","spec","qty","price"}], "other_records": [{"type","desc","amount"}]}`
2. 生成 Excel：`python <skill_dir>/scripts/build_excel.py <work_dir>/items.json <output.xlsx> [--sign-text "上述商品已签收"]`
3. 产出：商品验收表（序号/产品名称/规格/数量/单价/金额 + 黄底合计 + 签收声明）与「其他记录」sheet。

注意：此模式的金额口径只是「实付款」，不含退款剔除、运费归集、发票核验与 10% 校验，**不可用于报销对账场景**。

## Resources

- `scripts/extract_docx_images.py` — 解压 docx、按文档顺序提取图片、生成缩略图拼图
- `scripts/build_excel.py` — （旧，弃用）从 items.json 生成简单验收表 Excel；仅无发票的简单清单场景使用
- `scripts/extract_invoice_pdf.py` — 解析发票 PDF（文本型）：发票号/销方/商品行/价税合计
- `scripts/reconcile.py` — 发票-订单三阶段核验配对，输出差错报告 JSON
- `scripts/merge_invoices.py` — 按截图顺序合并发票 PDF，缺失占位、同号去重
- `scripts/build_reconcile_excel.py` — 生成报销核对 Excel（核对表/差错/订单明细/汇总）
- `references/workflow.md` — 视觉识别策略、去重规则、Excel 排版约定、常见坑
