/* background.js — 后台截图编排：打开订单详情 → 滚动整页截图 → 拼接 → 生成 zip/docx */
// importScripts 抛错会让整个 service worker 启动失败（连带 action.onClicked 全部失灵，
// 表现为「点图标没反应」），必须兜底：vendor 缺失时 SW 照常启动，仅在真正打包时才报错
try {
  importScripts("vendor/jszip.min.js");
} catch (e) {
  console.warn("[tbcap] vendor/jszip.min.js 加载失败，SW 保持存活；打包 zip 时会报错：", e);
}

const DETAIL_URL = (id) =>
  `https://trade.taobao.com/trade/detail/trade_order_detail.htm?biz_order_id=${id}`;

let running = false;
let paused = false;
let stopped = false;

/* ---------- 自定义保存文件夹（File System Access API，弹窗里选好后直接写入） ---------- */
let dirHandle = null;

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

// 弹窗选好文件夹后经 BroadcastChannel 传句柄（句柄无法走 JSON 的 runtime 消息通道）
try {
  const bc = new BroadcastChannel("tbcap_dir");
  bc.onmessage = async (e) => {
    if (e.data?.dir) {
      dirHandle = e.data.dir;
      await idbSet("dir", dirHandle).catch(() => {});
    }
  };
} catch (_) {}
// service worker 冷启动时从共享 IndexedDB 恢复上次的句柄
idbGet("dir").then((h) => { if (h) dirHandle = h; }).catch(() => {});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "startCapture") startCapture(msg.queue);
  if (msg.type === "pauseToggle") togglePause();
  if (msg.type === "stopCapture") stopCapture();
  if (msg.type === "testSave") testSave();
  // 必须同步应答：面板的 sendMessage 带了回调，监听器不应答会收到
  // 「The message port closed before a response was received」误报（消息其实已送达）
  sendResponse({ ok: true });
});

// 点击图标打开面板标签页（不使用 popup 弹窗：部分旧内核浏览器弹窗渲染不可靠，
// 且弹窗存在失焦自动关闭、截图过程中被销毁等问题；标签页模式全部规避）
function openPanel() {
  const url = chrome.runtime.getURL("popup.html");
  // 面板已开着就聚焦，不重复开新标签页
  chrome.tabs.query({}, (tabs) => {
    const hit = (tabs || []).find((t) => (t.url || "").split("#")[0] === url);
    if (hit) {
      chrome.tabs.update(hit.id, { active: true });
      if (hit.windowId != null) chrome.windows.update(hit.windowId, { focused: true });
    } else {
      chrome.tabs.create({ url });
    }
  });
}
if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(openPanel);
} else if (chrome.browserAction && chrome.browserAction.onClicked) {
  // 极旧内核的 MV2 风格 API 兜底
  chrome.browserAction.onClicked.addListener(openPanel);
}

// 右键菜单备用入口：工具栏点击链路失效时（内核阉割 action API / 图标未固定 /
// 装了多个同名旧版本），在任意页面右键也能打开面板
if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: "tbcap-open-panel",
        title: "打开订单截图导出面板",
        contexts: ["page", "action"],
      });
    });
  });
  chrome.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === "tbcap-open-panel") openPanel();
  });
}

// 单独验证保存链路：生成一个小文件走完整 saveBlob → downloadBlob 流程
async function testSave() {
  try {
    const { subPath = "" } = await chrome.storage.local.get("subPath");
    const blob = new Blob(["测试保存 " + new Date().toLocaleString()], { type: "text/plain" });
    await saveBlob(blob, (subPath ? subPath + "/" : "") + "测试保存.txt");
    send("done", "测试保存成功：链路正常。若没看到 测试保存.txt，请按上方日志的路径查找。");
  } catch (e) {
    log("测试保存失败：" + e.message, "err");
    send("done", "测试保存失败：" + e.message);
  }
}
chrome.commands?.onCommand.addListener((cmd) => {
  if (cmd === "toggle-pause") togglePause();
  if (cmd === "stop-capture") stopCapture();
});
chrome.storage.onChanged.addListener((changes) => {
  if ("paused" in changes) paused = !!changes.paused.newValue;
  if ("stopRequested" in changes) stopped = !!changes.stopRequested.newValue;
});

function togglePause() {
  paused = !paused;
  chrome.storage.local.set({ paused });
  log(paused ? "⏸ 已暂停（当前画面截完即停，点「继续」恢复）" : "▶ 已继续", "ok");
}
function stopCapture() {
  stopped = true;
  paused = false;
  log("⏹ 收到停止指令，将在当前订单截完后停止批量任务", "err");
}
const waitNotPaused = async () => {
  while (paused && !stopped) await sleep(300);
};

function send(type, text, level) {
  chrome.runtime.sendMessage({ type, text, level }).catch(() => {});
}
const progress = (t) => send("progress", t);
const log = (t, level) => send("log", t, level);

async function startCapture(queueOverride) {
  if (running) { log("已有任务在运行", "err"); return; }
  running = true;
  try {
    let captureQueue = queueOverride;
    if (!Array.isArray(captureQueue) || !captureQueue.length) {
      ({ captureQueue = [] } = await chrome.storage.local.get("captureQueue"));
    }
    const { cropRange = { mode: "full" }, subPath = "" } =
      await chrome.storage.local.get(["cropRange", "subPath"]);
    // 预检：两种权限任一存在即可启动（部分内核的 captureVisibleTab 只认 <all_urls>，
    // 仅授予淘宝域名时启动不报错，但截图帧会被拒 → 届时自动切换页面内渲染模式）
    if (typeof chrome.permissions?.contains === "function") {
      const hasAll = await chrome.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false);
      const granted = hasAll || await chrome.permissions.contains({
        origins: ["*://*.taobao.com/*", "*://*.tmall.com/*"],
      }).catch(() => true);
      if (!granted) {
        throw new Error(
          "尚未授予网站访问权限。请在面板顶部红色横幅里点「🔑 授权网站访问」" +
          "并在弹出的权限对话框中点「允许」，然后重新开始截图。"
        );
      }
      if (!hasAll) {
        log("提示：当前仅授予淘宝域名权限。若本内核的截图功能只认「所有网站」权限，" +
            "截图时会自动切换为页面内渲染模式；也可到扩展详情把「网站访问权限」设为「在所有网站上」。", "err");
      }
    }
    stopped = false;
    if (dirHandle) log(`保存文件夹：「${dirHandle.name}」（导出文件将直接写入）`, "ok");
    else log(subPath ? `保存位置：浏览器下载目录/${subPath}/` : "保存位置：浏览器下载目录", "ok");
    log(`共 ${captureQueue.length} 个订单待截图` +
        (cropRange.mode === "custom" ? `（截取 ${cropRange.top}%~${cropRange.bottom}%）`
          : cropRange.mode === "guess" ? "（四边锚点：状态步骤条~包裹标签~付款信息栏~「猜你喜欢」）"
          : "（自动定位订单内容矩形）"));

    const results = []; // {seq, orderId, dataUrl, w, h}
    let aborted = false;
    for (const item of captureQueue) {
      await waitNotPaused();
      if (stopped) { aborted = true; log("批量任务已停止", "err"); break; }
      progress(`(${item.seq}/${captureQueue.length}) 截图订单 ${item.orderId} …`);
      try {
        const shot = await captureOrderDetail(item.orderId, cropRange);
        results.push({ ...item, ...shot });
        log(`✓ 订单 ${item.orderId} 截图完成（${shot.w}×${shot.h}）`, "ok");
      } catch (err) {
        log(`✗ 订单 ${item.orderId} 截图失败：${err.message}`, "err");
        results.push({ ...item, error: err.message });
      }
    }

    const ok = results.filter((r) => r.dataUrl);
    const relDir = subPath ? subPath + "/" : "";
    progress("生成 付款记录.zip …");
    const zipBlob = await buildZip(ok);
    await saveBlob(zipBlob, relDir + "付款记录.zip");

    progress("生成 付款记录.docx …");
    const docxBlob = await buildDocx(ok);
    await saveBlob(docxBlob, relDir + "付款记录.docx");

    // 结果只通过下载文件交付，不向 storage 写入大对象（避免占满 10MB 配额）
    chrome.storage.local.set({ stopRequested: false });
    send("done", `${aborted ? "已停止并" : "完成："}导出 ${ok.length} 张截图，${results.length - ok.length} 张失败（见日志）`);
  } catch (err) {
    log("任务中断：" + err.message, "err");
    send("done", "任务中断：" + err.message);
  } finally {
    running = false;
  }
}

/* ---------- 单订单：打开详情页并按截取范围截图 ---------- */
async function captureOrderDetail(orderId, cropRange = { mode: "full" }) {
  const tab = await chrome.tabs.create({ url: DETAIL_URL(orderId), active: true });
  try {
    await waitTabComplete(tab.id, 20000);
    await sleep(1500); // 等首屏渲染

    if ((await chrome.tabs.get(tab.id)).url.includes("login.taobao.com")) {
      throw new Error("页面跳转到登录页，请先在浏览器登录淘宝");
    }

    // 注入悬浮控制条（暂停/停止），截图瞬间会自动隐藏避免入镜
    await injectOverlay(tab.id);

    // 预滚动到底再回顶，触发懒加载
    const meta = await exec(tab.id, () => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return {
        h: document.documentElement.scrollHeight,
        vh: window.innerHeight,
        w: document.documentElement.clientWidth,
      };
    });
    await sleep(900);
    await exec(tab.id, () => window.scrollTo(0, 0));
    await sleep(400);

    // 定位订单内容主容器（React 页面渲染在 #tbpc-trade-container 内，
    // 顶部导航 tbnav / 页脚均在其外），仅截取容器矩形
    const rect = await exec(tab.id, () => {
      const el = document.querySelector("#tbpc-trade-container");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) return null; // 容器异常（如加载失败）时回退
      return {
        x0: Math.max(0, Math.round(r.left + window.scrollX)),
        x1: Math.min(document.documentElement.scrollWidth, Math.round(r.right + window.scrollX)),
        y0: Math.max(0, Math.round(r.top + window.scrollY)),
        y1: Math.min(document.documentElement.scrollHeight, Math.round(r.bottom + window.scrollY)),
      };
    });

    // 四边锚点定位（mode=guess）：用户实测节点 ——
    // 上：状态步骤条 .statusStep--*（拍下宝贝→买家付款→卖家发货→确认收货）
    // 左：物流包裹标签 [class*="logisticsPackagesTabItem--"]（「包裹1(共1件)」）
    // 右：右侧信息栏 #rightMainContentContainer（付款详情/订单信息）
    // 下：「猜你喜欢」标题（见下）
    // CSS 类名带 hash 后缀，统一用 [class*="前缀--"] 模糊匹配；缺哪个锚点就回退内容容器对应边
    let box = null;
    if (cropRange.mode === "guess") {
      box = await exec(tab.id, () => {
        const abs = (el) => {
          const r = el.getBoundingClientRect();
          return {
            left: Math.round(r.left + window.scrollX),
            right: Math.round(r.right + window.scrollX),
            top: Math.round(r.top + window.scrollY),
          };
        };
        const out = {};
        const topEl = document.querySelector('[class*="statusStep--"]');
        const leftEl = document.querySelector('[class*="logisticsPackagesTabItem--"]');
        const rightEl = document.querySelector("#rightMainContentContainer");
        if (topEl) out.top = abs(topEl).top;
        if (leftEl) out.left = abs(leftEl).left;
        if (rightEl) out.right = abs(rightEl).right;
        return Object.keys(out).length ? out : null;
      });
    }

    // 「猜你喜欢」标题定位（下边界）：实测节点
    // <div class="feeds-title-container" style="...line-height:72px;">猜你喜欢</div>
    // 优先按 class 精确定位（须可见）；找不到再按文本搜索可见叶子元素（阈值 120px）
    // 推荐区是滚动到底才懒加载的：首次没定位到就再触发一次懒加载（滚到底→等→回顶）后重试，
    // 否则会回退到含推荐区的容器底部，导致下边界把「猜你喜欢」截进去
    const findGuessTitle = () => exec(tab.id, () => {
      let el = document.querySelector(".feeds-title-container");
      if (!el || !el.offsetHeight || !(el.textContent || "").includes("猜你喜欢")) {
        el = Array.from(document.querySelectorAll("div,span,p,h2,h3,h4,b,strong"))
          .filter((e) => {
            const t = (e.textContent || "").trim();
            if (!t || t.length > 12 || !t.includes("猜你喜欢")) return false;
            if (e.children.length !== 0 || !e.offsetHeight) return false; // 仅可见叶子节点
            const r = e.getBoundingClientRect();
            return r.height > 0 && r.height < 120;
          })
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
      }
      return el && el.offsetHeight
        ? Math.round(el.getBoundingClientRect().top + window.scrollY)
        : null;
    });
    const GUESS_MARGIN = 30; // 下边界在标题顶部之上再留的余量（px），避免把标题/间隙截进去
    let guessY = null;
    if (cropRange.mode === "guess") {
      guessY = await findGuessTitle();
      if (guessY == null) {
        log("首次未定位到「猜你喜欢」，补充触发懒加载后重试…");
        await exec(tab.id, () => window.scrollTo(0, document.documentElement.scrollHeight));
        await sleep(1200);
        await exec(tab.id, () => window.scrollTo(0, 0));
        await sleep(400);
        guessY = await findGuessTitle();
        if (guessY != null) log("补充懒加载后已定位「猜你喜欢」标题", "ok");
      }
    }

    // 截取范围：自定义百分比 > 四边锚点 > 内容容器矩形 > 整页
    let yStart, yEnd, x0 = 0, x1 = meta.w;
    if (cropRange.mode === "custom") {
      const topPct = Math.max(0, Math.min(100, cropRange.top || 0));
      const botPct = Math.max(0, Math.min(100, cropRange.bottom ?? 100));
      yStart = Math.floor(meta.h * topPct / 100);
      yEnd = Math.max(yStart + meta.vh, Math.floor(meta.h * botPct / 100));
    } else if (cropRange.mode === "guess") {
      yStart = box?.top ?? (rect ? rect.y0 : 0);
      x0 = box?.left ?? (rect ? rect.x0 : 0);
      x1 = box?.right ?? (rect ? rect.x1 : meta.w);
      // 锚点异常（如左右颠倒/过窄）时回退内容容器
      if (x1 - x0 < 100) {
        x0 = rect ? rect.x0 : 0;
        x1 = rect ? rect.x1 : meta.w;
      }
      if (guessY && (!rect || guessY <= rect.y1)) {
        // 下边界 = 标题顶部 - 30px 余量，且不高于内容起点
        yEnd = Math.max(yStart + meta.vh, guessY - GUESS_MARGIN);
        const used = [];
        if (box?.top != null) used.push("上=状态步骤条");
        if (box?.left != null) used.push("左=包裹标签");
        if (box?.right != null) used.push("右=付款信息栏");
        used.push("下=「猜你喜欢」");
        log(`已按锚点定位边界（${used.join("，")}），截取 ${x1 - x0}×${yEnd - yStart}`, "ok");
      } else if (rect) {
        yEnd = Math.max(yStart + meta.vh, rect.y1);
        log("未找到「猜你喜欢」标记，下边界回退为内容容器底部", "err");
      } else {
        yEnd = meta.h;
        log("未定位到内容容器与「猜你喜欢」标记，下边界回退为整页", "err");
      }
    } else if (rect) {
      yStart = rect.y0;
      yEnd = Math.max(yStart + meta.vh, rect.y1);
      x0 = rect.x0;
      x1 = rect.x1;
      log(`已定位订单内容区域（${x1 - x0}×${yEnd - yStart}），仅截取该矩形（不含导航/页脚）`, "ok");
    } else {
      yStart = 0;
      yEnd = meta.h;
      log("未定位到内容容器，回退为整页截图", "err");
    }

    // 分屏截图（仅截取范围内）
    const shots = [];
    let stoppedMid = false;
    for (let y = yStart; y < yEnd; y += meta.vh) {
      await waitNotPaused();
      if (stopped) { stoppedMid = true; break; }
      const targetY = Math.min(y, yEnd - meta.vh);
      await exec(tab.id, (yy) => window.scrollTo(0, yy), targetY);
      await sleep(420);
      await setOverlayVisible(tab.id, false); // 隐藏控制条，避免被截进图
      let dataUrl;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      } catch (e) {
        const msg = e?.message || String(e);
        // 内核未授予截图权限时（captureVisibleTab 只认 <all_urls>/activeTab，
        // 运行时授予的单个域名权限不被认账）：不再直接失败，切换页面内渲染兜底
        if (msg.includes("permission is required") || msg.includes("activeTab")) {
          log("captureVisibleTab 被内核拒绝（该内核可能只认「所有网站」权限），自动切换为页面内渲染模式…", "err");
          return await renderWithHtml2Canvas(
            tab.id,
            cropRange.mode === "guess" ? { left: x0, right: x1, top: yStart, bottom: yEnd } : null
          );
        }
        // 窗口失焦时 captureVisibleTab 常报错：拉回前台重试一次
        await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        await sleep(300);
        dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      }
      await setOverlayVisible(tab.id, true);
      shots.push({ y: targetY, dataUrl });
      if (targetY + meta.vh >= yEnd) break;
    }
    if (stoppedMid) log("任务已停止，本单仅截取了部分画面", "err");

    const stitched = await stitch(shots, meta, yStart, yEnd, x0, x1);
    return stitched;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/* ---------- 页面内渲染兜底：内核不认 captureVisibleTab 时的备用截图方案 ---------- */
// 原理与油猴版相同：往页面注入 html2canvas，在页面内部把订单容器渲染成 canvas，
// 全程不调用 captureVisibleTab，因此不依赖内核的截图权限检查
async function renderWithHtml2Canvas(tabId, cropBox = null) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["vendor/html2canvas.min.js"],
    });
  } catch (e) {
    throw new Error(
      "备用渲染方案注入失败：" + (e?.message || e) +
      "。请到扩展详情把「网站访问权限」设为「在所有网站上」后重试，或改用油猴版脚本。"
    );
  }
  await setOverlayVisible(tabId, false); // 渲染期间隐藏控制条，避免入镜
  const dims = await exec(tabId, (crop) => {
    window.__tbShotDone = false;
    window.__tbShotErr = null;
    window.__tbShotData = null;
    const el = document.querySelector("#tbpc-trade-container") || document.body;
    const r = el.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    // crop 为页面绝对坐标矩形 {left,right,top,bottom}：渲染后按该矩形裁剪画布
    const pageLeft = Math.round(r.left + window.scrollX);
    const pageTop = Math.round(r.top + window.scrollY);
    const sx = crop ? Math.max(0, crop.left - pageLeft) : 0;
    const sy = crop ? Math.max(0, crop.top - pageTop) : 0;
    const sw = crop ? Math.max(50, crop.right - pageLeft - sx) : Math.round(r.width);
    const sh = crop ? Math.max(50, crop.bottom - pageTop - sy) : Math.round(r.height);
    html2canvas(el, {
      scale,
      useCORS: true,
      backgroundColor: "#ffffff",
      logging: false,
    }).then((c) => {
      let out = c;
      if (crop) {
        out = document.createElement("canvas");
        out.width = Math.max(1, Math.round(sw * scale));
        out.height = Math.max(1, Math.round(sh * scale));
        out.getContext("2d").drawImage(
          c,
          Math.round(sx * scale), Math.round(sy * scale),
          Math.round(sw * scale), Math.round(sh * scale),
          0, 0, out.width, out.height
        );
      }
      window.__tbShotData = out.toDataURL("image/png");
      window.__tbShotDone = true;
    }).catch((e2) => {
      window.__tbShotErr = String((e2 && e2.message) || e2);
      window.__tbShotDone = true;
    });
    return { w: sw, h: sh };
  }, cropBox);
  // 轮询渲染结果（最长 120 秒）：大页面渲染可能需要十几秒
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    const st = await exec(tabId, () => ({
      done: window.__tbShotDone,
      err: window.__tbShotErr,
      data: window.__tbShotData,
    }));
    if (st && st.done) {
      if (st.err) throw new Error("页面内渲染失败：" + st.err);
      if (!st.data || !String(st.data).startsWith("data:image/")) {
        throw new Error("页面内渲染失败：未生成图片数据");
      }
      log("页面内渲染模式截图成功（备用方案）", "ok");
      return { dataUrl: st.data, w: dims?.w || 0, h: dims?.h || 0 };
    }
  }
  throw new Error("页面内渲染超时（120 秒），请重试或改用油猴版脚本");
}

/* ---------- 悬浮控制条：截图过程中可直接暂停/停止 ---------- */
async function injectOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (document.getElementById("tb_cap_ctl")) return;
        const bar = document.createElement("div");
        bar.id = "tb_cap_ctl";
        bar.style.cssText =
          "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;" +
          "display:flex;gap:8px;align-items:center;background:rgba(255,255,255,.96);border:2px solid #ff5000;" +
          "border-radius:24px;padding:8px 14px;box-shadow:0 4px 14px rgba(0,0,0,.3);" +
          "font:13px/1.4 -apple-system,'PingFang SC',sans-serif;color:#333";
        const tip = document.createElement("span");
        tip.textContent = "正在自动截图…";
        tip.style.cssText = "color:#999";
        const pb = document.createElement("button");
        pb.textContent = "⏸ 暂停";
        pb.style.cssText = "border:none;background:#ff9800;color:#fff;padding:6px 14px;border-radius:16px;cursor:pointer";
        pb.onclick = () => chrome.runtime.sendMessage({ type: "pauseToggle" });
        const sb = document.createElement("button");
        sb.textContent = "⏹ 停止";
        sb.style.cssText = "border:none;background:#c62828;color:#fff;padding:6px 14px;border-radius:16px;cursor:pointer";
        sb.onclick = () => chrome.runtime.sendMessage({ type: "stopCapture" });
        // 同步暂停状态显示
        chrome.storage.local.get(["paused"], ({ paused }) => {
          pb.textContent = paused ? "▶ 继续" : "⏸ 暂停";
          tip.textContent = paused ? "已暂停，等待继续…" : "正在自动截图…";
        });
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== "local" || !("paused" in changes)) return;
          const p = !!changes.paused.newValue;
          pb.textContent = p ? "▶ 继续" : "⏸ 暂停";
          tip.textContent = p ? "已暂停，等待继续…" : "正在自动截图…";
        });
        bar.append(tip, pb, sb);
        document.body.appendChild(bar);
      },
    });
  } catch (_) { /* 某些页面（如登录跳转）注入失败时静默跳过 */ }
}

async function setOverlayVisible(tabId, visible) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (v) => {
        const b = document.getElementById("tb_cap_ctl");
        if (b) b.style.display = v ? "flex" : "none";
      },
      args: [visible],
    });
  } catch (_) {}
}

function exec(tabId, func, args) {
  return chrome.scripting
    .executeScript({ target: { tabId }, func, args: args !== undefined ? [args] : [] })
    .then((res) => res[0]?.result);
}

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(); // 超时也继续，尽力截图
    }, timeoutMs);
    const listener = (id, change) => {
      if (id === tabId && change.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 用 OffscreenCanvas 拼接分屏截图（水平方向裁剪到 [x0,x1)） ---------- */
async function stitch(shots, meta, yStart = 0, yEnd = meta.h, x0 = 0, x1 = meta.w) {
  if (!shots.length) throw new Error("任务已停止，无截图");
  const first = await fetch(shots[0].dataUrl).then((r) => r.blob());
  const bmp0 = await createImageBitmap(first);
  const dpr = bmp0.height / meta.vh; // 设备像素比
  const fullW = Math.round(meta.w * dpr);
  const fullH = Math.round((yEnd - yStart) * dpr);
  const canvas = new OffscreenCanvas(fullW, fullH);
  const ctx = canvas.getContext("2d");
  for (const s of shots) {
    const blob = await fetch(s.dataUrl).then((r) => r.blob());
    const bmp = await createImageBitmap(blob);
    ctx.drawImage(bmp, 0, Math.round((s.y - yStart) * dpr));
  }
  // 水平裁剪：只保留内容容器 x 范围（输出矩形）
  const sx = Math.max(0, Math.min(fullW - 1, Math.round(x0 * dpr)));
  const sw = Math.max(1, Math.min(fullW - sx, Math.round((x1 - x0) * dpr)));
  let out = canvas;
  if (sx > 0 || sw < fullW) {
    out = new OffscreenCanvas(sw, fullH);
    out.getContext("2d").drawImage(canvas, sx, 0, sw, fullH, 0, 0, sw, fullH);
  }
  const blob = await out.convertToBlob({ type: "image/png" });
  const dataUrl = await blobToDataUrl(blob);
  return { dataUrl, w: sw, h: fullH };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

/* ---------- 生成 付款记录.zip ---------- */
async function buildZip(okResults) {
  const zip = new JSZip();
  const lines = ["序号\t订单号\t店铺\t截图文件"];
  okResults.forEach((r, i) => {
    const fname = `${String(i + 1).padStart(2, "0")}_${r.orderId}.png`;
    const base64 = r.dataUrl.split(",")[1];
    zip.file(fname, base64, { base64: true });
    lines.push(`${i + 1}\t${r.orderId}\t${r.shop}\t${fname}`);
  });
  zip.file("订单清单.txt", lines.join("\n"));
  return zip.generateAsync({ type: "blob" });
}

/* ---------- 生成 付款记录.docx（图片按序堆叠） ---------- */
const EMU_PER_PX = 9525;
const DISPLAY_W_EMU = 5400000; // 15cm 版面宽

async function buildDocx(okResults) {
  const imgs = [];
  for (const r of okResults) {
    const blob = await fetch(r.dataUrl).then((b) => b.blob());
    const bmp = await createImageBitmap(blob);
    imgs.push({ blob, w: bmp.width, h: bmp.height });
  }

  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );

  const rels = imgs
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.png"/>`)
    .join("");
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`
  );

  const drawings = imgs
    .map((img, i) => {
      const hEmu = Math.round((DISPLAY_W_EMU * img.h) / img.w);
      return `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>
<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">
<wp:extent cx="${DISPLAY_W_EMU}" cy="${hEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>
<wp:docPr id="${i + 1}" name="Picture ${i + 1}"/><wp:cNvGraphicFramePr/>
<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<pic:nvPicPr><pic:cNvPr id="${i + 1}" name="image${i + 1}.png"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${DISPLAY_W_EMU}" cy="${hEmu}"/></a:xfrm>
<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
    })
    .join("");

  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
<w:body>${drawings}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
<w:pgMar w:top="720" w:right="900" w:bottom="720" w:left="900"/></w:sectPr></w:body></w:document>`
  );

  imgs.forEach((img, i) => zip.file(`word/media/image${i + 1}.png`, img.blob));

  return zip.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
}

/* ---------- 保存文件：优先直接写入面板选择的自定义文件夹，否则走浏览器下载 ---------- */
async function saveBlob(blob, filename) {
  const base = filename.split("/").pop(); // 直接写入所选文件夹时忽略面板子文件夹
  if (dirHandle) {
    try {
      const perm = await dirHandle.queryPermission({ mode: "readwrite" });
      if (perm === "granted") {
        const fh = await dirHandle.getFileHandle(base, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        log(`✅ 已保存到所选文件夹「${dirHandle.name}」：${base}`, "ok");
        return;
      }
      log("所选文件夹的访问权限已过期，本次改用下载目录（含子文件夹）。重新在面板里点一次「选任意文件夹…」即可恢复直接写入。", "err");
    } catch (e) {
      log(`写入所选文件夹失败（${e.message}），改用下载目录（含子文件夹）`, "err");
    }
  }
  // 方案1：文件直接落到浏览器下载目录（面板填了子文件夹则落到 下载目录/子文件夹/），
  // 全程不弹任何对话框，无需额外权限，所有内核均支持
  await downloadBlob(blob, filename, false);
}

async function downloadBlob(blob, filename, saveAs = false) {
  // MV3 service worker 中 URL.createObjectURL 被 Chrome 禁用（调用即抛错），
  // 因此直接使用 dataURL 下载：无地址回收问题，所有内核均支持
  const dataUrl = await blobToDataUrl(blob);
  await downloadAndWait(dataUrl, filename, saveAs);
}

function downloadAndWait(url, filename, saveAs) {
  return new Promise((resolve, reject) => {
    if (saveAs) log("请在弹出的「另存为」对话框中选择保存位置（对话框可能被其他窗口遮挡，请留意任务栏）…");
    chrome.downloads.download({ url, filename, saveAs }, (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        reject(new Error("下载失败：" + (chrome.runtime.lastError?.message || "未知原因")));
        return;
      }
      // 等待下载结束，回显保存的绝对路径（失败不再静默）。
      // 另存为模式下用户可能在对话框停留很久，不能过早回收 blob 地址。
      let settled = false;
      const guard = setTimeout(() => {
        if (settled) return;
        settled = true;
        chrome.downloads.onChanged.removeListener(listener);
        chrome.downloads.search({ id: downloadId }, ([d]) => {
          if (d && d.state === "complete") { log(`✅ 已保存：${d.filename || filename}`, "ok"); resolve(); }
          else reject(new Error("下载长时间无响应，请检查「另存为」对话框是否已处理"));
        });
      }, 90000);
      const listener = (delta) => {
        if (delta.id !== downloadId || !delta.state) return;
        if (delta.state.current === "complete") {
          settled = true;
          clearTimeout(guard);
          chrome.downloads.onChanged.removeListener(listener);
          chrome.downloads.search({ id: downloadId }, ([d]) => {
            log(`✅ 已保存：${d.filename || filename}${saveAs ? "（自选位置）" : ""}`, "ok");
          });
          resolve();
        } else if (delta.state.current === "interrupted") {
          settled = true;
          clearTimeout(guard);
          chrome.downloads.onChanged.removeListener(listener);
          reject(new Error("下载被中断：" + (delta.error?.current || "未知错误")));
        }
      };
      chrome.downloads.onChanged.addListener(listener);
    });
  });
}
