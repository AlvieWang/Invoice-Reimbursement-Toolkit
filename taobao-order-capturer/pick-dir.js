/* pick-dir.js — 独立标签页中选保存文件夹。
   为什么不在 popup 里选：showDirectoryPicker 弹出系统对话框后弹窗失焦即自动关闭，
   JS 上下文销毁、Promise 永远不返回；标签页不存在该问题。 */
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

const $ = (id) => document.getElementById(id);

// 回显当前状态；API 不可用时说明实际保存行为
if (typeof showDirectoryPicker !== "function") {
  $("cur").textContent = "浏览器下载目录（面板可填子文件夹）";
  $("btnPick").style.display = "none";
  $("status").innerHTML =
    '<span class="err">当前浏览器内核不支持「直接写入所选文件夹」（需 Chrome/Edge 86+）。</span><br>' +
    '已按<b>下载目录模式</b>工作：导出的 付款记录.zip / 付款记录.docx 直接保存到浏览器的下载目录' +
    '（在扩展面板里填了「子文件夹」则保存到 下载目录/子文件夹/），全程不弹对话框。<br>' +
    '<span class="hint">如需写入任意磁盘路径，请使用较新版本的 Chrome 或 Edge。本页可关闭。</span>';
} else {
  idbGet("dir")
    .then((h) => { if (h) $("cur").textContent = h.name; })
    .catch(() => {});
}

$("btnPick").onclick = async () => {
  try {
    if (typeof showDirectoryPicker !== "function") {
      $("status").innerHTML = '<span class="err">当前浏览器不支持文件夹选择（需 Chrome 86+）。</span>';
      return;
    }
    const dir = await showDirectoryPicker({ id: "tbcap", mode: "readwrite" });
    await idbSet("dir", dir);
    $("cur").textContent = dir.name;
    // 通知后台 service worker（句柄无法走 JSON 消息通道，走结构化克隆的 BroadcastChannel）
    const bc = new BroadcastChannel("tbcap_dir");
    bc.postMessage({ dir });
    bc.close();
    $("status").innerHTML =
      `<span class="ok">✅ 已设置保存文件夹：「${dir.name}」，导出文件将直接写入。</span> 现在可以关闭此标签页。`;
  } catch (e) {
    if (e.name !== "AbortError") {
      $("status").innerHTML = '<span class="err">选择失败：' + e.message + "</span>";
    }
  }
};
