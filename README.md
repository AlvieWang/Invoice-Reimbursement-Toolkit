# Invoice Reimbursement Toolkit 发票报销工具包

> 本包喂给 AI 工具后输出 Excel 表格食用。

## 仓库包含两个独立组件

| 目录 | 组件 | 作用 |
| --- | --- | --- |
| `docx-image-to-excel/` | **OCR 识别 skill**（AI 技能组件） | 发票 PDF + 订单截图 docx → 核验配对 → 报销核对 Excel + 合并发票 PDF |
| `taobao-order-capturer/` | **淘宝订单截图浏览器插件** | 报销流程的最上游：批量把淘宝/天猫订单详情页截图导出为 zip/docx，产出直接喂给上面的 OCR skill |

两者配合使用：先用插件逐单截图导出「付款记录.docx」，再交给 OCR skill 完成核验与出表。插件也可单独使用（含油猴版脚本，适配非标准内核浏览器）。

## 这是什么

把零散的**发票 PDF、付款/订单截图**等报销素材（最常见的形式是「Word 文档里塞满截图、几乎没有文字」+ 一个按人工序号命名的发票 PDF 压缩包），直接丢给 AI 工具，即可自动完成：

1. **发票-订单核验** —— 金额配对、重复发票检测、缺失发票/缺失订单标注、组合开票识别（一张发票覆盖多笔订单）、顺序错位提示
2. **报销核对 Excel** —— 可报销金额按「实付款 − 退款项」口径，含运费列、单项与总额 10% 浮动校验、异常项标红备注、差错清单
3. **合并发票 PDF** —— 发票按订单截图顺序排列，缺发票处插入占位提示页，便于打印提交

人工只做最后一步：复核差错清单里的「严重/警告」项。

## 核验规则（内置，无需人工设置）

- **可报销金额 = 实付款 − 退款项**（已成功退款的商品剔除，不再要求发票）
- **运费/维修费/检测费**单独归集统计（订单截图常把运费从商品价拆出，发票则含运费开票）
- **单项校验**：每笔订单可报销金额与发票金额差距不得超过发票金额的 **10%**，超限在备注列标红写明差额与百分比
- **总金额验证**：全部订单可报销合计 vs 全部发票合计，超 10% 判为异常，差额来源自动注明（如无发票订单）
- **零差容差**：银行卡立减/优惠导致的几块钱零差在 5 元容差内不算差错，但会在状态列标出

## 快速开始

把本包（或其组件 skill）安装到你的 AI 工具后，直接说：

> 「这是发票压缩包和订单截图 docx，帮我核验并生成报销核对表和合并发票 PDF」

AI 会接管全流程；也可以手工运行内置脚本：

```bash
# 第 1 步：从订单截图 docx 中按文档顺序提取图片，并生成缩略图拼图
python docx-image-to-excel/scripts/extract_docx_images.py 订单截图.docx ./work

# 第 2 步：AI 逐张视觉识别截图，写入 ./work/orders.json（店铺/商品/运费/退款/实付）
#         解析发票 PDF 包为 invoices.json（发票号/销方/商品行/价税合计）
python docx-image-to-excel/scripts/extract_invoice_pdf.py ./invoices ./work/invoices.json

# 第 3 步：发票-订单核验配对，输出差错报告
python docx-image-to-excel/scripts/reconcile.py ./work/invoices.json ./work/orders.json report.json --tol 5

# 第 4 步：产出交付物
python docx-image-to-excel/scripts/merge_invoices.py ./invoices report.json 合并发票.pdf --orders ./work/orders.json
python docx-image-to-excel/scripts/build_reconcile_excel.py report.json ./work/orders.json 报销核对表.xlsx
```

## 输出示例（报销核对表.xlsx）

**Sheet 1 发票核对表**（每行一张发票，绿=一致 / 黄=组合或差异 / 红=不符）：

| 发票序号 | 发票金额 | 对应截图 | 店铺 | 实付 | 退款 | 可报销(实付-退款) | 运费 | 差额 | 核对状态 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5 | 33.00 | 6 | 排线仓库 | 33.00 | — | 33.00 | 5.00 | 0.00 | 一致 | — |
| 11 | 2,026.29 | 10,12,13,16,18,19 | 嘉立创 | … | — | … | … | 0.00 | 组合开票 | 一张发票合并开票覆盖 6 笔订单 |
| — | — | 26 | 维修佬旗舰店 | 93.31 | — | 93.31 | — | — | **缺失发票** | ⚠ 请补开发票或确认是否报销 |
| **合计** | **10,387.13** | | | | | **10,480.44** | | | | ✓ 总金额验证通过（差 93.31，来自 1 笔无发票订单） |

> 上述商品已核对签收，报销金额以订单截图实付金额为准。

**Sheet 2 差错清单**：重复发票、序号缺失、无对应订单/发票等逐条列出（级别+详情+处理建议）
**Sheet 3 订单明细**：每张截图的商品、运费、优惠、实付、退款、可报销、对应发票
**Sheet 4 汇总**：可报销合计、发票合计、总差额、退款合计、运费合计

**合并发票.pdf**：发票按订单截图顺序排列；缺失处插入占位提示页（写明店铺与金额）。

## 仓库结构

```
.
├── README.md
├── docx-image-to-excel/              # AI 技能组件：发票 OCR 识别 + 核验（见上表）
│   ├── SKILL.md                      # 技能定义：发票核验默认流程 + 核验规则 + 已知坑
│   ├── scripts/
│   │   ├── extract_docx_images.py    # docx 图片提取（按文档真实顺序）+ 缩略图拼图
│   │   ├── extract_invoice_pdf.py    # 发票 PDF 解析（按词坐标重建行：发票号/销方/商品行/合计）
│   │   ├── reconcile.py              # 发票-订单三阶段核验配对（精确→组合开票→容差）+ 差错检测
│   │   ├── merge_invoices.py         # 按截图顺序合并发票 PDF（缺失占位、同号去重）
│   │   ├── build_reconcile_excel.py  # 报销核对 Excel（核对表/差错清单/订单明细/汇总）
│   │   └── build_excel.py            # （弃用）旧「商品验收表」，仅无发票的简单清单场景
│   └── references/
│       └── workflow.md               # 视觉识别策略、去重规则、常见坑
└── taobao-order-capturer/            # 浏览器插件：淘宝订单批量截图导出（Chrome MV3）
    ├── README.md                     # 插件安装/使用说明（含油猴版）
    ├── manifest.json
    ├── background.js                 # 截图主循环、四边锚点定位、懒加载重试、下载写入
    ├── popup.html / popup.css / popup.js   # 面板（标签页）：订单导入、范围、授权、日志
    ├── pick-dir.html / pick-dir.js   # 独立标签页目录选择
    ├── taobao-order-capturer.user.js # 油猴版脚本（不依赖扩展 UI，兼容阉割内核）
    ├── vendor/                       # JSZip / SheetJS / html2canvas
    ├── icons/
    └── dist/taobao-order-capturer.zip  # 打包好的发行版（解压即装）
```

## 依赖

- Python 3.10+
- `pip install pillow openpyxl pymupdf`
