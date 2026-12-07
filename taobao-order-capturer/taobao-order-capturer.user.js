// ==UserScript==
// @name         淘宝订单截图导出器（付款记录.zip / .docx）
// @namespace    alvie-tb-capturer
// @version      1.2.0
// @description  在「我的淘宝」解析订单数据.xlsx、可视化筛选订单（勾选剔除 + 起止订单号），逐单自动打开订单详情整页截图，导出 付款记录.zip（截图包+订单清单）与 付款记录.docx（截图按序堆叠），供 docx-image-to-excel 报销核对流程使用
// @match        https://buyertrade.taobao.com/*
// @match        https://trade.taobao.com/*
// @match        https://*.tmall.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @require      https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js
// @require      https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  /* ---------------- 公共工具 ---------------- */
  const DETAIL_URL = (id) =>
    `https://trade.taobao.com/trade/detail/trade_order_detail.htm?biz_order_id=${id}`;
  const getOrderId = () => {
    const m = location.search.match(/biz_order_id=(\d+)/);
    return m ? m[1] : null;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function panel(title) {
    const el = document.createElement("div");
    el.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;border:2px solid #ff5000;" +
      "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);padding:12px;width:560px;max-height:78vh;" +
      "overflow-y:auto;font:13px/1.5 -apple-system,'PingFang SC',sans-serif;color:#333;";
    el.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center">
      <b style="color:#ff5000;font-size:14px">${title}</b>
      <span data-act="min" style="cursor:pointer;color:#999">收起</span></div><div data-body></div>`;
    document.body.appendChild(el);
    el.querySelector('[data-act="min"]').onclick = () => {
      const b = el.querySelector("[data-body]");
      b.style.display = b.style.display === "none" ? "block" : "none";
    };
    return el.querySelector("[data-body]");
  }

  function logTo(box, text, level) {
    const el = box.querySelector("[data-log]") || box.appendChild(
      Object.assign(document.createElement("div"), { style: "max-height:130px;overflow-y:auto;font-size:12px;color:#666;white-space:pre-wrap" })
    );
    el.dataset.log = "1";
    const line = document.createElement("div");
    if (level) line.style.color = level === "err" ? "#c62828" : "#2e7d32";
    line.textContent = text;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  const parseMoney = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[￥¥,]/g, ""));
    return isNaN(n) ? 0 : n;
  };

  function downloadBlob(blob, filename) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 10000);
  }

  /* ---------------- 详情页：整页渲染 / 裁剪 / 框选 ---------------- */
  // 页面级暂停等待：列表页点「⏸ 暂停」后写入 tb_paused，详情页各阶段检查
  async function waitNotPausedPage(onStep) {
    while (GM_getValue("tb_paused", false)) {
      onStep && onStep("⏸ 已暂停，到订单列表面板点「▶ 继续」恢复…");
      await sleep(400);
    }
  }

  async function renderFullCanvas(onStep) {
    await waitNotPausedPage(onStep);
    // 先滚到底触发懒加载，再回顶
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(1200);
    await waitNotPausedPage(onStep);
    window.scrollTo(0, 0);
    await sleep(500);
    await waitNotPausedPage(onStep);

    const w = document.documentElement.scrollWidth;
    const h = document.documentElement.scrollHeight;
    onStep && onStep(`渲染整页 ${w}×${h} …`);
    return html2canvas(document.documentElement, {
      width: w, height: h, windowWidth: w, windowHeight: h,
      scale: Math.min(2, window.devicePixelRatio || 1),
      useCORS: true, allowTaint: true, backgroundColor: "#ffffff",
      scrollX: 0, scrollY: 0,
    });
  }

  function cropCanvas(src, x, y, w, h) {
    const c = document.createElement("canvas");
    c.width = Math.round(w); c.height = Math.round(h);
    c.getContext("2d").drawImage(src, x, y, c.width, c.height, 0, 0, c.width, c.height);
    return c;
  }

  // 预览大图 + 鼠标拖拽框选，返回裁剪后的 canvas（取消返回 null）
  function showCropModal(full) {
    return new Promise((resolve) => {
      const mask = document.createElement("div");
      mask.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center";
      const prevW = Math.min(520, full.width);
      const scale = prevW / full.width;
      const prevH = Math.round(full.height * scale);
      mask.innerHTML = `
        <div style="background:#fff;border-radius:8px;padding:12px;max-height:92vh;overflow-y:auto;font:13px/1.5 -apple-system,'PingFang SC',sans-serif">
          <b style="color:#ff5000">在预览图上拖拽框选需要保留的区域</b>
          <div style="position:relative;margin:8px 0;user-select:none">
            <canvas id="tb_pv" width="${prevW}" height="${prevH}" style="display:block;max-width:520px;max-height:70vh;border:1px solid #ddd;cursor:crosshair"></canvas>
            <div id="tb_sel" style="position:absolute;border:2px solid #ff5000;background:rgba(255,80,0,.15);display:none;pointer-events:none"></div>
          </div>
          <div>选区：约 <span id="tb_ratio">—</span>　<button id="tb_use" style="background:#ff5000;color:#fff;border:none;padding:6px 12px;border-radius:4px;cursor:pointer" disabled>✂ 使用选区</button>
          <button id="tb_full" style="padding:6px 12px;border-radius:4px;cursor:pointer">整页保存</button>
          <button id="tb_cancel" style="padding:6px 12px;border-radius:4px;cursor:pointer">取消</button></div>
        </div>`;
      document.body.appendChild(mask);
      const pv = mask.querySelector("#tb_pv"), sel = mask.querySelector("#tb_sel");
      const pvCtx = pv.getContext("2d");
      pvCtx.drawImage(full, 0, 0, prevW, prevH);
      let sx, sy, dragging = false;

      const pos = (e) => {
        const r = pv.getBoundingClientRect();
        const fx = r.width / prevW, fy = r.height / prevH; // CSS 缩放补偿
        return { x: (e.clientX - r.left) / fx, y: (e.clientY - r.top) / fy };
      };
      pv.addEventListener("mousedown", (e) => {
        const p = pos(e); sx = p.x; sy = p.y; dragging = true;
        sel.style.display = "block";
        sel.style.left = p.x + "px"; sel.style.top = p.y + "px";
        sel.style.width = "0"; sel.style.height = "0";
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const p = pos(e);
        const x = Math.min(sx, p.x), y = Math.min(sy, p.y);
        const w = Math.abs(p.x - sx), h = Math.abs(p.y - sy);
        sel.style.left = x + "px"; sel.style.top = y + "px";
        sel.style.width = w + "px"; sel.style.height = h + "px";
        mask.querySelector("#tb_ratio").textContent =
          `${(w / prevW * 100).toFixed(0)}% 宽 × ${(h / prevH * 100).toFixed(0)}% 高`;
      });
      window.addEventListener("mouseup", () => {
        if (dragging) {
          dragging = false;
          mask.querySelector("#tb_use").disabled = false;
        }
      });
      mask.querySelector("#tb_use").onclick = () => {
        const r = sel.getBoundingClientRect(), pr = pv.getBoundingClientRect();
        const fx = full.width / pr.width;
        const crop = cropCanvas(full,
          (r.left - pr.left) * fx, (r.top - pr.top) * fx,
          r.width * fx, r.height * fx);
        mask.remove(); resolve(crop);
      };
      mask.querySelector("#tb_full").onclick = () => { mask.remove(); resolve(full); };
      mask.querySelector("#tb_cancel").onclick = () => { mask.remove(); resolve(null); };
    });
  }

  // 定位订单内容主容器（React 页面渲染在 #tbpc-trade-container 内，
  // 顶部导航 tbnav / 页脚均在其外），返回文档绝对坐标矩形；定位失败返回 null
  function getContentRect() {
    const el = document.querySelector("#tbpc-trade-container");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 100 || r.height < 100) return null;
    return {
      x0: Math.max(0, Math.round(r.left + window.scrollX)),
      y0: Math.max(0, Math.round(r.top + window.scrollY)),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  }

  /* ---------------- 详情页入口 ---------------- */
  if (getOrderId()) {
    const orderId = getOrderId();
    const body = panel(`订单详情截图 · ${orderId}`);
    body.insertAdjacentHTML("beforeend",
      `<button data-capture style="background:#ff5000;color:#fff;border:none;padding:8px 16px;border-radius:4px;cursor:pointer">📸 截图本单</button>
       <div data-auto style="color:#999;margin-top:6px"></div>`);
    const autoTip = body.querySelector("[data-auto]");
    const btn = body.querySelector("[data-capture]");

    async function doCapture(interactive) {
      btn.disabled = true;
      btn.textContent = "截图渲染中…";
      try {
        const full = await renderFullCanvas((s) => (autoTip.textContent = s));
        await waitNotPausedPage((s) => (autoTip.textContent = s)); // 渲染完成后、写盘前再查一次
        let out;
        if (interactive) {
          out = await showCropModal(full); // 手动：拖拽框选，null=取消
        } else {
          const crop = GM_getValue("tb_crop", { mode: "full", top: 0, bottom: 100 });
          if (crop.mode === "custom") {
            out = cropCanvas(full, 0, full.height * crop.top / 100, full.width, full.height * (crop.bottom - crop.top) / 100);
          } else {
            // 自动：优先截取订单内容容器矩形，定位失败回退整页
            const rect = getContentRect();
            out = rect ? cropCanvas(full, rect.x0, rect.y0, rect.w, rect.h) : full;
            autoTip.textContent = rect
              ? `已定位内容区域（${rect.w}×${rect.h}），裁剪中…`
              : "未定位到内容容器，使用整页";
          }
        }
        if (!out) { autoTip.textContent = "已取消"; return false; }
        const dataUrl = out.toDataURL("image/jpeg", 0.92);
        GM_setValue(`tb_shot_${orderId}`, { dataUrl, time: Date.now() });
        autoTip.textContent = "✅ 已保存";
        return true;
      } catch (e) {
        autoTip.style.color = "#c62828";
        autoTip.textContent = "✗ 截图失败：" + e.message;
        return false;
      } finally {
        btn.disabled = false;
        btn.textContent = "📸 重新截图";
      }
    }

    btn.onclick = () => doCapture(true);

    // 自动模式：被列表页打开且在队列中时自动执行（使用列表页设定的截取范围）
    const queue = GM_getValue("tb_autoQueue", []);
    if (queue.includes(orderId)) {
      const crop = GM_getValue("tb_crop", { mode: "full" });
      autoTip.textContent = `自动模式：3 秒后开始截图（${crop.mode === "custom" ? `截取 ${crop.top}%~${crop.bottom}%` : "自动定位订单内容矩形"}）…`;
      setTimeout(async () => {
        const ok = await doCapture();
        if (ok) {
          // 从队列移除后关闭标签页
          GM_setValue("tb_autoQueue", GM_getValue("tb_autoQueue", []).filter((x) => x !== orderId));
          setTimeout(() => window.close(), 800);
        }
      }, 3000);
    }
    return;
  }

  /* ---------------- 列表页：解析 / 筛选 / 批量截图 / 导出 ---------------- */
  const body = panel("淘宝订单截图导出器（油猴版）");

  body.insertAdjacentHTML("beforeend", `
    <div style="margin-bottom:6px">
      <b>① 导入「订单数据.xlsx」</b>（我的淘宝 → 已买到的宝贝 → 导出订单）
      <input type="file" id="tb_xlsx" accept=".xlsx,.xls" style="display:block;margin-top:4px">
      <span id="tb_parseInfo" style="color:#999"></span>
    </div>
    <div id="tb_filter" style="display:none">
      <div style="margin:6px 0">
        <button data-act="all">全选</button>
        <button data-act="none">全不选</button>
        <button data-act="paid">只选已付款/已发货</button>
        <span>已选 <b id="tb_selN">0</b> 单 / <b id="tb_sum">0</b> 元</span>
      </div>
      <div style="margin:6px 0">
        起止订单号：
        <input id="tb_from" placeholder="起始订单号" size="19">
        <input id="tb_to" placeholder="结束订单号" size="19">
        <button data-act="range">按范围选中</button>
      </div>
      <div id="tb_table" style="max-height:220px;overflow-y:auto;border:1px solid #eee"></div>
      <div style="margin:6px 0">
        截取范围：
        <select id="tb_cropMode"><option value="full">自动（订单内容矩形）</option><option value="custom">自定义</option></select>
        <span id="tb_cropInput" style="display:none">
          <input id="tb_top" size="3" value="0"> % ~ <input id="tb_bottom" size="3" value="100"> %
        </span>
        <span style="color:#999">（自动：按内容容器矩形截取；自定义：按页面高度百分比）</span>
      </div>
      <button data-act="start" style="background:#ff5000;color:#fff;border:none;padding:8px 16px;border-radius:4px;cursor:pointer;width:100%;margin-top:8px">② 开始批量截图</button>
      <div style="display:flex;gap:6px;margin-top:6px">
        <button data-act="pause" style="flex:1">⏸ 暂停</button>
        <button data-act="stop" style="flex:1">⏹ 停止</button>
        <button data-act="export" style="flex:1;background:#2e7d32;color:#fff;border:none;border-radius:4px;cursor:pointer">③ 导出 付款记录.zip / .docx</button>
      </div>
      <div style="color:#999;margin-top:4px">截图过程中请勿关闭自动打开的标签页；暂停在当前订单截完后生效</div>
    </div>`);

  let orders = [];
  let shots = GM_getValue("tb_shots", []); // {seq, orderId, shop, dataUrl}
  let paused = false, stopped = false;

  // 截取范围控件联动
  body.querySelector("#tb_cropMode").addEventListener("change", (e) => {
    body.querySelector("#tb_cropInput").style.display = e.target.value === "custom" ? "inline" : "none";
  });

  const fileInput = body.querySelector("#tb_xlsx");
  fileInput.addEventListener("change", async () => {
    const buf = await fileInput.files[0].arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
    const hi = rows.findIndex((r) => r.some((c) => String(c).includes("订单号")));
    const head = rows[hi].map((c) => String(c).trim());
    const col = (n) => head.findIndex((h) => h.includes(n));
    const c = { id: col("订单号"), time: col("提交时间"), status: col("订单状态"), shop: col("店铺名称"), item: col("商品名称"), spec: col("型号款式"), qty: col("商品数量"), goods: col("商品金额"), paid: col("实付金额") };

    orders = [];
    for (let i = hi + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r[c.id] && !r[c.item]) continue;
      const id = String(r[c.id]).replace(/\.0$/, "").trim();
      if (id) {
        orders.push({ orderId: id, time: String(r[c.time]).trim(), status: String(r[c.status]).trim(), shop: String(r[c.shop]).trim(), items: [{ name: String(r[c.item]).trim(), spec: String(r[c.spec]).trim(), qty: Number(r[c.qty]) || 1 }], goods: parseMoney(r[c.goods]), paid: parseMoney(r[c.paid]), selected: true });
      } else if (orders.length) {
        orders[orders.length - 1].items.push({ name: String(r[c.item]).trim(), spec: String(r[c.spec]).trim(), qty: Number(r[c.qty]) || 1 });
        orders[orders.length - 1].goods += parseMoney(r[c.goods]);
      }
    }
    body.querySelector("#tb_parseInfo").textContent = `解析成功：共 ${orders.length} 个订单`;
    body.querySelector("#tb_filter").style.display = "block";
    renderTable();
  });

  function renderTable() {
    const tb = body.querySelector("#tb_table");
    let html = `<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:#f7f7f7"><th></th><th>#</th><th>状态</th><th>店铺/商品</th><th>实付</th></tr></thead><tbody>`;
    orders.forEach((o, i) => {
      html += `<tr style="${o.selected ? "" : "opacity:.45"}" data-r="${i}"><td><input type="checkbox" data-i="${i}" ${o.selected ? "checked" : ""}></td><td>${i + 1}</td><td>${o.status || "-"}<br><span style="color:#999">${o.time.slice(0, 10)}</span></td><td><span style="color:#888">${o.shop}</span><br>${o.items.map((it) => `${it.name} ×${it.qty}`).join("<br>")}<br><span style="color:#999">${o.orderId}</span></td><td>${o.paid.toFixed(2)}</td></tr>`;
    });
    html += "</tbody></table>";
    tb.innerHTML = html;
    tb.querySelectorAll("input[type=checkbox]").forEach((cb) => {
      cb.onchange = () => {
        orders[Number(cb.dataset.i)].selected = cb.checked;
        tb.querySelector(`tr[data-r="${cb.dataset.i}"]`).style.opacity = cb.checked ? "" : ".45";
        updateSummary();
      };
    });
    updateSummary();
  }

  function updateSummary() {
    const sel = orders.filter((o) => o.selected);
    body.querySelector("#tb_selN").textContent = sel.length;
    body.querySelector("#tb_sum").textContent = sel.reduce((s, o) => s + o.paid, 0).toFixed(2);
  }

  body.addEventListener("click", async (e) => {
    const act = e.target?.dataset?.act;
    if (act === "all") { orders.forEach((o) => (o.selected = true)); renderTable(); }
    if (act === "none") { orders.forEach((o) => (o.selected = false)); renderTable(); }
    if (act === "paid") {
      orders.forEach((o) => (o.selected = !o.status.includes("关闭") && !o.status.includes("退款成功")));
      renderTable();
    }
    if (act === "range") {
      const from = body.querySelector("#tb_from").value.trim(), to = body.querySelector("#tb_to").value.trim();
      const i1 = orders.findIndex((o) => o.orderId === from), i2 = orders.findIndex((o) => o.orderId === to);
      if (i1 < 0 || i2 < 0) return alert("起止订单号未在列表中找到，请核对");
      const [lo, hi] = i1 <= i2 ? [i1, i2] : [i2, i1];
      orders.forEach((o, i) => (o.selected = i >= lo && i <= hi));
      renderTable();
    }
    if (act === "pause") {
      paused = !paused;
      e.target.textContent = paused ? "▶ 继续" : "⏸ 暂停";
      GM_setValue("tb_paused", paused); // 下发给详情页：渲染各阶段即时暂停
      logTo(body, paused ? "已暂停（详情页在下一阶段停下，点「继续」恢复）" : "已继续", "ok");
    }
    if (act === "stop") {
      stopped = true;
      paused = false;
      GM_setValue("tb_paused", false);
      logTo(body, "收到停止指令，将在当前订单截完后停止批量任务", "err");
    }
    if (act === "start") await batchCapture();
    if (act === "export") exportFiles();
  });

  const waitNotPaused = async () => {
    while (paused && !stopped) await sleep(300);
  };

  async function batchCapture() {
    const sel = orders.filter((o) => o.selected);
    if (!sel.length) return alert("请至少选择一个订单");
    if (!confirm(`将对 ${sel.length} 个订单逐个打开详情页截图（自动截图后自动关闭标签页），继续？`)) return;

    // 读取并把截取范围下发给详情页
    const cropMode = body.querySelector("#tb_cropMode").value;
    const crop = cropMode === "custom"
      ? { mode: "custom", top: Number(body.querySelector("#tb_top").value) || 0, bottom: Number(body.querySelector("#tb_bottom").value) || 100 }
      : { mode: "full" };
    GM_setValue("tb_crop", crop);
    stopped = false;
    paused = false;
    GM_setValue("tb_paused", false);
    body.querySelector('[data-act="pause"]').textContent = "⏸ 暂停";

    let okN = 0;
    for (let i = 0; i < sel.length; i++) {
      await waitNotPaused();
      if (stopped) { logTo(body, "批量任务已停止", "err"); break; }
      const o = sel[i];
      if (GM_getValue(`tb_shot_${o.orderId}`, null)) { logTo(body, `✓ 订单 ${o.orderId} 已有截图，跳过`, "ok"); okN++; continue; }
      logTo(body, `(${i + 1}/${sel.length}) 打开订单 ${o.orderId} …`);
      GM_setValue("tb_autoQueue", [o.orderId]);
      const tab = window.open(DETAIL_URL(o.orderId), "_blank");
      // 轮询等待详情页保存截图
      let done = false;
      for (let t = 0; t < 60; t++) {
        await sleep(1000);
        await waitNotPaused();
        if (!GM_getValue("tb_autoQueue", []).includes(o.orderId)) { done = true; break; }
        if (tab.closed) break;
      }
      const shot = GM_getValue(`tb_shot_${o.orderId}`, null);
      if (done && shot) {
        shots.push({ seq: shots.length + 1, orderId: o.orderId, shop: o.shop, dataUrl: shot.dataUrl });
        GM_setValue("tb_shots", shots);
        okN++;
        logTo(body, `✓ 订单 ${o.orderId} 截图完成`, "ok");
      } else {
        logTo(body, `✗ 订单 ${o.orderId} 截图失败（超时/标签页被关闭/需登录）`, "err");
      }
      try { tab.close(); } catch (_) {}
      await sleep(500);
    }
    GM_setValue("tb_autoQueue", []);
    if (okN > 0 || shots.length) {
      logTo(body, `批量截图结束：本次成功 ${okN}/${sel.length}。已累计 ${shots.length} 张截图，点「导出」生成文件。`, "ok");
    }
  }

  async function exportFiles() {
    if (!shots.length) return alert("还没有截图，请先批量截图或到订单详情页手动截图");
    logTo(body, `生成文件中（${shots.length} 张）…`);
    try {
      const zip = new JSZip();
      const lines = ["序号\t订单号\t店铺\t截图文件"];
      shots.forEach((s, i) => {
        const fname = `${String(i + 1).padStart(2, "0")}_${s.orderId}.jpg`;
        zip.file(fname, s.dataUrl.split(",")[1], { base64: true });
        lines.push(`${i + 1}\t${s.orderId}\t${s.shop}\t${fname}`);
      });
      zip.file("订单清单.txt", lines.join("\n"));
      downloadBlob(await zip.generateAsync({ type: "blob" }), "付款记录.zip");
      await buildDocx(shots);
      logTo(body, "✅ 付款记录.zip 与 付款记录.docx 已下载", "ok");
    } catch (e) {
      logTo(body, "导出失败：" + e.message, "err");
    }
  }

  async function buildDocx(list) {
    const EMU = 9525, W = 5400000;
    const zip = new JSZip();
    zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
    zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);

    const drawings = [];
    const rels = [];
    for (let i = 0; i < list.length; i++) {
      const bmp = await fetch(list[i].dataUrl).then((r) => r.blob()).then((b) => createImageBitmap(b));
      const hEmu = Math.round((W * bmp.height) / bmp.width);
      zip.file(`word/media/image${i + 1}.png`, await bmpToBlobJpegAsPng(list[i].dataUrl));
      rels.push(`<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.png"/>`);
      drawings.push(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${W}" cy="${hEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${i + 1}" name="Picture ${i + 1}"/><wp:cNvGraphicFramePr/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${i + 1}" name="image${i + 1}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${W}" cy="${hEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
    }
    zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`);
    zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${drawings.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="720" w:right="900" w:bottom="720" w:left="900"/></w:sectPr></w:body></w:document>`);
    downloadBlob(await zip.generateAsync({ type: "blob" }), "付款记录.docx");
  }

  async function bmpToBlobJpegAsPng(dataUrl) {
    // html2canvas 输出为 JPEG dataURL；docx 内按 png 保存（重编码）
    const blob = await (await fetch(dataUrl)).blob();
    const bmp = await createImageBitmap(blob);
    const c = document.createElement("canvas");
    c.width = bmp.width; c.height = bmp.height;
    c.getContext("2d").drawImage(bmp, 0, 0);
    return new Promise((res) => c.toBlob(res, "image/png"));
  }

  logTo(body, `当前已缓存 ${shots.length} 张截图。先导入 xlsx，筛选后点「开始批量截图」。`);
})();
