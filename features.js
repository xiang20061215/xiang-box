"use strict";
/* 扩展功能：远程下载/工具箱/剪贴板/相册/音乐/游戏房/模型。无外部资源。 */
const F$ = (id) => document.getElementById(id);
const FEAT_TABS = ["remote", "toolbox", "clip", "album", "music", "game", "ai", "vault", "status"];
let featCurrent = "transfer";
const featTimers = {};
function featSetStatus(id, msg, isError) {
  const el = F$(id); if (!el) return;
  el.textContent = msg || "";
  el.classList.toggle("error", !!isError);
}
function featEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
async function featGet(path) {
  const res = await fetch(path);
  let d = null; try { d = await res.json(); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const err = new Error((d && d.error) || ("请求失败（" + res.status + "）"));
    err.status = res.status; throw err;
  }
  return d;
}
function featAuthHint(statusId, e) {
  if (e && e.status === 401) {
    featSetStatus(statusId, "先去「网盘」页签登录一下，再回来用这个功能", true);
  } else {
    featSetStatus(statusId, (e && e.message) || "出错了", true);
  }
}
async function featCopy(text, statusId) {
  try {
    await navigator.clipboard.writeText(text);
    featSetStatus(statusId, "已复制：" + (text.length > 60 ? text.slice(0, 60) + "…" : text));
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand("copy"); ta.remove();
    featSetStatus(statusId, "已复制");
  }
}
window.featShowTab = function (which) {
  featCurrent = which;
  for (const name of FEAT_TABS) {
    const card = F$("feat-" + name);
    if (card) card.hidden = which !== name;
  }
  document.querySelectorAll(".tab[data-feat]").forEach((b) => {
    b.classList.toggle("active", b.dataset.feat === which);
  });
  for (const k of Object.keys(featTimers)) {
    if (k !== which) { clearInterval(featTimers[k]); delete featTimers[k]; }
  }
  if (which === "remote") remoteInit();
  else if (which === "toolbox") toolboxInit();
  else if (which === "clip") clipInit();
  else if (which === "album") albumInit();
  else if (which === "music") musicInit();
  else if (which === "game") gameInit();
  else if (which === "ai") aiInit();
  else if (which === "vault" && window.vaultInit) window.vaultInit();
  else if (which === "status" && window.statusInit) window.statusInit();
};
function featSwitch(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
  const btn = document.querySelector('.tab[data-feat="' + name + '"]');
  if (btn) btn.classList.add("active");
  F$("transferCard").hidden = true;
  const hc = F$("homeCard"); if (hc) hc.hidden = true;
  F$("driveCard").hidden = true;
  window.featShowTab(name);
  const pc = document.querySelector(".page-content");
  if (pc) pc.scrollTop = 0;
}

/* ---------- 远程下载 ---------- */
async function remoteLoad() {
  try {
    const d = await featGet("/api/remote/list");
    const box = F$("remoteList"); box.innerHTML = "";
    const items = (d.items || []).slice().reverse();
    if (!items.length) {
      box.innerHTML = '<p class="hint">还没有远程下载任务</p>';
    }
    for (const j of items) {
      const div = document.createElement("div"); div.className = "item";
      const pct = j.size > 0 ? Math.min(100, Math.floor(j.got / j.size * 100)) : null;
      const stateText = {
        downloading: "下载中" + (pct !== null ? " " + pct + "%" : "") +
          "（已下 " + fmtSize(j.got || 0) + (j.size ? " / " + fmtSize(j.size) : "") + "）",
        done: "已存进网盘「远程下载」· " + fmtSize(j.size || 0),
        failed: "失败：" + (j.error || ""),
        cancelled: "已取消",
      }[j.state] || j.state;
      div.innerHTML =
        '<div class="item-head"><span class="item-name">' +
        featEsc(j.name || j.url) + '</span></div>' +
        '<div class="item-meta">' + featEsc(stateText) + "</div>" +
        (j.state === "downloading"
          ? '<div class="bar"><div class="bar-fill" style="width:' + (pct || 5) + '%"></div></div>'
          : "");
      if (j.state === "downloading") {
        const btn = document.createElement("button");
        btn.className = "btn"; btn.type = "button"; btn.textContent = "取消下载";
        btn.addEventListener("click", async () => {
          try { await api("/api/remote/cancel", { id: j.id }); remoteLoad(); }
          catch (e) { featAuthHint("remoteStatus", e); }
        });
        div.appendChild(btn);
      }
      box.appendChild(div);
    }
    const active = items.some((j) => j.state === "downloading");
    if (active && featCurrent === "remote" && !featTimers.remote) {
      featTimers.remote = setInterval(remoteLoad, 2000);
    } else if (!active && featTimers.remote) {
      clearInterval(featTimers.remote); delete featTimers.remote;
    }
    if (d.has_curl === false && d.has_ssl === false) {
      featSetStatus("remoteStatus",
        "提醒：这台服务器没有 curl/SSL，https 链接可能下不了，http 可以", true);
    }
  } catch (e) { featAuthHint("remoteStatus", e); }
}
let remoteInited = false;
function remoteInit() {
  remoteLoad();
  if (remoteInited) return; remoteInited = true;
  F$("remoteStartBtn").addEventListener("click", async () => {
    const url = F$("remoteUrl").value.trim();
    if (!url) { featSetStatus("remoteStatus", "先贴下载链接", true); return; }
    featSetStatus("remoteStatus", "正在提交…");
    try {
      await api("/api/remote/start", { url });
      F$("remoteUrl").value = "";
      featSetStatus("remoteStatus", "开始下载了，下好会出现在网盘「远程下载」文件夹");
      remoteLoad();
    } catch (e) { featAuthHint("remoteStatus", e); }
  });
  F$("remoteClearBtn").addEventListener("click", async () => {
    try { await api("/api/remote/cancel", { clear: 1 }); remoteLoad(); }
    catch (e) { featAuthHint("remoteStatus", e); }
  });
}

/* ---------- 工具箱 ---------- */
let toolboxInited = false;
function toolboxInit() {
  shortLoad();
  if (toolboxInited) return; toolboxInited = true;
  F$("qrBtn").addEventListener("click", () => {
    const text = F$("qrText").value.trim();
    const out = F$("qrOut"); out.innerHTML = "";
    if (!text) { out.innerHTML = '<p class="status error">先输入文字或链接</p>'; return; }
    try {
      const qr = qrMatrix(text);
      const scale = Math.max(4, Math.floor(320 / qr.size));
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = (qr.size + 8) * scale;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#0f172a";
      for (let y = 0; y < qr.size; y++) {
        for (let x = 0; x < qr.size; x++) {
          if (qr.modules[y][x]) {
            ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
          }
        }
      }
      out.appendChild(canvas);
      const btn = document.createElement("button");
      btn.className = "btn"; btn.type = "button"; btn.textContent = "下载二维码图片";
      btn.addEventListener("click", () => {
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = "qrcode.png"; a.click();
      });
      out.appendChild(document.createElement("br"));
      out.appendChild(btn);
    } catch (e) {
      out.innerHTML = '<p class="status error">' + featEsc(e.message) + "</p>";
    }
  });
  F$("imgBtn").addEventListener("click", async () => {
    const file = F$("imgFile").files[0];
    if (!file) { featSetStatus("imgStatus", "先选一张图片", true); return; }
    try {
      const bmp = await createImageBitmap(file);
      let w = bmp.width, h = bmp.height;
      const maxSide = parseInt(F$("imgMaxSide").value, 10);
      if (maxSide > 0 && Math.max(w, h) > maxSide) {
        const r = maxSide / Math.max(w, h);
        w = Math.round(w * r); h = Math.round(h * r);
      }
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (F$("imgFormat").value === "image/jpeg") {
        ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
      }
      ctx.drawImage(bmp, 0, 0, w, h);
      const quality = parseInt(F$("imgQuality").value, 10) / 100;
      canvas.toBlob((blob) => {
        if (!blob) { featSetStatus("imgStatus", "这个浏览器不支持该格式，换 JPG 试试", true); return; }
        const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[blob.type] || "img";
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = file.name.replace(/\.[^.]+$/, "") + "-处理后." + ext;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        featSetStatus("imgStatus",
          "好了：" + fmtSize(file.size) + " → " + fmtSize(blob.size) +
          "（" + w + "×" + h + "）");
      }, F$("imgFormat").value, quality);
    } catch (e) { featSetStatus("imgStatus", "处理失败：" + e.message, true); }
  });
  F$("pdfMakeBtn").addEventListener("click", async () => {
    const files = Array.from(F$("pdfImgs").files || []);
    if (!files.length) { featSetStatus("pdfStatus", "先选图片（可多选）", true); return; }
    try {
      featSetStatus("pdfStatus", "正在合成…");
      const blob = await imagesToPdf(files);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "图片合成.pdf"; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      featSetStatus("pdfStatus", "好了，共 " + files.length + " 页，" + fmtSize(blob.size));
    } catch (e) { featSetStatus("pdfStatus", "合成失败：" + e.message, true); }
  });
  F$("pdfInfoBtn").addEventListener("click", async () => {
    const file = F$("pdfFile").files[0];
    if (!file) { featSetStatus("pdfStatus", "先选一个 PDF", true); return; }
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const head = new TextDecoder("latin1").decode(buf.slice(0, 1024));
      if (!head.startsWith("%PDF-")) throw new Error("这不是 PDF 文件");
      const text = new TextDecoder("latin1").decode(buf);
      const pages = (text.match(/\/Type\s*\/Page[^s]/g) || []).length;
      featSetStatus("pdfStatus",
        file.name + "：" + fmtSize(file.size) + "，约 " + (pages || "?") +
        " 页（加密/压缩过的 PDF 页数可能数不准）");
    } catch (e) { featSetStatus("pdfStatus", e.message, true); }
  });
  F$("burnBtn").addEventListener("click", async () => {
    const text = F$("burnText").value.trim();
    if (!text) { featSetStatus("burnStatus", "先输入文字", true); return; }
    try {
      const d = await api("/api/tool/text-create", {
        text, expiry_hours: parseInt(F$("burnExpiry").value, 10),
        burn: F$("burnOnce").checked ? 1 : 0,
      });
      const link = location.origin + d.url;
      F$("burnText").value = "";
      featSetStatus("burnStatus", "链接生成好了（已复制）：" + link);
      featCopy(link, "burnStatus");
    } catch (e) { featAuthHint("burnStatus", e); }
  });
  F$("shortBtn").addEventListener("click", async () => {
    const url = F$("shortUrl").value.trim();
    if (!url) { featSetStatus("shortStatus", "先贴长链接", true); return; }
    try {
      const d = await api("/api/tool/link-create", {
        url, expiry_days: parseInt(F$("shortExpiry").value, 10),
      });
      const link = location.origin + d.url;
      F$("shortUrl").value = "";
      featSetStatus("shortStatus", "短链接（已复制）：" + link);
      featCopy(link, "shortStatus");
      shortLoad();
    } catch (e) { featAuthHint("shortStatus", e); }
  });
}
async function shortLoad() {
  try {
    const d = await featGet("/api/tool/link-list");
    const box = F$("shortList"); box.innerHTML = "";
    for (const l of (d.items || []).slice().reverse()) {
      const div = document.createElement("div"); div.className = "item";
      div.innerHTML = '<div class="item-head"><span class="item-name">' +
        featEsc(location.origin + "/s/" + l.code) + '</span>' +
        '<span class="item-size">' + (l.clicks || 0) + ' 次点击</span></div>' +
        '<div class="item-meta">' + featEsc(l.url) +
        (l.expires ? " · 到期 " + new Date(l.expires * 1000).toLocaleDateString() : " · 永久") +
        "</div>";
      const row = document.createElement("div"); row.className = "file-actions";
      const copyBtn = document.createElement("button");
      copyBtn.className = "btn"; copyBtn.type = "button"; copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () =>
        featCopy(location.origin + "/s/" + l.code, "shortStatus"));
      const delBtn = document.createElement("button");
      delBtn.className = "btn"; delBtn.type = "button"; delBtn.textContent = "删除";
      delBtn.addEventListener("click", async () => {
        try { await api("/api/tool/link-delete", { code: l.code }); shortLoad(); }
        catch (e) { featAuthHint("shortStatus", e); }
      });
      row.append(copyBtn, delBtn); div.appendChild(row);
      box.appendChild(div);
    }
  } catch (e) { /* 未登录时不刷屏，生成时再提示 */ }
}
/* 图片合成 PDF：每张图一页，JPEG 直嵌（canvas 转 JPEG 后 DCTDecode） */
async function imagesToPdf(files) {
  const pages = [];
  for (const file of files) {
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width; canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.9));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    pages.push({ w: bmp.width, h: bmp.height, bytes });
  }
  const enc = new TextEncoder();
  const chunks = []; let offset = 0;
  const offsets = [];
  const push = (data) => {
    const b = typeof data === "string" ? enc.encode(data) : data;
    chunks.push(b); offset += b.length;
  };
  push("%PDF-1.4\n");
  const totalObjs = 2 + pages.length * 3;
  const pageIds = pages.map((_, i) => 3 + i * 3);
  offsets[1] = offset;
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  offsets[2] = offset;
  push("2 0 obj\n<< /Type /Pages /Kids [" +
    pageIds.map((id) => id + " 0 R").join(" ") +
    "] /Count " + pages.length + " >>\nendobj\n");
  pages.forEach((pg, i) => {
    const pageId = 3 + i * 3, contentId = pageId + 1, imgId = pageId + 2;
    const scale = Math.min(595 / pg.w, 842 / pg.h, 1);
    const dw = Math.round(pg.w * scale), dh = Math.round(pg.h * scale);
    offsets[pageId] = offset;
    push(pageId + " 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] " +
      "/Contents " + contentId + " 0 R /Resources << /XObject << /Im" + i +
      " " + imgId + " 0 R >> >> >>\nendobj\n");
    const content = "q " + dw + " 0 0 " + dh + " " +
      Math.round((595 - dw) / 2) + " " + Math.round((842 - dh) / 2) +
      " cm /Im" + i + " Do Q";
    offsets[contentId] = offset;
    push(contentId + " 0 obj\n<< /Length " + content.length + " >>\nstream\n" +
      content + "\nendstream\nendobj\n");
    offsets[imgId] = offset;
    push(imgId + " 0 obj\n<< /Type /XObject /Subtype /Image /Width " + pg.w +
      " /Height " + pg.h + " /ColorSpace /DeviceRGB /BitsPerComponent 8 " +
      "/Filter /DCTDecode /Length " + pg.bytes.length + " >>\nstream\n");
    push(pg.bytes);
    push("\nendstream\nendobj\n");
  });
  const xrefAt = offset;
  let xref = "xref\n0 " + (totalObjs + 1) + "\n0000000000 65535 f \n";
  for (let i = 1; i <= totalObjs; i++) {
    xref += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
  }
  push(xref + "trailer\n<< /Size " + (totalObjs + 1) +
    " /Root 1 0 R >>\nstartxref\n" + xrefAt + "\n%%EOF");
  return new Blob(chunks, { type: "application/pdf" });
}

/* ---------- 剪贴板同步 ---------- */
async function clipLoad() {
  try {
    const d = await featGet("/api/clip/list");
    const box = F$("clipList"); box.innerHTML = "";
    if (!(d.items || []).length) {
      box.innerHTML = '<p class="hint">还没有同步过文字</p>';
    }
    for (const item of d.items || []) {
      const div = document.createElement("div");
      div.className = "item clip-item";
      div.title = "点一下复制";
      div.innerHTML = '<div class="msg-text">' + featEsc(item.text) + "</div>" +
        '<div class="item-meta">' + featEsc(item.device || "") + " · " +
        new Date(item.created * 1000).toLocaleString() + " · 点一下复制</div>";
      div.addEventListener("click", () => featCopy(item.text, "clipStatus"));
      const del = document.createElement("button");
      del.className = "btn"; del.type = "button"; del.textContent = "删除";
      del.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        try { await api("/api/clip/delete", { id: item.id }); clipLoad(); }
        catch (e) { featAuthHint("clipStatus", e); }
      });
      div.appendChild(del);
      box.appendChild(div);
    }
  } catch (e) { featAuthHint("clipStatus", e); }
}
let clipInited = false;
function clipInit() {
  clipLoad();
  if (!featTimers.clip) featTimers.clip = setInterval(clipLoad, 5000);
  if (clipInited) return; clipInited = true;
  F$("clipAddBtn").addEventListener("click", async () => {
    const text = F$("clipText").value.trim();
    if (!text) { featSetStatus("clipStatus", "先贴文字", true); return; }
    try {
      await api("/api/clip/add", {
        text, device: /android|iphone|ipad/i.test(navigator.userAgent) ? "手机" : "电脑",
      });
      F$("clipText").value = "";
      featSetStatus("clipStatus", "发好了，另一台打开剪贴板就能复制");
      clipLoad();
    } catch (e) { featAuthHint("clipStatus", e); }
  });
  F$("clipPasteBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { F$("clipText").value = text; featSetStatus("clipStatus", "读到了，点发送"); }
      else featSetStatus("clipStatus", "剪贴板是空的", true);
    } catch (e) {
      featSetStatus("clipStatus", "浏览器不让直接读剪贴板，长按输入框手动粘贴", true);
    }
  });
  F$("clipClearBtn").addEventListener("click", async () => {
    if (!confirm("清空全部剪贴板记录？")) return;
    try { await api("/api/clip/delete", { clear: 1 }); clipLoad(); }
    catch (e) { featAuthHint("clipStatus", e); }
  });
}

/* ---------- 相册 / 音乐（复用网盘数据） ---------- */
async function featDriveData() {
  const d = await featGet("/api/drive/list");
  drive.files = d.files || []; drive.folders = d.folders || [];
  return d;
}
async function featEnsureFolder(name) {
  const d = await featDriveData();
  const found = (d.folders || []).find(
    (f) => f.name === name && !(f.parent || ""));
  if (found) return found.id;
  const created = await api("/api/drive/folder-create", { name, parent: "" });
  return created.id;
}
const IMG_RE = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;
const AUDIO_RE = /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i;
let albumPhotos = [], albumAll = [], albumFavOnly = false, albumMonth = "";
const albumFavs = () => { try { return new Set(JSON.parse(localStorage.getItem("albumFavs") || "[]")); } catch (e) { return new Set(); } };
async function albumLoad() {
  try {
    const d = await featDriveData();
    albumAll = (d.files || []).filter((f) => IMG_RE.test(f.name))
      .sort((a, b) => b.created - a.created);
    const q = (F$("albumSearch") && F$("albumSearch").value || "").trim().toLowerCase();
    const favs = albumFavs();
    albumPhotos = albumAll.filter((f) =>
      (!q || f.name.toLowerCase().includes(q)) &&
      (!albumFavOnly || favs.has(f.id)) &&
      (!albumMonth || (new Date(f.created * 1000).getFullYear() + "-" + (new Date(f.created * 1000).getMonth() + 1)) === albumMonth));
    const chips = F$("albumChips");
    if (chips) {
      const months = [...new Set(albumAll.map((f) => { const dt = new Date(f.created * 1000); return dt.getFullYear() + "-" + (dt.getMonth() + 1); }))];
      chips.innerHTML = "";
      const mk = (label, val) => { const b = document.createElement("button"); b.type = "button";
        b.className = "album-chip" + (albumMonth === val ? " active" : ""); b.textContent = label;
        b.addEventListener("click", () => { albumMonth = val; albumLoad(); }); chips.appendChild(b); };
      mk("全部月份", "");
      months.forEach((m) => mk(m.replace("-", " 年 ") + " 月", m));
    }
    const box = F$("albumGrid"); box.innerHTML = "";
    if (!albumPhotos.length) {
      box.innerHTML = '<p class="hint">' + (albumAll.length ? "没有符合的照片" : "网盘里还没有图片，上传几张照片吧") + '</p>';
      return;
    }
    let lastMonth = "";
    let grid = null;
    albumPhotos.forEach((f, idx) => {
      const dt = new Date(f.created * 1000);
      const month = dt.getFullYear() + " 年 " + (dt.getMonth() + 1) + " 月";
      if (month !== lastMonth) {
        lastMonth = month;
        const h = document.createElement("h3");
        h.className = "album-month"; h.textContent = month;
        box.appendChild(h);
        grid = document.createElement("div");
        grid.className = "album-grid";
        box.appendChild(grid);
      }
      const wrap = document.createElement("div"); wrap.className = "album-cell";
      const img = document.createElement("img");
      img.loading = "lazy"; img.alt = f.name;
      img.src = "/api/drive/thumb?id=" + encodeURIComponent(f.id);
      img.addEventListener("click", () => albumLightbox(idx));
      const star = document.createElement("button"); star.type = "button";
      star.className = "album-star" + (albumFavs().has(f.id) ? " on" : "");
      star.textContent = "★"; star.setAttribute("aria-label", "收藏");
      star.addEventListener("click", () => {
        const favs = albumFavs();
        if (favs.has(f.id)) favs.delete(f.id); else favs.add(f.id);
        localStorage.setItem("albumFavs", JSON.stringify([...favs]));
        albumLoad();
      });
      wrap.appendChild(img); wrap.appendChild(star);
      grid.appendChild(wrap);
    });
  } catch (e) { featAuthHint("albumStatus", e); }
}
function albumLightbox(idx) {
  const old = document.querySelector(".lightbox");
  if (old) old.remove();
  const f = albumPhotos[idx]; if (!f) return;
  const box = document.createElement("div"); box.className = "lightbox";
  box.innerHTML = '<img alt="">' +
    '<div style="color:#e2f3ff;word-break:break-all;text-align:center">' +
    featEsc(f.name) + "（" + (idx + 1) + "/" + albumPhotos.length + "）</div>" +
    '<div class="feat-row">' +
    '<button class="btn" data-act="prev" type="button">上一张</button>' +
    '<button class="btn" data-act="next" type="button">下一张</button>' +
    '<a class="btn" href="/api/drive/download?id=' + encodeURIComponent(f.id) +
    '">下载原图</a>' +
    '<button class="btn" data-act="close" type="button">关闭</button></div>';
  box.querySelector("img").src = "/api/drive/preview?id=" + encodeURIComponent(f.id);
  box.addEventListener("click", (ev) => {
    const act = ev.target.dataset && ev.target.dataset.act;
    if (act === "close" || ev.target === box) box.remove();
    else if (act === "prev") albumLightbox((idx - 1 + albumPhotos.length) % albumPhotos.length);
    else if (act === "next") albumLightbox((idx + 1) % albumPhotos.length);
  });
  document.body.appendChild(box);
}
let albumInited = false;
function albumInit() {
  albumLoad();
  if (albumInited) return; albumInited = true;
  let albumSearchTimer = null;
  F$("albumSearch").addEventListener("input", () => { clearTimeout(albumSearchTimer); albumSearchTimer = setTimeout(albumLoad, 250); });
  F$("albumFavBtn").addEventListener("click", (ev) => {
    albumFavOnly = !albumFavOnly;
    ev.target.classList.toggle("primary", albumFavOnly);
    albumLoad();
  });
  F$("albumPlayBtn").addEventListener("click", () => {
    if (!albumPhotos.length) { featSetStatus("albumStatus", "没有照片可播", true); return; }
    let i = 0; albumLightbox(0);
    const timer = setInterval(() => {
      if (!document.querySelector(".lightbox")) { clearInterval(timer); return; }
      i = (i + 1) % albumPhotos.length; albumLightbox(i);
    }, 3000);
  });
  F$("albumUploadBtn").addEventListener("click", async () => {
    const files = Array.from(F$("albumInput").files || []);
    if (!files.length) { featSetStatus("albumStatus", "先选照片", true); return; }
    try {
      const folderId = await featEnsureFolder("相册");
      const existing = new Set(drive.files.map((f) => f.name + "|" + f.size));
      let skipped = 0;
      for (const file of files) {
        if (existing.has(file.name + "|" + file.size)) { skipped++; continue; }
        featSetStatus("albumStatus", "正在上传 " + file.name + "…（进度看网盘页签）");
        await driveUploadFile(file, null, folderId);
      }
      F$("albumInput").value = "";
      featSetStatus("albumStatus",
        "上传好了" + (skipped ? "，跳过 " + skipped + " 张重复的" : ""));
      albumLoad();
    } catch (e) { featAuthHint("albumStatus", e); }
  });
}

let musicTracks = [], musicAll = [], musicIndex = -1, musicShuffle = false, musicRepeat = false, musicSleepTimer = null;
const musicFavs = () => { try { return new Set(JSON.parse(localStorage.getItem("musicFavs") || "[]")); } catch (e) { return new Set(); } };
const musicRecent = () => { try { return JSON.parse(localStorage.getItem("musicRecent") || "[]"); } catch (e) { return []; } };
async function musicLoad() {
  try {
    const d = await featDriveData();
    const musicFolder = (d.folders || []).find(
      (f) => f.name === "音乐" && !(f.parent || ""));
    musicAll = (d.files || []).filter((f) => AUDIO_RE.test(f.name))
      .sort((a, b) => {
        const am = musicFolder && a.folder === musicFolder.id ? 0 : 1;
        const bm = musicFolder && b.folder === musicFolder.id ? 0 : 1;
        return am - bm || a.name.localeCompare(b.name);
      });
    const q = (F$("musicSearch") && F$("musicSearch").value || "").trim().toLowerCase();
    const filter = F$("musicFilter") ? F$("musicFilter").value : "all";
    const favs = musicFavs(), recent = musicRecent();
    musicTracks = musicAll.filter((f) =>
      (!q || f.name.toLowerCase().includes(q)) &&
      (filter !== "fav" || favs.has(f.id)) &&
      (filter !== "recent" || recent.includes(f.id)));
    if (filter === "recent") musicTracks.sort((a, b) => recent.indexOf(a.id) - recent.indexOf(b.id));
    const box = F$("musicList"); box.innerHTML = "";
    if (!musicTracks.length) {
      box.innerHTML = '<p class="hint">网盘里还没有音频，上传几首歌吧</p>';
      return;
    }
    musicTracks.forEach((f, idx) => {
      const div = document.createElement("div");
      div.className = "item music-item" + (idx === musicIndex ? " playing" : "");
      div.innerHTML = '<div class="item-head"><span class="item-name">' +
        featEsc(f.name) + '</span><button type="button" class="music-star' +
        (musicFavs().has(f.id) ? " on" : "") + '" aria-label="收藏">★</button><span class="item-size">' +
        fmtSize(f.size) + "</span></div>";
      div.querySelector(".music-star").addEventListener("click", (ev) => {
        ev.stopPropagation();
        const favs = musicFavs();
        if (favs.has(f.id)) favs.delete(f.id); else favs.add(f.id);
        localStorage.setItem("musicFavs", JSON.stringify([...favs]));
        musicLoad();
      });
      div.addEventListener("click", () => musicPlay(idx));
      box.appendChild(div);
    });
  } catch (e) { featAuthHint("musicStatus", e); }
}
function musicPlay(idx) {
  const f = musicTracks[idx]; if (!f) return;
  musicIndex = idx;
  const recent = [f.id, ...musicRecent().filter((x) => x !== f.id)].slice(0, 30);
  localStorage.setItem("musicRecent", JSON.stringify(recent));
  const audio = F$("musicAudio");
  audio.src = "/api/drive/preview?id=" + encodeURIComponent(f.id);
  F$("musicNow").textContent = f.name;
  audio.play().catch(() => featSetStatus("musicStatus", "点播放器上的播放键开始", false));
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: f.name });
      navigator.mediaSession.setActionHandler("nexttrack", () => musicStep(1));
      navigator.mediaSession.setActionHandler("previoustrack", () => musicStep(-1));
    } catch (e) { /* ignore */ }
  }
  document.querySelectorAll(".music-item").forEach((el, i) =>
    el.classList.toggle("playing", i === idx));
}
function musicStep(dir) {
  if (!musicTracks.length) return;
  let next;
  if (musicShuffle && musicTracks.length > 1) {
    do { next = Math.floor(Math.random() * musicTracks.length); }
    while (next === musicIndex);
  } else {
    next = (musicIndex + dir + musicTracks.length) % musicTracks.length;
  }
  musicPlay(next);
}
let musicInited = false;
function musicInit() {
  musicLoad();
  if (musicInited) return; musicInited = true;
  F$("musicAudio").addEventListener("ended", () => {
    if (musicRepeat) { F$("musicAudio").currentTime = 0; F$("musicAudio").play(); }
    else musicStep(1);
  });
  let musicSearchTimer = null;
  F$("musicSearch").addEventListener("input", () => { clearTimeout(musicSearchTimer); musicSearchTimer = setTimeout(musicLoad, 250); });
  F$("musicFilter").addEventListener("change", () => musicLoad());
  F$("musicSleep").addEventListener("change", (ev) => {
    clearTimeout(musicSleepTimer);
    const mins = parseInt(ev.target.value, 10);
    if (mins > 0) {
      featSetStatus("musicStatus", mins + " 分钟后自动停");
      musicSleepTimer = setTimeout(() => {
        F$("musicAudio").pause();
        featSetStatus("musicStatus", "睡眠定时到，已停");
        ev.target.value = "0";
      }, mins * 60000);
    }
  });
  F$("musicQueueBtn").addEventListener("click", () => {
    const box = F$("musicQueue");
    box.hidden = !box.hidden;
    if (box.hidden) return;
    box.innerHTML = "";
    if (!musicTracks.length) { box.innerHTML = '<p class="hint">队列是空的</p>'; return; }
    musicTracks.forEach((f, idx) => {
      const div = document.createElement("div");
      div.className = "item music-item" + (idx === musicIndex ? " playing" : "");
      div.innerHTML = '<div class="item-head"><span class="item-name">' +
        (idx + 1) + ". " + featEsc(f.name) + "</span></div>";
      div.addEventListener("click", () => musicPlay(idx));
      box.appendChild(div);
    });
  });
  F$("musicPrevBtn").addEventListener("click", () => musicStep(-1));
  F$("musicNextBtn").addEventListener("click", () => musicStep(1));
  F$("musicShuffleBtn").addEventListener("click", (ev) => {
    musicShuffle = !musicShuffle;
    ev.target.textContent = "随机：" + (musicShuffle ? "开" : "关");
  });
  F$("musicRepeatBtn").addEventListener("click", (ev) => {
    musicRepeat = !musicRepeat;
    ev.target.textContent = "循环：" + (musicRepeat ? "开" : "关");
  });
  F$("musicUploadBtn").addEventListener("click", async () => {
    const files = Array.from(F$("musicInput").files || []);
    if (!files.length) { featSetStatus("musicStatus", "先选音乐文件", true); return; }
    try {
      const folderId = await featEnsureFolder("音乐");
      for (const file of files) {
        featSetStatus("musicStatus", "正在上传 " + file.name + "…（进度看网盘页签）");
        await driveUploadFile(file, null, folderId);
      }
      F$("musicInput").value = "";
      featSetStatus("musicStatus", "上传好了");
      musicLoad();
    } catch (e) { featAuthHint("musicStatus", e); }
  });
}

/* ---------- 游戏房 ---------- */
const game = { code: "", playerId: "", state: null, drawing: false, points: [] };
function gameRender(g) {
  game.state = g;
  F$("gameRoom").hidden = false;
  F$("gameRoomCode").textContent = "房间 " + g.code;
  F$("gameWordHint").textContent =
    g.state === "drawing"
      ? (g.is_drawer ? "你来画：" + g.word : "猜猜画的是什么（" + g.word_hint + "）")
      : "等房主点「开始一轮」（至少 2 人）";
  const players = F$("gamePlayers"); players.innerHTML = "";
  for (const p of g.players || []) {
    const span = document.createElement("span");
    span.className = "badge" + (p.drawer && g.state === "drawing" ? " drawer" : "");
    span.textContent = p.name + " · " + p.score + " 分" +
      (p.drawer && g.state === "drawing" ? "（画手）" : "");
    players.appendChild(span);
  }
  const canvas = F$("gameCanvas");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  for (const stroke of g.strokes || []) {
    const pts = stroke.points || [];
    if (pts.length < 2) continue;
    ctx.strokeStyle = stroke.color || "#1e293b";
    ctx.lineWidth = stroke.width || 4;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * canvas.width, pts[0][1] * canvas.height);
    for (const pt of pts.slice(1)) ctx.lineTo(pt[0] * canvas.width, pt[1] * canvas.height);
    ctx.stroke();
  }
  const chat = F$("gameChat"); chat.innerHTML = "";
  for (const msg of (g.chat || []).slice(-30)) {
    const div = document.createElement("div");
    if (msg.correct) div.className = "correct";
    div.textContent = msg.name + "：" + msg.text;
    chat.appendChild(div);
  }
  chat.scrollTop = chat.scrollHeight;
  if (g.wheel && g.wheel.result) {
    F$("wheelResult").textContent =
      "转盘结果：" + g.wheel.result + (g.wheel.by ? "（" + g.wheel.by + " 转的）" : "");
  }
  const voteBox = F$("voteBox"); voteBox.innerHTML = "";
  if (g.vote && g.vote.title) {
    const title = document.createElement("p");
    title.className = "status"; title.textContent = "投票：" + g.vote.title;
    voteBox.appendChild(title);
    const counts = (g.vote.options || []).map(() => 0);
    for (const pid of Object.keys(g.vote.votes || {})) {
      const idx = g.vote.votes[pid];
      if (counts[idx] !== undefined) counts[idx]++;
    }
    const total = counts.reduce((a, b) => a + b, 0) || 1;
    (g.vote.options || []).forEach((opt, idx) => {
      const row = document.createElement("div"); row.className = "vote-opt";
      const btn = document.createElement("button");
      btn.className = "btn"; btn.type = "button";
      btn.textContent = opt + "（" + counts[idx] + " 票）";
      btn.addEventListener("click", () => gameAction({ action: "vote", index: idx }));
      const bar = document.createElement("div"); bar.className = "bar";
      bar.innerHTML = '<div class="bar-fill" style="width:' +
        Math.round(counts[idx] / total * 100) + '%"></div>';
      row.append(btn, bar);
      voteBox.appendChild(row);
    });
  }
}
async function gameAction(payload) {
  try {
    const d = await api("/api/game/action",
      Object.assign({ code: game.code, player_id: game.playerId }, payload));
    gameRender(d.game);
  } catch (e) { featSetStatus("gameStatus", e.message, true); }
}
async function gamePoll() {
  if (!game.code) return;
  try {
    const d = await featGet("/api/game/state?code=" + encodeURIComponent(game.code) +
      "&player_id=" + encodeURIComponent(game.playerId));
    if (!game.drawing) gameRender(d.game);
  } catch (e) { featSetStatus("gameStatus", e.message, true); }
}
async function gameJoinRoom(code) {
  const name = F$("gameName").value.trim() ||
    localStorage.getItem("xiangbox-game-name") || "朋友";
  localStorage.setItem("xiangbox-game-name", name);
  const savedPid = localStorage.getItem("xiangbox-game-pid-" + code) || "";
  const d = await api("/api/game/join",
    { code, name, player_id: savedPid });
  game.code = code; game.playerId = d.player_id;
  localStorage.setItem("xiangbox-game-pid-" + code, d.player_id);
  gameRender(d.game);
  featSetStatus("gameStatus", "进房间了，把链接发给朋友一起玩");
  if (!featTimers.game) featTimers.game = setInterval(gamePoll, 1500);
}
let gameInited = false;
function gameInit() {
  if (game.code && !featTimers.game) {
    featTimers.game = setInterval(gamePoll, 1500);
  }
  if (gameInited) return; gameInited = true;
  F$("gameName").value = localStorage.getItem("xiangbox-game-name") || "";
  F$("gameCreateBtn").addEventListener("click", async () => {
    try {
      const name = F$("gameName").value.trim() || "房主";
      localStorage.setItem("xiangbox-game-name", name);
      const d = await api("/api/game/create", { name });
      game.code = d.code; game.playerId = d.player_id;
      localStorage.setItem("xiangbox-game-pid-" + d.code, d.player_id);
      gameRender(d.game);
      featSetStatus("gameStatus",
        "房间建好了，链接已复制：" + location.origin + d.url);
      featCopy(location.origin + d.url, "gameStatus");
      if (!featTimers.game) featTimers.game = setInterval(gamePoll, 1500);
    } catch (e) { featSetStatus("gameStatus", e.message, true); }
  });
  F$("gameJoinBtn").addEventListener("click", async () => {
    const code = F$("gameCode").value.trim().toLowerCase();
    if (!/^[a-z0-9]{6}$/.test(code)) {
      featSetStatus("gameStatus", "房间号是 6 位字母数字", true); return;
    }
    try { await gameJoinRoom(code); }
    catch (e) { featSetStatus("gameStatus", e.message, true); }
  });
  F$("gameCopyLinkBtn").addEventListener("click", () =>
    featCopy(location.origin + "/game/" + game.code, "gameStatus"));
  F$("gameStartBtn").addEventListener("click", () =>
    gameAction({ action: "start" }));
  F$("gameClearBtn").addEventListener("click", () =>
    gameAction({ action: "clear" }));
  const doGuess = () => {
    const text = F$("gameGuess").value.trim();
    if (!text) return;
    F$("gameGuess").value = "";
    gameAction({ action: "guess", text });
  };
  F$("gameGuessBtn").addEventListener("click", doGuess);
  F$("gameGuess").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") doGuess();
  });
  F$("wheelBtn").addEventListener("click", () => {
    const options = F$("wheelOptions").value.trim().split(/\s+/).filter(Boolean);
    if (options.length < 2) {
      featSetStatus("gameStatus", "转盘至少写 2 个选项，空格分开", true); return;
    }
    gameAction({ action: "wheel", options });
  });
  F$("voteCreateBtn").addEventListener("click", () => {
    const title = F$("voteTitle").value.trim();
    const options = F$("voteOptions").value.trim().split(/\s+/).filter(Boolean);
    if (!title || options.length < 2) {
      featSetStatus("gameStatus", "投票要题目 + 至少 2 个选项", true); return;
    }
    gameAction({ action: "vote-create", title, options });
  });
  const canvas = F$("gameCanvas");
  const pos = (ev) => {
    const rect = canvas.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height)),
    ];
  };
  canvas.addEventListener("pointerdown", (ev) => {
    if (!game.state || !game.state.is_drawer || game.state.state !== "drawing") {
      featSetStatus("gameStatus", "只有画手能画，开始一轮后轮到你再画", true);
      return;
    }
    game.drawing = true; game.points = [pos(ev)];
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!game.drawing) return;
    const pt = pos(ev);
    const last = game.points[game.points.length - 1];
    game.points.push(pt);
    const ctx = canvas.getContext("2d");
    ctx.strokeStyle = F$("gameColor").value;
    ctx.lineWidth = 4; ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(last[0] * canvas.width, last[1] * canvas.height);
    ctx.lineTo(pt[0] * canvas.width, pt[1] * canvas.height);
    ctx.stroke();
    if (game.points.length >= 120) {
      const pts = game.points; game.points = [pt];
      gameAction({ action: "stroke", points: pts, color: F$("gameColor").value, width: 4 });
    }
  });
  const endStroke = () => {
    if (!game.drawing) return;
    game.drawing = false;
    if (game.points.length > 1) {
      gameAction({
        action: "stroke", points: game.points,
        color: F$("gameColor").value, width: 4,
      });
    }
    game.points = [];
  };
  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);
}

/* ---------- AI 模型 ---------- */
const AI_MODELS = {
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  gemini: ["gemini-3.5-flash-lite", "自定义"],
};
let aiHistory = [];
try { aiHistory = JSON.parse(localStorage.getItem("xiangbox-ai-history") || "[]"); }
catch (e) { aiHistory = []; }
function aiRenderModels() {
  const provider = F$("aiProvider").value;
  const sel = F$("aiModel"); sel.innerHTML = "";
  for (const m of AI_MODELS[provider]) {
    const opt = document.createElement("option");
    opt.value = m; opt.textContent = m; sel.appendChild(opt);
  }
  F$("aiModelCustom").hidden = sel.value !== "自定义";
}
function aiModelName() {
  const sel = F$("aiModel").value;
  return sel === "自定义" ? F$("aiModelCustom").value.trim() : sel;
}
function aiRenderText(text) {
  // markdown-lite：代码块 + 行内代码 + 粗体，其余转义
  const parts = String(text).split(/```(\w*)\n?/);
  let html = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) continue; // 语言标记
    const seg = parts[i];
    const isCode = i % 4 === 2;
    if (isCode) {
      html += "<pre><code>" + featEsc(seg.replace(/\n$/, "")) + "</code></pre>";
    } else {
      html += featEsc(seg)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\n/g, "<br>");
    }
  }
  return html;
}
function aiRenderChat() {
  const box = F$("aiChat"); box.innerHTML = "";
  if (!aiHistory.length) {
    box.innerHTML = '<p class="hint ai-empty">还没聊过。先在「设置」里贴好 key，然后在下面问点什么，比如「帮我写个 Python 冒泡排序」。</p>';
  }
  for (const msg of aiHistory) {
    const div = document.createElement("div");
    div.className = "ai-msg" + (msg.role === "user" ? " user" : "");
    div.innerHTML = '<div class="ai-role">' +
      (msg.role === "user" ? "你" : featEsc(msg.model || "模型")) + "</div>" +
      aiRenderText(msg.content) +
      (msg.usage ? '<div class="ai-usage">' + featEsc(msg.usage) + "</div>" : "");
    const copy = document.createElement("button");
    copy.className = "btn"; copy.type = "button"; copy.textContent = "复制";
    copy.addEventListener("click", () => featCopy(msg.content, "aiStatus"));
    div.appendChild(document.createElement("br"));
    div.appendChild(copy);
    box.appendChild(div);
  }
  const pc = document.querySelector(".page-content");
  if (pc && !F$("feat-ai").hidden) requestAnimationFrame(() => { pc.scrollTop = pc.scrollHeight; });
}
function aiSaveHistory() {
  aiHistory = aiHistory.slice(-40);
  try { localStorage.setItem("xiangbox-ai-history", JSON.stringify(aiHistory)); }
  catch (e) { /* ignore */ }
}
async function aiLoadStatus() {
  try {
    const d = await featGet("/api/ai/status");
    const provider = F$("aiProvider").value;
    const masked = d[provider];
    featSetStatus("aiKeyStatus", masked
      ? "已保存 key：" + masked + "（只显示打码）"
      : "还没保存这个模型的 key，贴进来点保存");
    if (d.has_curl === false && d.has_ssl === false) {
      featSetStatus("aiKeyStatus",
        "提醒：这台服务器没有 curl/SSL，可能连不上模型 API", true);
    }
  } catch (e) { featAuthHint("aiKeyStatus", e); }
}
let aiInited = false;
function aiInit() {
  aiRenderModels();
  aiRenderChat();
  aiLoadStatus();
  if (aiInited) return; aiInited = true;
  F$("aiProvider").addEventListener("change", () => {
    aiRenderModels(); aiLoadStatus();
  });
  F$("aiModel").addEventListener("change", () => {
    F$("aiModelCustom").hidden = F$("aiModel").value !== "自定义";
  });
  F$("aiKeySaveBtn").addEventListener("click", async () => {
    const key = F$("aiKey").value.trim();
    if (!key) { featSetStatus("aiKeyStatus", "先贴 key", true); return; }
    try {
      await api("/api/ai/key", { provider: F$("aiProvider").value, key });
      F$("aiKey").value = "";
      featSetStatus("aiKeyStatus", "key 保存好了，之后页面上只显示打码");
      aiLoadStatus();
    } catch (e) { featAuthHint("aiKeyStatus", e); }
  });
  F$("aiKeyDeleteBtn").addEventListener("click", async () => {
    if (!confirm("删掉这个模型的 key？")) return;
    try {
      await api("/api/ai/key", { provider: F$("aiProvider").value, key: "" });
      featSetStatus("aiKeyStatus", "key 已删除");
      aiLoadStatus();
    } catch (e) { featAuthHint("aiKeyStatus", e); }
  });
  F$("aiBalanceBtn").addEventListener("click", async () => {
    try {
      const d = await featGet("/api/ai/balance");
      const infos = (d.balance && d.balance.balance_infos) || [];
      const text = infos.map((i) =>
        i.currency + " 总额 " + i.total_balance +
        "（赠送 " + i.granted_balance + " + 充值 " + i.topped_up_balance + "）"
      ).join("；");
      featSetStatus("aiStatus", "DeepSeek 余额：" + (text || JSON.stringify(d.balance)));
    } catch (e) { featAuthHint("aiStatus", e); }
  });
  F$("aiClearBtn").addEventListener("click", () => {
    aiHistory = []; aiSaveHistory(); aiRenderChat();
    featSetStatus("aiStatus", "对话已清空");
  });
  const send = async () => {
    const text = F$("aiInput").value.trim();
    if (!text) return;
    const model = aiModelName();
    if (!model) { featSetStatus("aiStatus", "填一下自定义模型名", true); return; }
    F$("aiInput").value = "";
    aiHistory.push({ role: "user", content: text });
    aiSaveHistory(); aiRenderChat();
    featSetStatus("aiStatus", model + " 思考中…");
    F$("aiSendBtn").disabled = true;
    try {
      const messages = aiHistory.slice(-20).map((m) => ({
        role: m.role, content: m.content,
      }));
      const d = await api("/api/ai/chat", {
        provider: F$("aiProvider").value, model, messages, max_tokens: 2000,
      });
      let usageText = "";
      if (d.usage) {
        if (d.usage.total_tokens !== undefined) {
          usageText = "用了 " + d.usage.total_tokens + " tokens";
        } else if (d.usage.totalTokenCount !== undefined) {
          usageText = "用了 " + d.usage.totalTokenCount + " tokens";
        }
      }
      aiHistory.push({
        role: "assistant", content: d.text, model, usage: usageText,
      });
      aiSaveHistory(); aiRenderChat();
      featSetStatus("aiStatus", "");
    } catch (e) {
      featAuthHint("aiStatus", e);
    } finally {
      F$("aiSendBtn").disabled = false;
    }
  };
  F$("aiSendBtn").addEventListener("click", send);
  F$("aiInput").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); send(); }
  });
}

/* ---------- 初始化 ---------- */
document.querySelectorAll(".tab[data-feat]").forEach((btn) => {
  btn.addEventListener("click", () => featSwitch(btn.dataset.feat));
});
(function featBoot() {
  const m = location.pathname.match(/^\/game\/([a-z0-9]{6})$/);
  if (m) {
    featSwitch("game");
    F$("gameCode").value = m[1];
    gameJoinRoom(m[1]).catch((e) =>
      featSetStatus("gameStatus", e.message, true));
  }
})();
/*
 * qr.js — 自包含 QR Code 编码器（无任何外部依赖，普通 script 引入即可）
 *
 * 规格：字节模式（Byte mode，UTF-8 编码）、纠错等级 M、自动选择版本 1~20
 *       （最大容量 666 字节 UTF-8），含 GF(256) Reed-Solomon 纠错、
 *       8 种掩码的惩罚分评估与选择、格式信息与版本信息（BCH）。
 *
 * 用法：var qr = qrMatrix("https://example.com");
 *       qr.size    -> 边长（模块数），等于 version * 4 + 17
 *       qr.modules -> 二维数组 modules[y][x]，值为 0（浅）或 1（深）
 *                     不含四周静区（quiet zone），绘制时请自行留 4 模块白边。
 *       输入超过容量时抛出 Error（中文信息）。
 *
 * 只向全局暴露 qrMatrix 一个名字，其余全部封在闭包内。
 */
(function (global) {
  'use strict';

  var MAX_VERSION = 20;

  // 纠错等级 M：每块纠错码字数 / 纠错块数（下标 = 版本 - 1，版本 1~20）
  var ECC_CODEWORDS_PER_BLOCK = [
    10, 16, 26, 18, 24, 16, 18, 22, 22, 26,
    30, 22, 22, 24, 24, 28, 28, 26, 26, 26
  ];
  var NUM_EC_BLOCKS = [
    1, 1, 1, 2, 2, 4, 4, 4, 5, 5,
    5, 8, 9, 9, 10, 10, 11, 13, 14, 16
  ];
  // 对齐图案中心坐标（下标 = 版本 - 1）
  var ALIGNMENT_CENTERS = [
    [],
    [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
    [6, 30, 54], [6, 32, 58], [6, 34, 62],
    [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
    [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86],
    [6, 34, 62, 90]
  ];

  /* ---------------- GF(256) 运算（本原多项式 0x11D） ---------------- */
  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function initGf() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  // Reed-Solomon 生成多项式（次数 = degree，根为 α^0 … α^(degree-1)）
  function rsComputeDivisor(degree) {
    var result = [];
    var i, j;
    for (i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    var root = 1;
    for (i = 0; i < degree; i++) {
      for (j = 0; j < result.length; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }

  // 对 data 计算 degree 个纠错码字
  function rsComputeRemainder(data, divisor) {
    var result = [];
    var i, j;
    for (i = 0; i < divisor.length; i++) result.push(0);
    for (i = 0; i < data.length; i++) {
      var factor = data[i] ^ result.shift();
      result.push(0);
      for (j = 0; j < result.length; j++) {
        result[j] ^= gfMul(divisor[j], factor);
      }
    }
    return result;
  }

  /* ---------------- 基础工具 ---------------- */

  // 手工 UTF-8 编码（不依赖 TextEncoder）；孤立代理项按 U+FFFD 处理
  function utf8Encode(text) {
    var bytes = [];
    for (var i = 0; i < text.length; i++) {
      var cp = text.charCodeAt(i);
      if (cp >= 0xD800 && cp <= 0xDBFF) {
        var next = (i + 1 < text.length) ? text.charCodeAt(i + 1) : 0;
        if (next >= 0xDC00 && next <= 0xDFFF) {
          cp = 0x10000 + ((cp - 0xD800) << 10) + (next - 0xDC00);
          i++;
        } else {
          cp = 0xFFFD;
        }
      } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
        cp = 0xFFFD;
      }
      if (cp < 0x80) {
        bytes.push(cp);
      } else if (cp < 0x800) {
        bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
      } else if (cp < 0x10000) {
        bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else {
        bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F),
                   0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      }
    }
    return bytes;
  }

  function getBit(x, i) {
    return ((x >>> i) & 1) !== 0;
  }

  // 该版本可放数据的总模块数（位），含余数位
  function numRawDataModules(version) {
    var result = (16 * version + 128) * version + 64;
    if (version >= 2) {
      var numAlign = Math.floor(version / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (version >= 7) result -= 36; // 版本信息占位
    }
    return result;
  }

  // 该版本的数据码字数（总码字 - 纠错码字）
  function numDataCodewords(version) {
    return Math.floor(numRawDataModules(version) / 8) -
      ECC_CODEWORDS_PER_BLOCK[version - 1] * NUM_EC_BLOCKS[version - 1];
  }

  /* ---------------- 数据码字组装 ---------------- */

  // 选最小可用版本；装不下返回 0
  function chooseVersion(dataLength) {
    for (var version = 1; version <= MAX_VERSION; version++) {
      var countBits = version <= 9 ? 8 : 16; // 字节模式字符计数位数
      var neededBits = 4 + countBits + dataLength * 8;
      if (neededBits <= numDataCodewords(version) * 8) return version;
    }
    return 0;
  }

  // 模式指示符 + 长度 + 数据 + 终止符 + 填充，得到数据码字数组
  function buildDataCodewords(dataBytes, version) {
    var capacityBits = numDataCodewords(version) * 8;
    var bits = [];
    function appendBits(value, length) {
      for (var i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    }
    appendBits(0x4, 4);                                   // 字节模式 0100
    appendBits(dataBytes.length, version <= 9 ? 8 : 16);  // 字节数
    for (var i = 0; i < dataBytes.length; i++) appendBits(dataBytes[i], 8);
    // 终止符（最多 4 位 0）
    var terminator = Math.min(4, capacityBits - bits.length);
    for (i = 0; i < terminator; i++) bits.push(0);
    // 补齐到整字节
    while (bits.length % 8 !== 0) bits.push(0);
    // 交替填充 0xEC / 0x11 直到装满
    for (var pad = 0xEC; bits.length < capacityBits; pad ^= 0xEC ^ 0x11) {
      appendBits(pad, 8);
    }
    var codewords = [];
    for (i = 0; i < bits.length; i += 8) {
      var byte = 0;
      for (var j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      codewords.push(byte);
    }
    return codewords;
  }

  // 分块、逐块算纠错码、交织数据与纠错码，返回最终码字流
  function addEccAndInterleave(dataCodewords, version) {
    var numBlocks = NUM_EC_BLOCKS[version - 1];
    var eccLen = ECC_CODEWORDS_PER_BLOCK[version - 1];
    var totalCodewords = Math.floor(numRawDataModules(version) / 8);
    var numLongBlocks = totalCodewords % numBlocks;
    var shortBlockDataLen = Math.floor(totalCodewords / numBlocks) - eccLen;
    var divisor = rsComputeDivisor(eccLen);

    var blocks = [];
    var k = 0;
    for (var i = 0; i < numBlocks; i++) {
      var dataLen = shortBlockDataLen + (i >= numBlocks - numLongBlocks ? 1 : 0);
      var blockData = dataCodewords.slice(k, k + dataLen);
      k += dataLen;
      var blockEcc = rsComputeRemainder(blockData, divisor);
      // 短块在数据交织时跳过一格，用 -1 占位（交织时跳过）
      if (dataLen === shortBlockDataLen) blockData.push(-1);
      blocks.push(blockData.concat(blockEcc));
    }

    var result = [];
    var maxLen = blocks[0].length;
    for (i = 0; i < blocks.length; i++) maxLen = Math.max(maxLen, blocks[i].length);
    for (i = 0; i < maxLen; i++) {
      for (var j = 0; j < blocks.length; j++) {
        if (i < blocks[j].length && blocks[j][i] !== -1) result.push(blocks[j][i]);
      }
    }
    return result;
  }

  /* ---------------- 矩阵绘制 ---------------- */

  function QrMatrixBuilder(version) {
    this.version = version;
    this.size = version * 4 + 17;
    this.modules = [];     // modules[y][x]，true = 深色
    this.isFunction = [];  // 功能模块标记（不放数据、不参与掩码）
    for (var y = 0; y < this.size; y++) {
      var row = [], frow = [];
      for (var x = 0; x < this.size; x++) { row.push(false); frow.push(false); }
      this.modules.push(row);
      this.isFunction.push(frow);
    }
  }

  QrMatrixBuilder.prototype.setFunction = function (x, y, dark) {
    if (0 <= x && x < this.size && 0 <= y && y < this.size) {
      this.modules[y][x] = !!dark;
      this.isFunction[y][x] = true;
    }
  };

  QrMatrixBuilder.prototype.drawFunctionPatterns = function () {
    var size = this.size;
    var i, x, y;
    // 时序图案
    for (i = 0; i < size; i++) {
      this.setFunction(6, i, i % 2 === 0);
      this.setFunction(i, 6, i % 2 === 0);
    }
    // 三个定位图案（含分隔区）
    this.drawFinderPattern(3, 3);
    this.drawFinderPattern(size - 4, 3);
    this.drawFinderPattern(3, size - 4);
    // 对齐图案（跳过与定位图案重叠的三个角）
    var centers = ALIGNMENT_CENTERS[this.version - 1];
    for (var a = 0; a < centers.length; a++) {
      for (var b = 0; b < centers.length; b++) {
        var skip = (a === 0 && b === 0) ||
                   (a === 0 && b === centers.length - 1) ||
                   (a === centers.length - 1 && b === 0);
        if (!skip) this.drawAlignmentPattern(centers[b], centers[a]);
      }
    }
    // 先用掩码 0 占位画格式信息（把位置标成功能模块），选定掩码后重画
    this.drawFormatBits(0);
    this.drawVersionBits();
  };

  QrMatrixBuilder.prototype.drawFinderPattern = function (cx, cy) {
    for (var dy = -4; dy <= 4; dy++) {
      for (var dx = -4; dx <= 4; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };

  QrMatrixBuilder.prototype.drawAlignmentPattern = function (cx, cy) {
    for (var dy = -2; dy <= 2; dy++) {
      for (var dx = -2; dx <= 2; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy));
        this.setFunction(cx + dx, cy + dy, dist !== 1);
      }
    }
  };

  // 格式信息：纠错等级 M 的指示位为 00，5 位数据 + 10 位 BCH，再异或掩码 0x5412
  QrMatrixBuilder.prototype.drawFormatBits = function (mask) {
    var data = mask; // (M 指示位 00 << 3) | mask
    var rem = data;
    for (var i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    var bits = ((data << 10) | rem) ^ 0x5412;
    var size = this.size;
    // 第一份（左上定位图案周围）
    for (i = 0; i <= 5; i++) this.setFunction(8, i, getBit(bits, i));
    this.setFunction(8, 7, getBit(bits, 6));
    this.setFunction(8, 8, getBit(bits, 7));
    this.setFunction(7, 8, getBit(bits, 8));
    for (i = 9; i < 15; i++) this.setFunction(14 - i, 8, getBit(bits, i));
    // 第二份（右上 + 左下拆分）与恒深模块
    for (i = 0; i < 8; i++) this.setFunction(size - 1 - i, 8, getBit(bits, i));
    for (i = 8; i < 15; i++) this.setFunction(8, size - 15 + i, getBit(bits, i));
    this.setFunction(8, size - 8, true);
  };

  // 版本信息（版本 >= 7）：6 位版本 + 12 位 BCH（生成多项式 0x1F25）
  QrMatrixBuilder.prototype.drawVersionBits = function () {
    if (this.version < 7) return;
    var rem = this.version;
    for (var i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    }
    var bits = (this.version << 12) | rem;
    for (i = 0; i < 18; i++) {
      var bit = getBit(bits, i);
      this.setFunction(this.size - 11 + (i % 3), Math.floor(i / 3), bit);
      this.setFunction(Math.floor(i / 3), this.size - 11 + (i % 3), bit);
    }
  };

  // 沿右下向上的之字形路径写入码字流（余数位补 0，同样参与掩码）
  QrMatrixBuilder.prototype.drawCodewords = function (data) {
    var size = this.size;
    var i = 0; // 位下标
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5; // 跳过垂直时序列
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? size - 1 - vert : vert;
          if (!this.isFunction[y][x]) {
            var bit = 0;
            if (i < data.length * 8) bit = (data[i >>> 3] >>> (7 - (i & 7))) & 1;
            this.modules[y][x] = bit === 1;
            i++;
          }
        }
      }
    }
  };

  function maskCondition(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: return (x * y) % 2 + (x * y) % 3 === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
      default: return false;
    }
  }

  QrMatrixBuilder.prototype.applyMask = function (mask) {
    for (var y = 0; y < this.size; y++) {
      for (var x = 0; x < this.size; x++) {
        if (!this.isFunction[y][x] && maskCondition(mask, x, y)) {
          this.modules[y][x] = !this.modules[y][x];
        }
      }
    }
  };

  /* ---------------- 掩码惩罚分评估（规范四条规则） ---------------- */

  QrMatrixBuilder.prototype.penaltyScore = function () {
    var size = this.size;
    var m = this.modules;
    var result = 0;
    var x, y, i;

    // 规则 1：行/列中长度 >= 5 的同色连续段
    function runPenalty(line) {
      var score = 0, runColor = line[0], runLen = 1;
      for (var k = 1; k < line.length; k++) {
        if (line[k] === runColor) {
          runLen++;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = line[k];
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
      return score;
    }
    for (y = 0; y < size; y++) result += runPenalty(m[y]);
    for (x = 0; x < size; x++) {
      var column = [];
      for (y = 0; y < size; y++) column.push(m[y][x]);
      result += runPenalty(column);
    }

    // 规则 2：2x2 同色块
    for (y = 0; y < size - 1; y++) {
      for (x = 0; x < size - 1; x++) {
        if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] &&
            m[y][x] === m[y + 1][x + 1]) {
          result += 3;
        }
      }
    }

    // 规则 3：1:1:3:1:1 图案且一侧有 4 模块浅色区
    function finderLikePenalty(line) {
      var score = 0;
      for (var k = 0; k + 11 <= line.length; k++) {
        var a = true, b = true;
        // 10111010000
        var patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
        // 00001011101
        var patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
        for (var t = 0; t < 11; t++) {
          var v = line[k + t] ? 1 : 0;
          if (v !== patA[t]) a = false;
          if (v !== patB[t]) b = false;
        }
        if (a || b) score += 40;
      }
      return score;
    }
    for (y = 0; y < size; y++) result += finderLikePenalty(m[y]);
    for (x = 0; x < size; x++) {
      var col2 = [];
      for (y = 0; y < size; y++) col2.push(m[y][x]);
      result += finderLikePenalty(col2);
    }

    // 规则 4：深色模块比例偏离 50% 的程度（每 5% 一档，10 分）
    var dark = 0;
    for (y = 0; y < size; y++) {
      for (x = 0; x < size; x++) if (m[y][x]) dark++;
    }
    var total = size * size;
    var k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
    result += k * 10;

    return result;
  };

  /* ---------------- 对外接口 ---------------- */

  function qrMatrix(text) {
    if (typeof text !== 'string') {
      throw new Error('二维码内容必须是字符串');
    }
    var dataBytes = utf8Encode(text);
    var version = chooseVersion(dataBytes.length);
    if (version === 0) {
      throw new Error('内容太长，无法生成二维码：最多支持 666 字节（UTF-8），' +
                      '当前为 ' + dataBytes.length + ' 字节，请删减后再试');
    }

    var dataCodewords = buildDataCodewords(dataBytes, version);
    var allCodewords = addEccAndInterleave(dataCodewords, version);

    var builder = new QrMatrixBuilder(version);
    builder.drawFunctionPatterns();
    builder.drawCodewords(allCodewords);

    // 逐个试 8 种掩码，取惩罚分最低者（格式信息随掩码重画）
    var bestMask = 0;
    var bestPenalty = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      builder.applyMask(mask);
      builder.drawFormatBits(mask);
      var penalty = builder.penaltyScore();
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestMask = mask;
      }
      builder.applyMask(mask); // 还原（掩码是异或操作，再施加一次即撤销）
    }
    builder.applyMask(bestMask);
    builder.drawFormatBits(bestMask);

    var modules = [];
    for (var y = 0; y < builder.size; y++) {
      var row = [];
      for (var x = 0; x < builder.size; x++) row.push(builder.modules[y][x] ? 1 : 0);
      modules.push(row);
    }
    return { size: builder.size, modules: modules };
  }

  global.qrMatrix = qrMatrix;
})(typeof globalThis !== 'undefined' ? globalThis : this);
