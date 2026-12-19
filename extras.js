"use strict";
/* 全都要扩展：PDF 工具(pdf-lib) / 密码库(本地加密) / 状态监控。 */
const X$ = (id) => document.getElementById(id);
function xStatus(id, msg, err) {
  const el = X$(id); if (!el) return;
  el.textContent = msg || ""; el.classList.toggle("error", !!err);
}
function xEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function xDownload(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ================= PDF 工具 ================= */
let pdfLibPromise = null;
function loadPdfLib() {
  if (window.PDFLib) return Promise.resolve(window.PDFLib);
  if (!pdfLibPromise) {
    pdfLibPromise = new Promise((resolve, reject) => {
      const sc = document.createElement("script");
      sc.src = "/pdf-lib.min.js?v=20261220j";
      sc.onload = () => resolve(window.PDFLib);
      sc.onerror = () => { pdfLibPromise = null; reject(new Error("PDF 组件加载失败，检查网络")); };
      document.head.appendChild(sc);
    });
  }
  return pdfLibPromise;
}
function parsePageRange(text, total) {
  const t = (text || "").trim();
  if (!t) return Array.from({ length: total }, (_, i) => i);
  const out = [];
  for (const part of t.split(/[,，\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error("页码范围写错了，如 1-3,5");
    let a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
    if (a > b) [a, b] = [b, a];
    for (let i = a; i <= b; i++) {
      if (i < 1 || i > total) throw new Error("页码 " + i + " 超出范围（共 " + total + " 页）");
      if (!out.includes(i - 1)) out.push(i - 1);
    }
  }
  if (!out.length) throw new Error("没选到页");
  return out;
}
async function pdfOpen(file) {
  const { PDFDocument } = await loadPdfLib();
  const bytes = await file.arrayBuffer();
  try { return await PDFDocument.load(bytes, { ignoreEncryption: false }); }
  catch (e) { throw new Error("打不开这个 PDF（可能加密了或文件损坏）"); }
}
function pdfBase(file) { return file.name.replace(/\.pdf$/i, ""); }
async function pdfBusy(fn) {
  try { xStatus("pdfStatus", "处理中…"); await fn(); }
  catch (e) { xStatus("pdfStatus", e.message || "处理失败", true); }
}
document.addEventListener("DOMContentLoaded", () => {
  const mergeBtn = X$("pdfMergeBtn"); if (!mergeBtn) return;
  mergeBtn.addEventListener("click", () => pdfBusy(async () => {
    const files = Array.from(X$("pdfMergeFiles").files || []);
    if (files.length < 2) throw new Error("先选至少 2 个 PDF（可多选）");
    const { PDFDocument } = await loadPdfLib();
    const out = await PDFDocument.create();
    let pages = 0;
    for (const f of files) {
      const src = await pdfOpen(f);
      const copied = await out.copyPages(src, src.getPageIndices());
      copied.forEach((pg) => out.addPage(pg));
      pages += src.getPageCount();
    }
    const bytes = await out.save();
    xDownload(new Blob([bytes], { type: "application/pdf" }), "合并.pdf");
    xStatus("pdfStatus", "合并好了：" + files.length + " 个文件共 " + pages + " 页");
  }));
  X$("pdfSplitBtn").addEventListener("click", () => pdfBusy(async () => {
    const f = X$("pdfFile").files[0]; if (!f) throw new Error("先选一个 PDF");
    const { PDFDocument } = await loadPdfLib();
    const src = await pdfOpen(f);
    const idx = parsePageRange(X$("pdfRange").value, src.getPageCount());
    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, idx);
    copied.forEach((pg) => out.addPage(pg));
    xDownload(new Blob([await out.save()], { type: "application/pdf" }),
      pdfBase(f) + "-提取" + idx.length + "页.pdf");
    xStatus("pdfStatus", "提取好了，共 " + idx.length + " 页");
  }));
  X$("pdfRotateBtn").addEventListener("click", () => pdfBusy(async () => {
    const f = X$("pdfFile").files[0]; if (!f) throw new Error("先选一个 PDF");
    const { degrees } = await loadPdfLib();
    const doc = await pdfOpen(f);
    const idx = parsePageRange(X$("pdfRange").value, doc.getPageCount());
    idx.forEach((i) => {
      const pg = doc.getPage(i);
      pg.setRotation(degrees((pg.getRotation().angle + 90) % 360));
    });
    xDownload(new Blob([await doc.save()], { type: "application/pdf" }),
      pdfBase(f) + "-旋转.pdf");
    xStatus("pdfStatus", "旋转好了（" + idx.length + " 页转了 90°）");
  }));
  X$("pdfCompressBtn").addEventListener("click", () => pdfBusy(async () => {
    const f = X$("pdfFile").files[0]; if (!f) throw new Error("先选一个 PDF");
    const doc = await pdfOpen(f);
    const bytes = await doc.save({ useObjectStreams: true });
    xDownload(new Blob([bytes], { type: "application/pdf" }),
      pdfBase(f) + "-压缩.pdf");
    const pct = Math.round((1 - bytes.length / f.size) * 100);
    xStatus("pdfStatus", "重存好了：" + fmtSize(f.size) + " → " + fmtSize(bytes.length) +
      (pct > 0 ? "（小了 " + pct + "%）" : "（这个文件压不动，图片多的 PDF 要靠降图片质量）"));
  }));
  X$("pdfToImgBtn").addEventListener("click", () => pdfBusy(async () => {
    const f = X$("pdfFile").files[0]; if (!f) throw new Error("先选一个 PDF");
    const doc = await pdfOpen(f);
    const idx = parsePageRange(X$("pdfRange").value, doc.getPageCount());
    const box = X$("pdfOut"); box.innerHTML = "";
    xStatus("pdfStatus", "正在把页面画成图片…");
    const url = URL.createObjectURL(f);
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;width:800px;height:1100px;left:-9999px;top:0;border:0";
    frame.src = url + "#page=" + (idx[0] + 1);
    document.body.appendChild(frame);
    await new Promise((r) => { frame.onload = r; setTimeout(r, 4000); });
    await new Promise((r) => setTimeout(r, 1200));
    frame.remove(); URL.revokeObjectURL(url);
    /* 浏览器内置 PDF 阅读器画布跨源读不到像素，诚实降级：逐页打开预览截图 */
    box.innerHTML = idx.map((i) =>
      '<div class="item"><div class="item-head"><span class="item-name">第 ' + (i + 1) +
      ' 页</span><a class="btn" target="_blank" rel="noopener" href="' +
      URL.createObjectURL(f) + "#page=" + (i + 1) + '">打开这一页</a></div></div>').join("");
    xStatus("pdfStatus", "浏览器不让网页直接把 PDF 页面导出成图片（安全限制），点上面逐页打开后截图保存。共 " + idx.length + " 页");
  }));
});

/* ================= 密码库（本地 AES-GCM 加密） ================= */
const VAULT_ITER = 310000;
let vaultKey = null, vaultEntries = [], vaultLockTimer = null;
const b64 = (buf) => {
  const bytes = new Uint8Array(buf); let out = "";
  for (let i = 0; i < bytes.length; i += 32768)
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return btoa(out);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function vaultDerive(master, salt) {
  const base = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(master), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: VAULT_ITER, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function vaultEncrypt(key, entries) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const realKey = await vaultDerive(key, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, realKey,
    new TextEncoder().encode(JSON.stringify(entries)));
  const blob = new Uint8Array(salt.length + iv.length + ct.byteLength);
  blob.set(salt, 0); blob.set(iv, salt.length);
  blob.set(new Uint8Array(ct), salt.length + iv.length);
  return b64(blob.buffer);
}
async function vaultDecrypt(master, blobB64) {
  const blob = unb64(blobB64);
  const salt = blob.slice(0, 16), iv = blob.slice(16, 28), ct = blob.slice(28);
  const key = await vaultDerive(master, salt);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(pt));
}
async function vaultSave() {
  const blob = await vaultEncrypt(vaultKey, vaultEntries);
  const res = await fetch("/api/vault", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ blob }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || "保存失败");
}
function vaultTouch() {
  clearTimeout(vaultLockTimer);
  vaultLockTimer = setTimeout(() => vaultLock("闲置 5 分钟，已自动锁定"), 5 * 60000);
}
function vaultLock(msg) {
  vaultKey = null; vaultEntries = [];
  X$("vaultMain").hidden = true; X$("vaultLock").hidden = false;
  X$("vaultMaster").value = ""; X$("vaultMaster2").value = "";
  if (msg) xStatus("vaultStatus", msg);
}
function vaultRender() {
  const q = (X$("vaultSearch").value || "").trim().toLowerCase();
  const box = X$("vaultList"); box.innerHTML = "";
  const list = vaultEntries.filter((e) =>
    !q || (e.site + " " + e.user).toLowerCase().includes(q));
  if (!list.length) {
    box.innerHTML = '<p class="hint">' +
      (vaultEntries.length ? "没搜到" : "库是空的，上面添加第一条") + "</p>";
    return;
  }
  list.forEach((e) => {
    const div = document.createElement("div"); div.className = "item";
    div.innerHTML = '<div class="item-head"><span class="item-name">' + xEsc(e.site) +
      '</span><span class="item-size">' + xEsc(e.user) + "</span></div>" +
      (e.note ? '<div class="item-meta">' + xEsc(e.note) + "</div>" : "") +
      '<div class="file-actions">' +
      '<button class="btn" data-a="copy" type="button">复制密码</button>' +
      '<button class="btn" data-a="show" type="button">看密码</button>' +
      '<button class="btn" data-a="del" type="button">删除</button></div>' +
      '<div class="item-meta vault-secret" hidden></div>';
    div.querySelector('[data-a="copy"]').addEventListener("click", async () => {
      vaultTouch();
      try { await navigator.clipboard.writeText(e.pass); xStatus("vaultStatus", "已复制 " + e.site + " 的密码"); }
      catch (err) { xStatus("vaultStatus", "复制失败，点「看密码」手动抄", true); }
    });
    div.querySelector('[data-a="show"]').addEventListener("click", (ev) => {
      vaultTouch();
      const s = div.querySelector(".vault-secret");
      s.hidden = !s.hidden; s.textContent = s.hidden ? "" : e.pass;
      ev.target.textContent = s.hidden ? "看密码" : "隐藏";
    });
    div.querySelector('[data-a="del"]').addEventListener("click", async () => {
      if (!confirm("删掉 " + e.site + " 这条？")) return;
      vaultEntries = vaultEntries.filter((x) => x !== e);
      try { await vaultSave(); vaultRender(); xStatus("vaultStatus", "已删除"); }
      catch (err) { xStatus("vaultStatus", err.message, true); }
    });
    box.appendChild(div);
  });
}
let vaultInited = false;
window.vaultInit = function () {
  if (vaultKey) { vaultTouch(); return; }
  fetch("/api/vault").then((r) => r.json()).then((d) => {
    if (d && d.exists) { X$("vaultLockHint").textContent =
      "库已存在，输主密码解锁。主密码忘了谁也找不回来。";
      X$("vaultConfirmRow").hidden = true; }
    else if (d && !d.error) { X$("vaultConfirmRow").hidden = false;
      X$("vaultLockHint").textContent = "第一次用：设主密码并再输一次确认，就建好空库了。"; }
    else if (d && d.error) xStatus("vaultStatus", "先去「网盘」登录，再回来用密码库", true);
  }).catch(() => {});
  if (vaultInited) return; vaultInited = true;
  X$("vaultUnlockBtn").addEventListener("click", async () => {
    const master = X$("vaultMaster").value;
    if (!master || master.length < 8) {
      xStatus("vaultStatus", "主密码至少 8 位，记牢它", true); return;
    }
    xStatus("vaultStatus", "解锁中…");
    try {
      const res = await fetch("/api/vault");
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "先去「网盘」登录");
      if (d.exists) {
        try { vaultEntries = await vaultDecrypt(master, d.blob); }
        catch (e) { throw new Error("主密码不对"); }
      } else {
        X$("vaultConfirmRow").hidden = false;
        if (X$("vaultMaster2").value !== master)
          throw new Error("两次主密码不一致，再确认一遍");
        vaultEntries = [];
        vaultKey = master;
        await vaultSave();
        xStatus("vaultStatus", "新库建好了，主密码务必记牢，忘了找不回来");
      }
      vaultKey = master;
      X$("vaultLock").hidden = true; X$("vaultMain").hidden = false;
      vaultRender(); vaultTouch();
      if (d.exists) xStatus("vaultStatus", "解锁好了，共 " + vaultEntries.length + " 条");
    } catch (e) { vaultKey = null; xStatus("vaultStatus", e.message, true); }
  });
  X$("vaultMaster").addEventListener("keydown", (e) => {
    if (e.key === "Enter") X$("vaultUnlockBtn").click();
  });
  X$("vaultLockBtn").addEventListener("click", () => vaultLock("已锁定"));
  X$("vaultSearch").addEventListener("input", () => { vaultTouch(); vaultRender(); });
  X$("vaultGenBtn").addEventListener("click", () => {
    vaultTouch();
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%&*";
    const rnd = crypto.getRandomValues(new Uint8Array(18));
    X$("vaultPass").value = Array.from(rnd, (n) => chars[n % chars.length]).join("");
    xStatus("vaultStatus", "生成好了，填好网站账号点保存");
  });
  X$("vaultAddBtn").addEventListener("click", async () => {
    vaultTouch();
    const site = X$("vaultSite").value.trim(), user = X$("vaultUser").value.trim(),
      pass = X$("vaultPass").value, note = X$("vaultNote").value.trim();
    if (!site || !pass) { xStatus("vaultStatus", "网站和密码不能为空", true); return; }
    const old = vaultEntries.find((e) => e.site === site && e.user === user);
    if (old) { old.pass = pass; old.note = note; }
    else vaultEntries.unshift({ site, user, pass, note, created: Date.now() });
    try {
      await vaultSave();
      ["vaultSite", "vaultUser", "vaultPass", "vaultNote"].forEach((id) => X$(id).value = "");
      vaultRender(); xStatus("vaultStatus", "保存好了（加密后存服务器）");
    } catch (e) { xStatus("vaultStatus", e.message, true); }
  });
};

/* ================= 状态监控 ================= */
function statusDots(history, id) {
  const pts = (history || []).filter((h) => h.id === id).slice(-40);
  if (!pts.length) return '<span class="hint">还没有历史记录</span>';
  return pts.map((h) => '<span class="status-dot ' + (h.ok ? "up" : "down") +
    '" title="' + new Date(h.checked * 1000).toLocaleTimeString() +
    (h.ok ? " 正常 " + h.ms + "ms" : " 挂了") + '"></span>').join("");
}
window.statusRender = function (d) {
  const box = X$("statusList"); if (!box) return;
  box.innerHTML = "";
  (d.targets || []).forEach((t) => {
    const div = document.createElement("div"); div.className = "item";
    div.innerHTML = '<div class="item-head"><span class="status-dot big ' +
      (t.ok ? "up" : "down") + '"></span><span class="item-name">' + xEsc(t.name) +
      '</span><span class="item-size">' +
      (t.checked ? (t.ok ? "正常" + (t.ms ? " · " + t.ms + "ms" : "") : "挂了") : "还没查") +
      "</span></div>" +
      '<div class="status-history">' + statusDots(d.history, t.id) + "</div>" +
      '<div class="item-meta">最近 24 小时 · ' +
      (t.checked ? "上次检查 " + new Date(t.checked * 1000).toLocaleString() : "") + "</div>";
    box.appendChild(div);
  });
  const dots = X$("homeStatusDots");
  if (dots && d.targets) {
    dots.innerHTML = d.targets.map((t) =>
      '<span class="status-dot ' + (t.ok ? "up" : "down") + '"></span>').join("") +
      '<span class="b-sub">' + d.targets.filter((t) => t.ok).length + "/" +
      d.targets.length + " 正常</span>";
  }
};
async function statusLoad(force) {
  try {
    xStatus("statusStatus", force ? "正在探活…" : "");
    const res = force
      ? await fetch("/api/status/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      : await fetch("/api/status");
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "检查失败");
    statusRender(d);
    xStatus("statusStatus", "");
    const u = X$("statusUpdated");
    if (u) u.textContent = "更新于 " + new Date().toLocaleTimeString();
  } catch (e) { xStatus("statusStatus", e.message, true); }
}
let statusInited = false;
window.statusInit = function () {
  statusLoad(false);
  if (statusInited) return; statusInited = true;
  X$("statusCheckBtn").addEventListener("click", () => statusLoad(true));
};
/* 首页状态卡片数据（打开页面就拉一次） */
document.addEventListener("DOMContentLoaded", () => {
  fetch("/api/status").then((r) => r.json()).then((d) => {
    if (d && d.targets) statusRender(d);
  }).catch(() => {});
});
