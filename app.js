"use strict";
// 可选外部链接按钮：配置了 XIANG_BOX_EXT_LINK_URL 才显示
document.querySelectorAll(".ext-link").forEach(function(a){if(/^https?:\/\//.test(a.getAttribute("href")||""))a.hidden=false;});
/* 应用外壳胶水：Framework7 初始化 + Dock 水滴 + 大标题 + 更多面板。不碰业务逻辑。 */
(function () {
  var app = null;
  if (window.Framework7) {
    app = new Framework7({
      el: "#app", name: document.title || "祥盒子 XiangBox", theme: "ios",
      darkMode: window.matchMedia("(prefers-color-scheme: dark)").matches,
      touch: { tapHold: false },
    });
  }
  if (app && window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var onScheme = function (e) { if (app.setDarkMode) app.setDarkMode(e.matches); };
    if (mq.addEventListener) mq.addEventListener("change", onScheme);
  }
  var dock = document.getElementById("appDock");
  var drop = document.getElementById("dockDrop");
  var moreBtn = document.getElementById("moreBtn");
  var title = document.getElementById("appTitle");
  var titleSmall = document.getElementById("appTitleSmall");
  var MORE = ["remote", "clip", "album", "music", "game", "vault", "status"];

  function moveDrop(el) {
    if (!el || !drop) return;
    drop.style.width = el.offsetWidth + "px";
    drop.style.transform = "translateX(" + el.offsetLeft + "px)";
  }
  function sync() {
    var name = "home";
    if (!document.getElementById("transferCard").hidden) name = "transfer";
    else if (!document.getElementById("driveCard").hidden) name = "drive";
    else {
      var cards = document.querySelectorAll(".feat-card");
      for (var i = 0; i < cards.length; i++) {
        if (!cards[i].hidden) { name = cards[i].id.replace("feat-", ""); break; }
      }
    }
    var active = document.querySelector('.tab[data-feat="' + name + '"]') ||
      document.getElementById(name === "drive" ? "tabDrive" : name === "transfer" ? "tabTransfer" : "tabHome");
    var inMore = MORE.indexOf(name) >= 0;
    moreBtn.classList.toggle("active", inMore);
    var dockActive = inMore ? moreBtn
      : dock.querySelector(".dock-item.active") || document.getElementById("tabTransfer");
    moveDrop(dockActive);
    var t = active && active.dataset.title ? active.dataset.title : "首页";
    title.textContent = t; titleSmall.textContent = t;
    document.title = t + " · " + (window.__APP_NAME__ || "祥盒子 XiangBox");
  }
  document.querySelectorAll(".tab").forEach(function (b) {
    b.addEventListener("click", function () { requestAnimationFrame(sync); });
  });
  var sheet = null;
  moreBtn.addEventListener("click", function () {
    if (app && app.sheet) {
      if (!sheet) sheet = app.sheet.create({ el: "#moreSheet", swipeToClose: true, backdrop: true });
      sheet.open();
    } else {
      var el = document.getElementById("moreSheet");
      el.style.display = "block";
      el.classList.add("modal-in", "sheet-fallback");
    }
  });
  var closeBtn = document.getElementById("moreCloseBtn");
  if (closeBtn) closeBtn.addEventListener("click", function () {
    if (sheet) sheet.close();
    var el = document.getElementById("moreSheet");
    el.classList.remove("modal-in", "sheet-fallback"); el.style.display = "";
  });
  document.querySelectorAll(".more-item").forEach(function (b) {
    b.addEventListener("click", function () {
      if (sheet) sheet.close();
      var el = document.getElementById("moreSheet");
      el.classList.remove("modal-in", "sheet-fallback"); el.style.display = "";
    });
  });
  window.addEventListener("resize", sync);
  sync();
  setTimeout(sync, 300);
})();

/* 一屏布局胶水：工具箱宫格 / 游戏分段 / 模型设置 */
(function () {
  document.querySelectorAll(".tool-tile").forEach(function (b) {
    b.addEventListener("click", function () {
      document.querySelectorAll(".tool-tile").forEach(function (x) { x.classList.toggle("active", x === b); });
      document.querySelectorAll("[data-tool-panel]").forEach(function (p) {
        p.hidden = p.dataset.toolPanel !== b.dataset.tool;
      });
    });
  });
  document.querySelectorAll("#gameSeg button").forEach(function (b) {
    b.addEventListener("click", function () {
      document.querySelectorAll("#gameSeg button").forEach(function (x) { x.classList.toggle("active", x === b); });
      document.querySelectorAll("[data-game-panel]").forEach(function (p) {
        p.hidden = p.dataset.gamePanel !== b.dataset.game;
      });
    });
  });
  var gear = document.getElementById("aiGearBtn");
  var settings = document.getElementById("aiSettings");
  if (gear && settings) gear.addEventListener("click", function () { settings.hidden = !settings.hidden; });
})();

/* Bento 首页：导航 + 数据卡片 */
(function () {
  var MORE2 = ["remote", "clip", "album", "music", "game", "vault", "status"];
  var homeBtn = document.getElementById("tabHome");
  var homeCard = document.getElementById("homeCard");
  if (!homeBtn || !homeCard) return;
  function go(name) {
    if (name === "transfer") document.getElementById("tabTransfer").click();
    else if (name === "drive") document.getElementById("tabDrive").click();
    else {
      var b = document.querySelector('.tab[data-feat="' + name + '"]');
      if (b) b.click();
    }
  }
  homeBtn.addEventListener("click", function () {
    document.querySelectorAll(".tab").forEach(function (b) { b.classList.remove("active"); });
    homeBtn.classList.add("active");
    ["transferCard", "driveCard"].forEach(function (id) {
      var el = document.getElementById(id); if (el) el.hidden = true;
    });
    document.querySelectorAll(".feat-card").forEach(function (el) { el.hidden = true; });
    if (window.featShowTab) window.featShowTab("home");
    homeCard.hidden = false;
    var pc = document.querySelector(".page-content");
    if (pc) pc.scrollTop = 0;
    refresh();
  });
  document.querySelectorAll(".bento-tile[data-go]").forEach(function (t) {
    t.addEventListener("click", function () { go(t.dataset.go); });
  });
  function fmt(n) {
    if (typeof fmtSize === "function") return fmtSize(n);
    return (n / 1048576).toFixed(1) + " MB";
  }
  function setText(id, txt) { var el = document.getElementById(id); if (el) el.textContent = txt; }
  async function refresh() {
    var now = new Date(), h = now.getHours();
    setText("homeGreet", (h < 6 ? "夜深了" : h < 12 ? "早上好" : h < 14 ? "中午好" : h < 18 ? "下午好" : "晚上好") + (window.__OWNER_NAME__ ? "，" + window.__OWNER_NAME__ : ""));
    setText("homeDate", (now.getMonth() + 1) + " 月 " + now.getDate() + " 日 · 星期" + "日一二三四五六"[now.getDay()]);
    var badge = document.getElementById("modeBadge");
    if (badge && badge.textContent) {
      setText("homePeer", badge.textContent);
      setText("homeTransferSub", badge.textContent + " · 点开传文件");
    }
    var nowPlaying = document.getElementById("musicNow");
    if (nowPlaying && nowPlaying.textContent && nowPlaying.textContent !== "还没选歌")
      setText("homeMusic", "正在播：" + nowPlaying.textContent);
    try {
      var d = await (await fetch("/api/drive/status")).json();
      if (d.authed && typeof d.usage === "number") {
        setText("homeDriveBig", fmt(d.usage));
        setText("homeDriveSub", "已用 / 共 " + fmt(d.quota));
        var fill = document.getElementById("homeDriveFill");
        if (fill) fill.style.width = Math.min(100, d.usage / d.quota * 100).toFixed(1) + "%";
        try {
          var list = await (await fetch("/api/drive/list")).json();
          var imgs = (list.files || []).filter(function (f) { return /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(f.name); })
            .sort(function (a, b) { return b.created - a.created; }).slice(0, 4);
          var box = document.getElementById("homeThumbs");
          if (box && imgs.length) {
            box.innerHTML = "";
            imgs.forEach(function (f) {
              var img = document.createElement("img");
              img.loading = "lazy"; img.alt = f.name;
              img.src = "/api/drive/thumb?id=" + encodeURIComponent(f.id);
              box.appendChild(img);
            });
          } else if (box) box.innerHTML = '<span class="b-sub">还没有照片，点开上传</span>';
          var songs = (list.files || []).filter(function (f) { return /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i.test(f.name); }).length;
          if (songs && (!nowPlaying || nowPlaying.textContent === "还没选歌"))
            setText("homeMusic", songs + " 首歌，点开听");
        } catch (e) { /* 相册/音乐卡保持占位 */ }
      } else {
        setText("homeDriveBig", "未登录");
        setText("homeDriveSub", d.has_password ? "点开登录查看容量" : "点开设置网盘密码");
      }
    } catch (e) { setText("homeDriveSub", "连不上服务器，刷新试试"); }
    try {
      var c = await (await fetch("/api/clip/list")).json();
      if (c.error) setText("homeClip", "登录网盘后显示最近同步的文字");
      else if (c.items && c.items.length) setText("homeClip", c.items[0].text.slice(0, 80));
      else setText("homeClip", "还没有同步过文字，点开试试");
    } catch (e) { setText("homeClip", "登录网盘后显示最近同步的文字"); }
    try {
      var st = await (await fetch("/api/status")).json();
      if (st && st.targets && window.statusRender) window.statusRender(st);
    } catch (e) { /* 状态卡保持占位 */ }
  }
  refresh();
  setInterval(function () { if (!homeCard.hidden) refresh(); }, 20000);
})();
