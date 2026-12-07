/* popup.js — 解析订单数据.xlsx、可视化筛选、下发截图任务 */
let orders = []; // 解析后的订单数组

const $ = (id) => document.getElementById(id);

// 显示当前运行版本号（确认扩展是否已重新加载到最新代码）
try {
  $("ver").textContent = "v" + chrome.runtime.getManifest().version + " · 面板模式";
  document.title = "淘宝订单截图导出器 v" + chrome.runtime.getManifest().version;
} catch (e) {
  $("ver").textContent = "版本读取失败：" + e.message;
}

/* ---------- 运行时授权：部分内核不自动授予域名权限、详情页开关也不可切换 ---------- */
const TB_ORIGINS = ["*://*.taobao.com/*", "*://*.tmall.com/*"];

(async () => {
  const banner = $("permBanner");
  if (!banner) return;
  try {
    if (typeof chrome.permissions?.contains !== "function") {
      banner.style.display = "none"; // 极旧内核无 permissions API，留给截图预检报错
      return;
    }
    const hasAll = await chrome.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false);
    const ok = hasAll || await chrome.permissions.contains({ origins: TB_ORIGINS }).catch(() => false);
    banner.style.display = ok ? "none" : "block";
  } catch (_) {
    banner.style.display = "none";
  }
})();

$("btnGrant").onclick = async () => {
  const msg = $("permMsg");
  try {
    if (typeof chrome.permissions?.request !== "function") {
      msg.textContent = "当前内核不支持运行时授权 API，请改用 Chrome/Edge 或油猴版脚本。";
      return;
    }
    // 优先申请「所有网站」权限：部分内核的 captureVisibleTab 只认 <all_urls>，
    // 仅授予单个域名权限时截图仍会被拒（v1.4.3 在用户机器上实测如此）
    let ok = false, scope = "";
    try {
      ok = await chrome.permissions.request({ origins: ["<all_urls>"] });
      if (ok) scope = "所有网站";
    } catch (_) {}
    if (!ok) {
      try {
        ok = await chrome.permissions.request({ origins: TB_ORIGINS });
        if (ok) scope = "淘宝域名";
      } catch (_) {}
    }
    if (ok) {
      $("permBanner").style.display = "none";
      $("progress").style.display = "block";
      log(`✅ 已授予${scope}访问权限，现在可以开始截图了`, "ok");
      if (scope === "淘宝域名") {
        log("注意：本次仅授予了淘宝域名权限。若你的内核对截图功能只认「所有网站」权限，" +
            "截图时会自动切换为页面内渲染模式兜底；也可到扩展详情把「网站访问权限」设为「在所有网站上」。", "err");
      }
    } else {
      msg.textContent = "授权被拒绝，截图将无法进行。";
    }
  } catch (e) {
    msg.textContent = "授权失败：" + e.message;
  }
};

/* ---------- 解析 xlsx ---------- */
$("xlsxFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });

  // 表头行：定位列名
  const headerIdx = rows.findIndex((r) => r.some((c) => String(c).includes("订单号")));
  const head = rows[headerIdx].map((c) => String(c).trim());
  const col = (name) => head.findIndex((h) => h.includes(name));

  const cId = col("订单号"), cTime = col("提交时间"), cStatus = col("订单状态"),
        cShop = col("店铺名称"), cItem = col("商品名称"), cSpec = col("型号款式"),
        cQty = col("商品数量"), cGoods = col("商品金额"), cPaid = col("实付金额");

  orders = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r[cId] && !r[cItem]) continue;
    const id = String(r[cId]).replace(/\.0$/, "").trim();
    if (id) {
      orders.push({
        orderId: id,
        time: String(r[cTime]).trim(),
        status: String(r[cStatus]).trim(),
        shop: String(r[cShop]).trim(),
        items: [{ name: String(r[cItem]).trim(), spec: String(r[cSpec]).trim(), qty: Number(r[cQty]) || 1 }],
        goods: parseMoney(r[cGoods]),
        paid: parseMoney(r[cPaid]),
      });
    } else if (orders.length) {
      // 续行：同一订单的另一个商品
      orders[orders.length - 1].items.push({
        name: String(r[cItem]).trim(), spec: String(r[cSpec]).trim(), qty: Number(r[cQty]) || 1,
      });
      orders[orders.length - 1].goods += parseMoney(r[cGoods]);
    }
  }
  orders.forEach((o) => { o.selected = true; });

  $("parseInfo").textContent = `解析成功：共 ${orders.length} 个订单`;
  $("step2").style.display = "block";
  renderTable();
});

function parseMoney(v) {
  if (v == null) return 0;
  const n = parseFloat(String(v).replace(/[￥¥,]/g, ""));
  return isNaN(n) ? 0 : n;
}

/* ---------- 渲染与筛选 ---------- */
function renderTable() {
  const tb = $("orderTable");
  let html = `<table><thead><tr><th></th><th>#</th><th>状态</th><th>店铺 / 商品</th><th>实付</th></tr></thead><tbody>`;
  orders.forEach((o, i) => {
    const cls = o.status.includes("关闭") || o.status.includes("退款") ? "status-closed"
              : o.status.includes("付款") || o.status.includes("发货") || o.status.includes("成功") ? "status-paid" : "";
    const names = o.items.map((it) => `${it.name}${it.spec ? `（${it.spec}）` : ""} ×${it.qty}`).join("<br>");
    html += `<tr class="${o.selected ? "" : "skipped"}">
      <td><input type="checkbox" data-i="${i}" ${o.selected ? "checked" : ""}></td>
      <td>${i + 1}</td>
      <td><span class="${cls}">${o.status || "-"}</span><br><span class="hint">${o.time.slice(0, 10)}</span></td>
      <td><span class="shop">${o.shop}</span><br>${names}<br><span class="hint" title="${o.orderId}">${o.orderId}</span></td>
      <td>${o.paid.toFixed(2)}</td></tr>`;
  });
    html += "</tbody></table>";
    tb.innerHTML = html;
    tb.querySelectorAll("input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => {
        orders[Number(cb.dataset.i)].selected = cb.checked;
        updateSummary();
        // tr 列表第 0 行是表头，tbody 行从 1 开始
        tb.querySelectorAll("tr")[Number(cb.dataset.i) + 1].classList.toggle("skipped", !cb.checked);
      });
    });
  updateSummary();
}

function updateSummary() {
  const sel = orders.filter((o) => o.selected);
  $("selCount").textContent = sel.length;
  $("selSum").textContent = sel.reduce((s, o) => s + o.paid, 0).toFixed(2);
}

$("btnAll").onclick = () => { orders.forEach((o) => (o.selected = true)); renderTable(); };
$("btnNone").onclick = () => { orders.forEach((o) => (o.selected = false)); renderTable(); };
$("btnOnlyPaid").onclick = () => {
  orders.forEach((o) => (o.selected = !o.status.includes("关闭") && !o.status.includes("退款成功")));
  renderTable();
};

$("btnRange").onclick = () => {
  const from = $("orderFrom").value.trim(), to = $("orderTo").value.trim();
  if (!from || !to) { alert("请填写起始和结束订单号"); return; }
  const i1 = orders.findIndex((o) => o.orderId === from);
  const i2 = orders.findIndex((o) => o.orderId === to);
  if (i1 < 0 || i2 < 0) { alert("起止订单号未在列表中找到，请核对"); return; }
  const [lo, hi] = i1 <= i2 ? [i1, i2] : [i2, i1];
  orders.forEach((o, i) => (o.selected = i >= lo && i <= hi));
  renderTable();
};

/* ---------- 下发任务 ---------- */
// 后台进度消息监听（顶层注册一次，避免重复绑定）
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "progress") setProgress(msg.text);
  if (msg.type === "log") log(msg.text, msg.level);
  if (msg.type === "done") { setProgress("✅ " + msg.text); log(msg.text, "ok"); }
});

$("btnStart").onclick = async () => {
  try {
    const sel = orders.filter((o) => o.selected);
    if (!sel.length) { alert("请至少选择一个订单"); return; }
    const cropMode = $("cropMode").value;
    const cropRange = cropMode === "custom"
      ? { mode: "custom", top: Number($("cropTop").value) || 0, bottom: Number($("cropBottom").value) ?? 100 }
      : cropMode === "guess" ? { mode: "guess" } : { mode: "full" };
    // 队列随消息直传后台，避免 storage 读写竞态
    const queue = sel.map((o, i) => ({ seq: i + 1, orderId: o.orderId, shop: o.shop }));
    // 面板内填写的子文件夹（相对浏览器下载目录），清洗为安全的相对路径
    const subPathClean = $("subPath").value.trim().replace(/^\/+|\/+$/g, "").replace(/\\/g, "/")
      .split("/").filter((s) => s && s !== "." && s !== "..").join("/");
    // 启动前把已选文件夹句柄再广播一次（后台 service worker 可能刚被唤醒、错过首次广播）
    try {
      const dir = await idbGet("dir");
      if (dir) {
        const bc = new BroadcastChannel("tbcap_dir");
        bc.postMessage({ dir });
        bc.close();
      }
    } catch (_) {}
    // storage.local 配额仅 10MB，旧版本/历史任务残留的大体积数据会占满配额导致
    // "Exceeded storage quota"。启动前先统计并清空（扩展只依赖本次下发的这几个键）。
    try {
      const bytes = await chrome.storage.local.getBytesInUse(null);
      if (bytes > 0) {
        await chrome.storage.local.clear();
        log(`已清理历史缓存 ${(bytes / 1024).toFixed(1)} KB`, "ok");
      }
    } catch (_) { /* 清理失败不阻塞启动 */ }
    await chrome.storage.local.set({
      captureQueue: queue, cropRange, subPath: subPathClean, stopRequested: false, paused: false,
    });
    $("progress").style.display = "block";
    log("任务已下发到后台，即将逐单打开详情页截图。本面板在独立标签页中，可以一直开着看日志；" +
        "截图过程中也可在订单详情页底部的橙色悬浮控制条暂停/停止，或用 Alt+P / Alt+X。", "ok");
    chrome.runtime.sendMessage({ type: "startCapture", queue }, () => {
      if (chrome.runtime.lastError) {
        log("后台未响应：" + chrome.runtime.lastError.message +
            "。请到 chrome://extensions 找到本扩展点「重新加载」后重试。", "err");
      }
    });
  } catch (e) {
    $("progress").style.display = "block";
    if (String(e.message).includes("quota")) {
      log("存储配额已满且自动清理失败：" + e.message +
          "。请到 chrome://extensions 点「重新加载」后重试（重新加载后重试一次即可）。", "err");
    } else {
      log("启动失败：" + e.message + "。若提示 Extension context invalidated，请重新加载扩展。", "err");
    }
  }
};

// 截取范围控件联动
$("cropMode").addEventListener("change", (e) => {
  $("cropInput").style.display = e.target.value === "custom" ? "inline" : "none";
});

/* ---------- 自定义保存文件夹（File System Access API） ---------- */
function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("tbcap_kv", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idbSet(key, val) {
  return idbOpen().then(
    (db) =>
      new Promise((res, rej) => {
        const tx = db.transaction("kv", "readwrite");
        tx.objectStore("kv").put(val, key);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      })
  );
}
function idbGet(key) {
  return idbOpen().then(
    (db) =>
      new Promise((res, rej) => {
        const rq = db.transaction("kv", "readonly").objectStore("kv").get(key);
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error);
      })
  );
}

// 回显保存方式：已选文件夹 > 浏览器下载目录（API 不可用时仅此一种）
(async () => {
  if (typeof showDirectoryPicker !== "function") {
    $("saveDirName").textContent = "浏览器下载目录";
  }
  const h = await idbGet("dir").catch(() => null);
  if (h) $("saveDirName").textContent = h.name;
})();
// 子文件夹输入框：记忆上次填写
$("subPath").value = localStorage.getItem("tb_subPath") || "";
$("subPath").addEventListener("change", (e) => localStorage.setItem("tb_subPath", e.target.value.trim()));

$("btnPickDir").onclick = async () => {
  // v1.4.0 起面板以标签页打开：标签页不会因失焦自毁，可直接使用目录选择框
  try {
    if (typeof showDirectoryPicker === "function") {
      const dir = await showDirectoryPicker({ id: "tbcap", mode: "readwrite" });
      await idbSet("dir", dir);
      $("saveDirName").textContent = dir.name;
      const bc = new BroadcastChannel("tbcap_dir");
      bc.postMessage({ dir });
      bc.close();
      log(`保存文件夹已设置：「${dir.name}」，导出文件将直接写入该文件夹`, "ok");
      return;
    }
  } catch (e) {
    if (e.name === "AbortError") return; // 用户取消
    log(`直接选择失败（${e.message}），改为在独立页中选择`, "err");
  }
  // API 不可用（旧内核）或直接选择失败：跳转独立选择页
  chrome.tabs.create({ url: chrome.runtime.getURL("pick-dir.html") });
};

// 暂停/停止（弹窗开着时可直接点；关闭后用 Alt+P / Alt+X）
$("btnPause").onclick = async () => {
  const { paused = false } = await chrome.storage.local.get("paused");
  const next = !paused;
  await chrome.storage.local.set({ paused: next });
  $("btnPause").textContent = next ? "▶ 继续" : "⏸ 暂停";
};
$("btnStop").onclick = () => chrome.storage.local.set({ stopRequested: true });

// 测试保存：不走截图，单独验证「storage 读取 → saveBlob → 浏览器下载」整条链路
$("btnTestSave").onclick = async () => {
  $("progress").style.display = "block";
  try {
    await chrome.storage.local.set({ subPath: $("subPath").value.trim() });
    chrome.runtime.sendMessage({ type: "testSave" }, () => {
      if (chrome.runtime.lastError) {
        log("后台未响应：" + chrome.runtime.lastError.message +
            "。请到 chrome://extensions 重新加载本扩展后重试。", "err");
      }
    });
  } catch (e) {
    log("测试保存启动失败：" + e.message, "err");
  }
};

function setProgress(t) { $("progressText").textContent = t; }
function log(t, level) {
  const el = $("log");
  const line = document.createElement("div");
  if (level) line.className = level;
  line.textContent = t;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}
