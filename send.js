"use strict";
/* 祥盒子 XiangBox：WebRTC 直连优先，失败自动服务器中转。无外部资源。 */
const MAX_FILE = 10 * 1024 * 1024 * 1024; // 直连/中转单个文件上限 10GB
const MAX_BLOB_FALLBACK = 200 * 1024 * 1024; // 无 OPFS 时内存接收上限
const CHUNK = 64 * 1024; // DataChannel 单条消息大小，64KB 跨浏览器最稳（Safari 上限低）
const READ_BLOCK = 4 * 1024 * 1024; // 发送方一次读 4MB 再同步切小片发，避免每 64KB 一次 await 读文件
const WRITE_BATCH = 4 * 1024 * 1024; // 接收方攒满 4MB 再写一次 OPFS，避免每 64KB 一次落盘写
// 缓冲别贪大：手机发送时 16MB 通道缓冲 + 64MB 未确认窗口会把校园网 AP/手机
// 发送队列塞满，ICE 保活探测被挤掉，连接刚通一发文件就 disconnected/failed。
// 4MB 高水位在 50MB/s 下也只有约 80ms 排队，16MB ack 窗口对局域网
// RTT（几到几十 ms）绰绰有余，不会成为速度瓶颈。
const BUFFER_HIGH = 4 * 1024 * 1024; // DataChannel 缓冲高水位，超过就等排空
const BUFFER_LOW = 1 * 1024 * 1024; // 排空到低水位再继续发（bufferedamountlow 事件）
const ACK_WINDOW = 16 * 1024 * 1024; // 发送方最多领先接收方落盘确认 16MB
const YIELD_EVERY_CHUNKS = 16;
const DL_PARALLEL = 10; // 下载并行连接数：单条 TCP 到新加坡跑不满，10 条一起拉（内存有信用额度封顶）
const UP_PARALLEL = 6; // 上传并行连接数 // 每发 16 片（1MB）让一次主线程，防手机浏览器被发送循环饿死
const $ = (id) => document.getElementById(id);
const els = {
  pairStatus: $("pairStatus"),
  transferCard: $("transferCard"), modeBadge: $("modeBadge"), modeNote: $("modeNote"),
  dropZone: $("dropZone"), fileInput: $("fileInput"), textInput: $("textInput"),
  sendTextBtn: $("sendTextBtn"), transferList: $("transferList"),
  messageList: $("messageList"), transferStatus: $("transferStatus"), dropSub: $("dropSub"),
};

const state = {
  room: "", token: "", me: -1, paired: false, joined: false, lastSeq: 0,
  pollTimer: null, polling: false, joinTimer: null, leaveSentFor: "",
  pc: null, dc: null, mode: "waiting", // waiting | connecting | p2p | relay
  fallbackTimer: null, restartTimer: null, countdownTimer: null, disconnectTimer: null,
  disconnectSince: 0, dcOpenAt: 0, progressBytes: 0, progressTime: 0, pairChecked: false,
  iceQueue: [], remoteSet: false, descSent: null, iceRestarted: false,
  diag: { local: {}, remote: {}, localMdns: false, remoteMdns: false, ice: "", pair: "", drop: "" },
  queue: [], sending: false, receiving: null, wakeLock: null,
  sendWait: null, // {id, resolve, reject} 等接收方 file-ready/file-reject
  sendAck: null,  // {id, acked, lastTime} 接收方落盘确认
  sendCancel: null, // {id, reason} 接收方中途取消（写入失败等）
  relayActive: {}, // id -> true，正在边传边下接收的中转文件（防信令/轮询重复启动）
  relayDoneIds: {}, // id -> true，已接收完的中转文件（轮询列表里再出现也不重收）
  relayFailed: {}, // id -> reason，对方取消/失败的中转文件
  relayChain: Promise.resolve(), // 中转接收串行队列，一次收一个
  relayReceiving: 0, relayPausedUntil: {},
  inboxTextSeen: {}, // 已显示的离线文字 id，防重复
};

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}
function fmtSpeed(bytesPerSec) {
  if (!isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return fmtSize(bytesPerSec) + "/s";
}
function setStatus(el, msg, isError) {
  el.textContent = msg || "";
  el.classList.toggle("error", !!isError);
}
function setMode(mode, note) {
  state.mode = mode;
  const badge = els.modeBadge;
  badge.className = "badge " + (mode === "p2p" ? "p2p" : mode === "relay" ? "relay" : "waiting");
  badge.textContent =
    mode === "p2p" ? "直连" :
    mode === "relay" ? "服务器中转" :
    mode === "connecting" ? "正在直连…" : "等待另一台设备";
  if (note) els.modeNote.textContent = note;
  if (els.dropSub) {
    els.dropSub.textContent =
      mode === "p2p" ? "电脑上也可以把文件拖进来 · 直连基本不限大小（单个最大 10GB），看接收方剩余空间 · 可多选" :
      mode === "relay" ? "电脑上也可以把文件拖进来 · 服务器中转单个最大 10GB，还要看服务器剩余空间 · 可多选" :
      "电脑上也可以把文件拖进来 · 单个文件最大 10GB · 可多选";
  }
}

async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || ("请求失败（" + res.status + "）"));
    err.status = res.status;
    throw err;
  }
  return data;
}
function signal(obj) {
  return api("/api/send/signal", {
    room: state.room, token: state.token, payload: JSON.stringify(obj),
  }).catch((e) => setStatus(els.transferStatus, "信令发送失败：" + e.message, true));
}
/* ---------- 直连诊断（小字一行，帮定位直连为什么没通） ---------- */
let diagEl = null;
function candType(candStr) {
  const m = / typ (\w+)/.exec(candStr || "");
  return m ? m[1] : "?";
}
function noteCandidate(side, candStr) {
  if (!candStr) return;
  const t = candType(candStr);
  state.diag[side][t] = (state.diag[side][t] || 0) + 1;
  if (/\.local\b/.test(candStr)) {
    if (side === "local") state.diag.localMdns = true; else state.diag.remoteMdns = true;
  }
  renderDiag();
}
function typeList(obj) {
  const ks = Object.keys(obj);
  return ks.length ? ks.map((k) => k + "×" + obj[k]).join(" ") : "无";
}
function renderDiag() {
  if (!diagEl) {
    diagEl = document.createElement("div");
    diagEl.className = "mode-note";
    diagEl.style.display = "none";
    diagEl.style.fontSize = "12px";
    if (els.modeNote && els.modeNote.parentNode) {
      els.modeNote.parentNode.insertBefore(diagEl, els.modeNote.nextSibling);
    }
  }
  const d = state.diag;
  diagEl.style.display = (d.drop || state.mode === "relay") ? "block" : "none";
  diagEl.textContent = "直连诊断：ICE " + (d.ice || "未开始") +
    " · 本机地址 " + typeList(d.local) + (d.localMdns ? "(局域网隐藏地址)" : "") +
    " · 对方地址 " + typeList(d.remote) + (d.remoteMdns ? "(局域网隐藏地址)" : "") +
    (d.pair ? " · 已选通道 " + d.pair : "") +
    (d.drop ? " · 上次直连断开：" + d.drop : "");
}
function noteProgress(bytes) {
  if (bytes > state.progressBytes) {
    state.progressBytes = bytes;
    state.progressTime = performance.now();
  }
}
// 记录直连是在什么状态下断的，下次截图一眼能定位是哪条路径切的中转
function recordDrop(reason) {
  const acked = state.sendAck ? state.sendAck.acked : 0;
  const received = state.receiving ? state.receiving.received : 0;
  const buffered = state.dc ? state.dc.bufferedAmount : 0;
  const openSecs = state.dcOpenAt ? Math.round((performance.now() - state.dcOpenAt) / 1000) : 0;
  state.diag.drop = reason +
    "（ICE " + (state.diag.ice || "?") +
    "，通道 " + (state.diag.pair || "未知") +
    "，已确认 " + fmtSize(acked) + "，已收到 " + fmtSize(received) +
    "，发送缓冲 " + fmtSize(buffered) +
    "，直连通了 " + openSecs + " 秒）";
  renderDiag();
}
function updatePairStats() {
  if (!state.pc || !state.pc.getStats) return;
  state.pc.getStats().then((stats) => {
    let pair = null;
    stats.forEach((r) => {
      if (r.type === "candidate-pair" && (r.selected || r.nominated) && r.state === "succeeded") pair = r;
    });
    if (pair) {
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      state.diag.pair = (local ? local.candidateType : "?") + " ↔ " +
        (remote ? remote.candidateType : "?");
      renderDiag();
    }
  }).catch(() => { /* ignore */ });
}
function directFailReason() {
  const d = state.diag;
  const hasLocal = Object.keys(d.local).length > 0;
  const hasRemote = Object.keys(d.remote).length > 0;
  if (!hasRemote) return "没收到对方的网络地址，可能是信令没送到或对方浏览器没给出地址";
  if (!hasLocal) return "本机没收集到网络地址，浏览器可能拦了直连";
  if (!d.local.srflx && !d.remote.srflx) {
    return "双方都只有局域网地址、没拿到公网地址，多半是校园网设备隔离或 VPN 拦住了，关掉 VPN 再试，或手机开热点给电脑连";
  }
  return "双方地址都收到了但连不通，多半是校园网设备隔离、VPN 或防火墙拦住了，关掉 VPN 再试，或手机开热点给电脑连";
}

/* ---------- 自动配对：打开页面即连接，无配对码 ---------- */
// 先打开的设备是 slot 0（发起直连 offer），后打开的是 slot 1（等 offer），
// 角色由服务器槽位决定，刷新/重连后仍一致，不会两边同时发 offer。
function deviceId() {
  // 设备标识存本机：离线发完关页面后另一台打开会拿到同一个槽位，
  // 靠这个区分"自己发的"和"对方发的"，不然对方会把文件当成自己发的跳过
  try {
    let id = localStorage.getItem("xiangbox-send-device");
    if (!id) {
      id = "dev-" + Date.now().toString(36) + "-" +
        Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
      localStorage.setItem("xiangbox-send-device", id);
    }
    return id;
  } catch (e) { return ""; }
}
async function autoJoin() {
  clearTimeout(state.joinTimer);
  try {
    const d = await api("/api/send/auto-join", { device: deviceId() });
    state.room = d.room; state.token = d.token; state.me = d.me;
    state.lastSeq = d.seq || 0; state.joined = true; state.leaveSentFor = "";
    setStatus(els.pairStatus, "");
    startPolling();
    if (d.paired) onPaired();
    else { setMode("waiting", "等待另一台设备打开这个页面…"); processQueue(); }
  } catch (e) {
    state.joined = false;
    if (e.status === 409) {
      setMode("waiting", "已有两台设备连接，先关掉一台再刷新（会自动重试）");
    } else {
      setMode("waiting", "连接服务器失败，正在自动重试…");
    }
    state.joinTimer = setTimeout(autoJoin, 3000);
  }
}
// 对方离开/槽位被回收：拆掉旧连接回到等待，对方回来时重新走直连
function resetConnection(note) {
  clearTimeout(state.fallbackTimer);
  clearTimeout(state.restartTimer);
  clearTimeout(state.disconnectTimer);
  clearInterval(state.countdownTimer);
  state.disconnectSince = 0;
  if (state.pc) { try { state.pc.close(); } catch (e) { /* ignore */ } }
  state.pc = null; state.dc = null;
  state.iceQueue = []; state.remoteSet = false; state.descSent = null;
  state.iceRestarted = false; state.paired = false;
  state.diag.local = {}; state.diag.remote = {};
  state.diag.localMdns = false; state.diag.remoteMdns = false;
  state.diag.ice = ""; state.diag.pair = "";
  if (state.receiving) {
    const r = state.receiving;
    state.receiving = null;
    setItemMeta(r.item, "对方离开了，这个文件没收完，请对方回来后重发", true);
    abortReceiving(r);
  }
  if (state.sendWait) {
    const w = state.sendWait; state.sendWait = null;
    w.reject(new Error("对方已离开"));
  }
  setMode("waiting", note || "等待另一台设备打开这个页面…");
  renderDiag();
}
function onPeerLeft() {
  if (!state.paired) return;
  if (state.mode === "p2p" || state.mode === "connecting") recordDrop("对方离开页面");
  resetConnection("对方已离开，等待另一台设备打开这个页面…");
  setStatus(els.transferStatus, "对方已离开页面；排队的文件会改存服务器，对方打开后自动下载");
  processQueue();
}
async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e2) { /* ignore */ }
    ta.remove();
  }
  setStatus(els.pairStatus, okMsg || "已复制");
}

/* ---------- 轮询信令 ---------- */
function startPolling() {
  if (state.pollTimer) return;
  const tick = async () => {
    if (!state.polling && state.joined) {
      state.polling = true;
      try {
        const d = await api("/api/send/poll", {
          room: state.room, token: state.token, after: state.lastSeq,
        });
        for (const m of d.messages || []) {
          if (m.seq > state.lastSeq) state.lastSeq = m.seq;
          let obj = null;
          try { obj = JSON.parse(m.payload); } catch (e) { continue; }
          await handleSignal(obj);
        }
        if (d.seq > state.lastSeq) state.lastSeq = d.seq;
        for (const r of d.relays || []) startRelayReceive(r);
        for (const t of d.inbox_texts || []) {
          if (state.inboxTextSeen[t.id]) continue;
          state.inboxTextSeen[t.id] = true;
          showText("对方", t.text || "");
          api("/api/send/inbox-text-ack", {
            room: state.room, token: state.token, id: t.id,
          }).catch(() => { /* 下次轮询还会来，靠 id 去重 */ });
        }
        if (d.peer_joined && !state.paired) onPaired();
        else if (!d.peer_joined && state.paired) onPeerLeft();
      } catch (e) {
        if (e.status === 401 || e.status === 404) {
          // 槽位已被回收（比如页面在后台太久）：重新自动加入
          stopPolling();
          state.joined = false;
          resetConnection("连接已断开，正在重新连接…");
          state.joinTimer = setTimeout(autoJoin, 1000);
        }
      } finally {
        state.polling = false;
      }
    }
    if (state.joined) state.pollTimer = setTimeout(tick, 700);
    else state.pollTimer = null;
  };
  tick();
}
function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function handleSignal(obj) {
  if (!obj || !obj.kind) return;
  if (obj.kind === "offer") {
    ensurePeer();
    await state.pc.setRemoteDescription({ type: "offer", sdp: obj.sdp });
    state.remoteSet = true;
    await flushIce();
    const answer = await state.pc.createAnswer();
    await state.pc.setLocalDescription(answer);
    // 先把 answer 发出去再发候选地址，避免并发请求乱序、对方先收到地址却没法用
    state.descSent = signal({ kind: "answer", sdp: answer.sdp });
  } else if (obj.kind === "answer") {
    // ICE 重启时 remoteSet 已是 true，靠 signalingState 判断这轮 answer 该不该收
    if (state.pc && (!state.remoteSet || state.pc.signalingState === "have-local-offer")) {
      await state.pc.setRemoteDescription({ type: "answer", sdp: obj.sdp });
      state.remoteSet = true;
      await flushIce();
    }
  } else if (obj.kind === "ice") {
    if (obj.candidate) noteCandidate("remote", obj.candidate.candidate);
    if (state.pc && state.remoteSet) {
      try { await state.pc.addIceCandidate(obj.candidate); }
      catch (e) { state.iceQueue.push(obj.candidate); } // ICE 重启后新地址可能先于新 offer 到，留着重试
    } else {
      state.iceQueue.push(obj.candidate);
    }
  } else if (obj.kind === "text") {
    showText("对方", obj.text || "");
  } else if (obj.kind === "relay-ready") {
    showRelayFile(obj);
  } else if (obj.kind === "relay-start") {
    startRelayReceive(obj);
  } else if (obj.kind === "relay-failed") {
    state.relayFailed[obj.id] = obj.reason || "对方已取消";
  } else if (obj.kind === "peer-left") {
    onPeerLeft();
  }
}
async function flushIce() {
  const q = state.iceQueue.splice(0);
  for (const c of q) {
    try { await state.pc.addIceCandidate(c); }
    catch (e) { /* 旧一轮的地址加不上就算了，新一轮的会再发 */ }
  }
}

/* ---------- WebRTC ---------- */
function onPaired() {
  if (state.paired) return;
  state.paired = true;
  setMode("connecting", "已连接另一台设备，正在尝试直连（同 WiFi 最快）");
  setStatus(els.pairStatus, "");
  try {
    ensurePeer();
    if (state.me === 0) startOffer().catch((e) => fallbackToRelay(
      "直连建立失败，已自动改走服务器中转", "建连出错：" + (e && e.message || e)));
  } catch (e) {
    fallbackToRelay("这个浏览器不支持直连，已改走服务器中转");
    return;
  }
  // 信令走新加坡服务器轮询 + STUN 可能超时，12 秒太短容易误判直连失败；
  // 给 25 秒，12 秒还没通先 ICE 重启重试一次。文件队列等结果，文字不受影响。
  clearTimeout(state.fallbackTimer);
  clearTimeout(state.restartTimer);
  clearInterval(state.countdownTimer);
  let remain = 25;
  const tickNote = () => {
    if (state.mode === "connecting") {
      els.modeNote.textContent = "正在尝试直连…（还等约 " + remain +
        " 秒，文件会等直连结果再发；关掉 VPN 更容易直连）";
    }
  };
  tickNote();
  state.countdownTimer = setInterval(() => { remain--; tickNote(); }, 1000);
  state.restartTimer = setTimeout(() => {
    if (state.mode === "connecting" && state.me === 0 && state.pc && !state.iceRestarted) {
      state.iceRestarted = true;
      try {
        state.pc.restartIce();
        startOffer(false).catch(() => { /* 重试失败就等兜底中转 */ });
      } catch (e) { /* ignore */ }
    }
  }, 12000);
  state.fallbackTimer = setTimeout(() => {
    if (state.mode !== "p2p") {
      fallbackToRelay("直连没通，已自动改走服务器中转。" + directFailReason());
    }
  }, 25000);
  renderDiag();
  processQueue();
}
function ensurePeer() {
  if (state.pc) return state.pc;
  const pc = new RTCPeerConnection({
    iceServers: [
      // 国内能通的 STUN 放前面拿公网地址，Google/Cloudflare 在国内常超时只作备选；
      // 同 WiFi 直连主要靠局域网地址，STUN 拿不到也不该拖死直连
      { urls: "stun:stun.miwifi.com:3478" },
      { urls: "stun:stun.chat.bilibili.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
    ],
  });
  state.pc = pc;
  pc.onicecandidate = (ev) => {
    if (!ev.candidate) return;
    noteCandidate("local", ev.candidate.candidate);
    const cand = ev.candidate.toJSON();
    // 等 offer/answer 先发出去再发候选地址，防止并发信令乱序
    if (state.descSent) state.descSent.then(() => signal({ kind: "ice", candidate: cand }));
    else signal({ kind: "ice", candidate: cand });
  };
  pc.oniceconnectionstatechange = () => {
    state.diag.ice = pc.iceConnectionState;
    renderDiag();
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === "failed") {
      if (state.mode !== "relay") {
        fallbackToRelay("直连失败，已自动改走服务器中转。" + directFailReason(),
          state.mode === "p2p" ? "连接状态 failed" : null);
      }
    } else if (s === "disconnected") {
      // disconnected 多是保活探测被大流量挤掉的瞬时状态，不等于真断。
      // 通道还开着且文件还在推进（ack/收到字节在涨）就一直宽限，
      // 等它自己恢复；只有进展停滞满 20 秒才切中转。
      if (!state.disconnectSince) state.disconnectSince = performance.now();
      clearTimeout(state.disconnectTimer);
      const watch = () => {
        if (state.pc !== pc || state.mode !== "p2p") return;
        if (pc.connectionState === "connected") { state.disconnectSince = 0; return; }
        const dcOpen = state.dc && state.dc.readyState === "open";
        const transferring = state.sending || !!state.receiving;
        const sinceProgress = performance.now() - state.progressTime;
        const sinceDrop = performance.now() - state.disconnectSince;
        if (dcOpen && transferring && sinceProgress < 20000) {
          state.disconnectTimer = setTimeout(watch, 5000);
          return;
        }
        if (dcOpen && !transferring && sinceDrop < 20000) {
          state.disconnectTimer = setTimeout(watch, 5000);
          return;
        }
        fallbackToRelay("直连断开，已自动改走服务器中转",
          "disconnected 后" + (transferring ? "传输停滞" : "无传输") +
          " " + Math.round(Math.max(sinceProgress, sinceDrop) / 1000) + " 秒");
      };
      state.disconnectTimer = setTimeout(watch, 5000);
    } else if (s === "connected") {
      state.disconnectSince = 0;
      clearTimeout(state.disconnectTimer);
    }
  };
  pc.ondatachannel = (ev) => bindDataChannel(ev.channel);
  return pc;
}
async function startOffer(createChannel) {
  const pc = ensurePeer();
  if (createChannel !== false) {
    bindDataChannel(pc.createDataChannel("files", { ordered: true }));
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  state.descSent = signal({ kind: "offer", sdp: offer.sdp });
}
function bindDataChannel(dc) {
  state.dc = dc;
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = BUFFER_LOW;
  dc.onopen = () => {
    clearTimeout(state.fallbackTimer);
    clearTimeout(state.restartTimer);
    clearInterval(state.countdownTimer);
    state.dcOpenAt = performance.now();
    state.progressBytes = 0;
    state.progressTime = performance.now();
    state.pairChecked = false;
    if (state.mode !== "relay") {
      setMode("p2p", "直连成功，文件不经过服务器");
      processQueue();
      updatePairStats();
    }
  };
  dc.onclose = () => {
    if (state.mode === "p2p") {
      fallbackToRelay("直连断开，已自动改走服务器中转", "数据通道关闭");
    }
  };
  dc.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      let obj = null;
      try { obj = JSON.parse(ev.data); } catch (e) { return; }
      if (obj.kind === "file-meta") startReceiving(obj, dc);
      else if (obj.kind === "file-end") finishReceiving(obj);
      else if (obj.kind === "file-cancel") {
        if (state.sendAck && state.sendAck.id === obj.id) {
          state.sendCancel = { id: obj.id, reason: obj.reason || "对方取消了接收" };
          if (state.sendAck.notify) state.sendAck.notify();
        } else {
          cancelReceiving(obj);
        }
      }
      else if (obj.kind === "file-ready") {
        if (state.sendWait && state.sendWait.id === obj.id) {
          const w = state.sendWait; state.sendWait = null; w.resolve(obj);
        }
      } else if (obj.kind === "file-reject") {
        if (state.sendWait && state.sendWait.id === obj.id) {
          const w = state.sendWait; state.sendWait = null;
          const err = new Error(obj.reason || "对方拒绝接收这个文件");
          err.rejected = true;
          w.reject(err);
        }
      } else if (obj.kind === "file-ack") {
        if (state.sendAck && state.sendAck.id === obj.id && obj.received > state.sendAck.acked) {
          state.sendAck.acked = obj.received;
          state.sendAck.lastTime = performance.now();
          noteProgress(obj.received);
          if (!state.pairChecked) { state.pairChecked = true; updatePairStats(); }
          if (state.sendAck.notify) state.sendAck.notify();
        }
      } else if (obj.kind === "text") showText("对方", obj.text || "");
    } else if (state.receiving && !state.receiving.rejected && state.receiving.writeChain) {
      enqueueChunk(state.receiving, ev.data);
    }
    // 已拒绝/已取消的文件若还有迟到分片，直接丢弃
  };
}
function fallbackToRelay(note, dropReason) {
  if (state.mode === "relay") return;
  if (dropReason) recordDrop(dropReason);
  clearTimeout(state.fallbackTimer);
  clearTimeout(state.disconnectTimer);
  state.disconnectSince = 0;
  clearTimeout(state.restartTimer);
  clearInterval(state.countdownTimer);
  renderDiag();
  setMode("relay", note || "已改走服务器中转");
  if (state.pc) { try { state.pc.close(); } catch (e) { /* ignore */ } state.pc = null; state.dc = null; }
  if (state.receiving) {
    const r = state.receiving;
    state.receiving = null;
    setItemMeta(r.item, "直连中断，这个文件没收完，请对方重发", true);
    abortReceiving(r);
  }
  if (state.sendWait) {
    const w = state.sendWait; state.sendWait = null;
    w.reject(new Error("直连已断开"));
  }
  processQueue();
}

/* ---------- 文件队列 ---------- */

/* ---------- 断点续传状态（localStorage） ---------- */
const RESUME_KEY = "xiangbox-send-resume-v1";
function resumeLoad() {
  try {
    const d = JSON.parse(localStorage.getItem(RESUME_KEY) || "{}");
    const now = Date.now();
    const keep = (arr) => (Array.isArray(arr) ? arr : [])
      .filter((j) => j && j.id && now - (j.updated || 0) < 25 * 3600 * 1000);
    return { uploads: keep(d.uploads), downloads: keep(d.downloads) };
  } catch (e) { return { uploads: [], downloads: [] }; }
}
function resumeSave(d) {
  try { localStorage.setItem(RESUME_KEY, JSON.stringify(d)); } catch (e) { /* ignore */ }
}
function resumeUpsertUpload(job) {
  const d = resumeLoad();
  const i = d.uploads.findIndex((j) => j.id === job.id);
  job.updated = Date.now();
  if (i >= 0) d.uploads[i] = job; else d.uploads.push(job);
  resumeSave(d);
}
function resumeRemoveUpload(id) {
  const d = resumeLoad();
  d.uploads = d.uploads.filter((j) => j.id !== id);
  resumeSave(d);
}
function resumeUpsertDownload(job) {
  const d = resumeLoad();
  const i = d.downloads.findIndex((j) => j.id === job.id);
  job.updated = Date.now();
  if (i >= 0) d.downloads[i] = job; else d.downloads.push(job);
  resumeSave(d);
}
function resumeRemoveDownload(id) {
  const d = resumeLoad();
  d.downloads = d.downloads.filter((j) => j.id !== id);
  resumeSave(d);
}
function resumeFindDownload(id) {
  return resumeLoad().downloads.find((j) => j.id === id) || null;
}
function bitmapDoneBytes(bitmap, chunkSize, size) {
  let done = 0;
  for (let i = 0; i < (bitmap || "").length; i++) {
    if (bitmap[i] === "1") done += Math.min(chunkSize, size - i * chunkSize);
  }
  return done;
}
function pickOneFile(cb) {
  const input = document.createElement("input");
  input.type = "file";
  input.addEventListener("change", () => {
    if (input.files && input.files[0]) cb(input.files[0]);
  });
  input.click();
}
function fileMatchesJob(file, job) {
  return file.name === job.name && file.size === job.size &&
    (!job.lastModified || file.lastModified === job.lastModified);
}
// 页面打开时提示未传完的上传（中转/离线在传文件页，网盘在网盘页）
function renderResumePrompts() {
  const box = $("resumeList");
  if (box) {
    box.innerHTML = "";
    for (const job of resumeLoad().uploads.filter((j) => j.kind !== "drive")) {
      box.appendChild(makeResumePrompt(job, false));
    }
  }
  const dbox = $("driveResumeList");
  if (dbox && typeof drive !== "undefined" && drive.authed) {
    dbox.innerHTML = "";
    for (const job of resumeLoad().uploads.filter((j) => j.kind === "drive")) {
      dbox.appendChild(makeResumePrompt(job, true));
    }
    for (const dl of resumeLoad().downloads.filter((j) => j.kind === "drive")) {
      const item = document.createElement("div");
      item.className = "item resume-item";
      const pct = dl.size ? Math.round(bitmapDoneBytes(dl.bitmap, dl.chunkSize, dl.size) / dl.size * 100) : 0;
      item.innerHTML = "";
      const head = document.createElement("div"); head.className = "item-head";
      const nm = document.createElement("div"); nm.className = "item-name";
      nm.textContent = "有没下完的网盘文件：" + dl.name + "（已下 " + pct + "%），可续传";
      head.appendChild(nm); item.appendChild(head);
      const row = document.createElement("div"); row.className = "file-actions";
      const go = document.createElement("button"); go.className = "btn primary"; go.type = "button";
      go.textContent = "继续下载";
      go.addEventListener("click", () => {
        driveParallelDownload({ id: dl.id, name: dl.name, size: dl.size }, go);
      });
      const cancel = document.createElement("button"); cancel.className = "btn"; cancel.type = "button";
      cancel.textContent = "取消并删除已下部分";
      cancel.addEventListener("click", async () => {
        await deleteOpfsByName(dl.opfsName);
        resumeRemoveDownload(dl.id);
        renderResumePrompts(); driveLoadList();
      });
      row.appendChild(go); row.appendChild(cancel); item.appendChild(row);
      dbox.appendChild(item);
    }
  }
}
function makeResumePrompt(job, isDrive) {
  const item = document.createElement("div");
  item.className = "item resume-item";
  const head = document.createElement("div"); head.className = "item-head";
  const nm = document.createElement("div"); nm.className = "item-name";
  nm.textContent = "有未传完的文件：" + job.name + "（已传 " + (job.pct || 0) +
    "%），重新选择这个文件继续传";
  const sz = document.createElement("div"); sz.className = "item-size";
  sz.textContent = fmtSize(job.size);
  head.appendChild(nm); head.appendChild(sz); item.appendChild(head);
  const meta = document.createElement("div"); meta.className = "item-meta";
  meta.textContent = "已暂停 · 可续传（24 小时内有效，只补没传完的部分）";
  item.appendChild(meta);
  const row = document.createElement("div"); row.className = "file-actions";
  const go = document.createElement("button"); go.className = "btn primary"; go.type = "button";
  go.textContent = "重新选择这个文件继续传";
  go.addEventListener("click", () => pickOneFile((file) => {
    if (!fileMatchesJob(file, job)) {
      meta.textContent = "选的文件对不上：要选「" + job.name + "」（" + fmtSize(job.size) +
        "）这个原文件，名字/大小/修改时间都要一样";
      meta.classList.add("error");
      return;
    }
    item.remove();
    if (isDrive) {
      driveUploadFile(file, job).then(() => driveLoadList());
    } else {
      const it = makeItem(file.name, file.size, "发送");
      setItemMeta(it, "续传中，只补没传完的部分…");
      state.queue.push({ file, item: it, resumeId: job.id, forceRelay: true });
      processQueue();
    }
  }));
  const cancel = document.createElement("button"); cancel.className = "btn"; cancel.type = "button";
  cancel.textContent = "取消，删掉已传部分";
  cancel.addEventListener("click", async () => {
    cancel.disabled = true;
    try {
      if (isDrive) {
        await driveApi("/api/drive/delete", { id: job.id });
      } else {
        if (!state.joined) throw new Error("还没连上服务器，等一下再点");
        await api("/api/send/relay-abort", {
          room: state.room, token: state.token, id: job.id,
          reason: "发送方取消", cancel: 1,
        });
      }
      resumeRemoveUpload(job.id);
      item.remove();
    } catch (e) {
      meta.textContent = "取消失败：" + e.message;
      meta.classList.add("error");
      cancel.disabled = false;
    }
  });
  row.appendChild(go); row.appendChild(cancel); item.appendChild(row);
  return item;
}
async function deleteOpfsByName(name) {
  if (!name || !opfsAvailable()) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name);
  } catch (e) { /* ignore */ }
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const f of files) {
    if (f.size > MAX_FILE) {
      const item = makeItem(f.name, f.size, "发送");
      setItemMeta(item, "超过 10GB，传不了这么大的文件", true);
      continue;
    }
    if (f.size === 0) {
      const item = makeItem(f.name, 0, "发送");
      setItemMeta(item, "空文件不用传", true);
      continue;
    }
    const item = makeItem(f.name, f.size, "发送");
    const resumeJob = resumeLoad().uploads.find((j) =>
      j.kind !== "drive" && fileMatchesJob(f, j));
    if (resumeJob) {
      setItemMeta(item, "发现这个文件之前没传完，接着续传…");
      state.queue.push({ file: f, item, resumeId: resumeJob.id, forceRelay: true });
    } else {
      setItemMeta(item, state.paired ? "排队中…" : "另一台没开，先存到服务器…");
      state.queue.push({ file: f, item });
    }
  }
  processQueue();
}
async function processQueue() {
  if (state.sending || !state.queue.length) return;
  if (!state.joined) return;
  if (state.paired && (state.mode === "connecting" || state.mode === "waiting") && !(state.queue[0] && state.queue[0].forceRelay)) return; // 等直连结果或中转兜底
  state.sending = true;
  requestWakeLock();
  try {
    while (state.queue.length) {
      const job = state.queue[0];
      try {
        if (job.forceRelay) {
          await sendViaRelay(job, !state.paired);
        } else if (!state.paired) {
          // 另一台没打开：先离线存到服务器，对方打开页面自动下载，传完可关页面
          await sendViaRelay(job, true);
        } else if (state.mode === "p2p" && state.dc && state.dc.readyState === "open") {
          await sendViaP2P(job);
        } else if (state.mode === "relay") {
          await sendViaRelay(job);
        } else {
          break;
        }
        state.queue.shift();
      } catch (e) {
        if (!state.paired && !job.offlineTried) {
          // 对方中途离开：改走离线存服务器，对方回来自动下载
          job.offlineTried = true;
          setItemMeta(job.item, "对方已离开，改存到服务器，对方打开后自动下载…");
          continue;
        }
        if (e.paused || e.cancelled) {
          // 已暂停可续传 / 已取消：不自动重试，提示已在条目上
          state.queue.shift();
          continue;
        }
        if (e.rejected) {
          // 接收方明确拒绝（空间不够/浏览器不支持大文件等）：不切中转硬塞，跳过这个文件
          setItemMeta(job.item, "对方没法收这个文件：" + e.message, true);
          state.queue.shift();
          continue;
        }
        if (state.mode === "p2p") {
          // 直连中途断了：切中转，当前文件重新排队用中转发
          setItemMeta(job.item, "直连中断，改走服务器中转重发…");
          fallbackToRelay("直连中断，已自动改走服务器中转", "发送出错：" + e.message);
          continue;
        }
        setItemMeta(job.item, "发送失败：" + e.message, true);
        state.queue.shift();
      }
    }
  } finally {
    state.sending = false;
    releaseWakeLock();
  }
}
// 等 DataChannel 缓冲排空到低水位、且接收方落盘确认追上来。
// 靠 bufferedamountlow 事件 + file-ack 唤醒，不再 50ms 轮询；1 秒定时器只是兜底检查断开/超时。
function waitForDrain(dc, id, getOffset) {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      try { dc.removeEventListener("bufferedamountlow", check); } catch (e) { /* ignore */ }
      clearInterval(iv);
      if (state.sendAck && state.sendAck.id === id && state.sendAck.notify === check) {
        state.sendAck.notify = null;
      }
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err); else resolve();
    };
    const check = () => {
      if (state.sendCancel && state.sendCancel.id === id) {
        const err = new Error(state.sendCancel.reason);
        err.rejected = true;
        finish(err);
        return;
      }
      if (dc.readyState !== "open") { finish(new Error("直连已断开")); return; }
      const acked = state.sendAck ? state.sendAck.acked : 0;
      if (dc.bufferedAmount <= BUFFER_LOW &&
          getOffset() - acked <= ACK_WINDOW - READ_BLOCK) {
        finish();
        return;
      }
      const ackStall = state.sendAck ? performance.now() - state.sendAck.lastTime : 0;
      if (state.pc && state.pc.connectionState !== "connected" && ackStall > 20000) {
        finish(new Error("直连已断开且对方接收没进展"));
        return;
      }
      if (ackStall > 180000) {
        finish(new Error("对方接收长时间没进展"));
      }
    };
    dc.addEventListener("bufferedamountlow", check);
    if (state.sendAck) state.sendAck.notify = check;
    const iv = setInterval(check, 1000);
    check();
  });
}
async function sendViaP2P(job) {
  const { file, item } = job;
  const dc = state.dc;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  // 先发元数据，等接收方检查空间/打开落盘文件后回 file-ready 再发分片；
  // 接收方空间不够会回 file-reject，避免传到一半才失败。
  setItemMeta(item, "等对方确认接收空间…");
  const readyPromise = new Promise((resolve, reject) => {
    state.sendWait = { id, resolve, reject };
    setTimeout(() => {
      if (state.sendWait && state.sendWait.id === id) {
        state.sendWait = null;
        reject(new Error("对方长时间没确认接收"));
      }
    }, 60000);
  });
  dc.send(JSON.stringify({ kind: "file-meta", id, name: file.name, size: file.size, mime: file.type || "application/octet-stream" }));
  const ready = await readyPromise;
  if (ready && ready.warning) setItemMeta(item, ready.warning);
  state.sendAck = { id, acked: 0, lastTime: performance.now(), notify: null };
  state.progressBytes = 0;
  state.progressTime = performance.now();
  const track = { start: performance.now(), lastBytes: 0, lastTime: performance.now(), speed: 0 };
  let offset = 0;
  // 双缓冲预读：发当前 4MB 块的同时读下一块，读文件延迟不占发送时间
  const readBlock = (start) => file.slice(start, start + READ_BLOCK).arrayBuffer()
    .then((buf) => ({ buf }), (err) => ({ err }));
  let pending = readBlock(0);
  let pendingStart = 0;
  try {
    while (offset < file.size) {
      const got = await pending;
      if (got.err) throw got.err;
      const block = got.buf;
      const nextStart = pendingStart + block.byteLength;
      pending = nextStart < file.size ? readBlock(nextStart) : null;
      pendingStart = nextStart;
      let blockOff = 0;
      let chunksSinceYield = 0;
      while (blockOff < block.byteLength) {
        if (state.sendCancel && state.sendCancel.id === id) {
          const err = new Error(state.sendCancel.reason);
          err.rejected = true;
          throw err;
        }
        if (dc.readyState !== "open") throw new Error("直连已断开");
        if (dc.bufferedAmount > BUFFER_HIGH ||
            offset - state.sendAck.acked > ACK_WINDOW) {
          // 等通道排空 + 接收方落盘确认，保证接收端待写队列有界
          await waitForDrain(dc, id, () => offset);
          continue;
        }
        const end = Math.min(blockOff + CHUNK, block.byteLength);
        try {
          dc.send(block.slice(blockOff, end));
        } catch (e) {
          throw new Error("直连发送失败（缓冲 " + fmtSize(dc.bufferedAmount) + "）：" + e.message);
        }
        offset += end - blockOff;
        blockOff = end;
        updateProgress(item, offset, file.size, track, "直连发送中");
        // 手机上同步连发会饿死主线程（ack 处理、信令轮询、保活都受影响），
        // 每发 1MB 让一次事件循环，代价可忽略
        if (++chunksSinceYield >= YIELD_EVERY_CHUNKS) {
          chunksSinceYield = 0;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    }
    dc.send(JSON.stringify({ kind: "file-end", id }));
    updateProgress(item, file.size, file.size, track, "直连发送完成");
  } catch (e) {
    try {
      if (dc.readyState === "open") dc.send(JSON.stringify({ kind: "file-cancel", id }));
    } catch (e2) { /* ignore */ }
    throw e;
  } finally {
    if (state.sendAck && state.sendAck.id === id) state.sendAck = null;
    if (state.sendCancel && state.sendCancel.id === id) state.sendCancel = null;
  }
}
async function sendViaRelay(job, offline) {
  const { file, item } = job;
  if (file.size > MAX_FILE) throw new Error("文件超过 10GB，传不了这么大的文件");
  // relay-start 先在服务器预留空间并通知对方，对方立刻开始下载已到的块（边传边下）。
  // 带 resume_id 时服务器返回已传位图，只补没到的块，不重复计配额。
  setItemMeta(item, job.resumeId ? "查已传进度，准备续传…" :
    offline ? "存到服务器中…" : "检查服务器中转空间…");
  let start;
  try {
    start = await api("/api/send/relay-start", {
      room: state.room, token: state.token, name: file.name, size: file.size,
      offline: offline ? 1 : 0,
      last_modified: file.lastModified || 0,
      resume_id: job.resumeId || "",
    });
  } catch (e) {
    if (job.resumeId && (e.status === 404 || e.status === 410)) {
      resumeRemoveUpload(job.resumeId);
      renderResumePrompts();
      e.message = "未传完的部分已过期或被取消，请重新发送这个文件";
    }
    throw e;
  }
  const id = start.id;
  job.resumeId = id;
  const chunkSize = start.chunk_size;
  const chunks = start.chunks;
  const have = start.have || "";
  const track = { start: performance.now(), lastBytes: 0, lastTime: performance.now(), speed: 0 };
  const loaded = new Array(chunks).fill(0);
  for (let i = 0; i < chunks; i++) {
    if (have[i] === "1") loaded[i] = Math.min(chunkSize, file.size - i * chunkSize);
  }
  const doneBytes = () => loaded.reduce((a, b) => a + b, 0);
  track.lastBytes = doneBytes();
  const persist = () => resumeUpsertUpload({
    id, name: file.name, size: file.size, lastModified: file.lastModified || 0,
    kind: offline ? "offline" : "relay",
    pct: Math.floor(doneBytes() / file.size * 100),
  });
  persist();
  renderResumePrompts();
  const showProgress = () => {
    updateProgress(item, Math.min(doneBytes(), file.size), file.size, track,
      offline ? "离线上传中（传完可关页面，中断可续传）" : "中转上传中（对方边传边下，中断可续传）");
  };
  showProgress();
  // 取消按钮：明确取消才删服务器上的已传部分；普通中断保留 24 小时续传
  let cancelled = false;
  const xhrs = new Set();
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn"; cancelBtn.type = "button";
  cancelBtn.textContent = "取消发送（删掉已传部分）";
  cancelBtn.addEventListener("click", () => {
    cancelled = true;
    for (const x of xhrs) { try { x.abort(); } catch (e) { /* ignore */ } }
  });
  item.appendChild(cancelBtn);
  const uploadChunk = (index) => new Promise((resolve, reject) => {
    const begin = index * chunkSize;
    const blob = file.slice(begin, Math.min(begin + chunkSize, file.size));
    const xhr = new XMLHttpRequest();
    xhrs.add(xhr);
    xhr.open("POST", "/api/send/relay-chunk?room=" + encodeURIComponent(state.room) +
      "&token=" + encodeURIComponent(state.token) +
      "&id=" + encodeURIComponent(id) + "&index=" + index);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) { loaded[index] = ev.loaded; showProgress(); }
    };
    xhr.onload = () => {
      xhrs.delete(xhr);
      let d = null;
      try { d = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        loaded[index] = blob.size;
        showProgress(); persist();
        resolve();
      } else {
        const err = new Error((d && d.error) || ("上传失败（" + xhr.status + "）"));
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => { xhrs.delete(xhr); reject(new Error("网络错误，上传中断")); };
    xhr.onabort = () => { xhrs.delete(xhr); reject(new Error("已取消")); };
    xhr.send(blob);
  });
  const todo = [];
  for (let i = 0; i < chunks; i++) if (have[i] !== "1") todo.push(i);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && !cancelled && next < todo.length) {
      const index = todo[next++];
      let lastErr = null;
      for (let attempt = 0; attempt < 3 && !failure && !cancelled; attempt++) {
        if (state.relayFailed[id]) {
          failure = new Error("对方没法收这个文件：" + state.relayFailed[id]);
          failure.rejected = true;
          break;
        }
        try {
          await uploadChunk(index);
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          if (cancelled) break;
          loaded[index] = 0;
          if (e.status === 410 || e.status === 404 || e.status === 403) break;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      if (lastErr && !failure && !cancelled) failure = lastErr;
    }
  };
  await Promise.all(Array.from({ length: Math.min(UP_PARALLEL, Math.max(1, todo.length)) }, () => worker()));
  cancelBtn.remove();
  if (cancelled) {
    await api("/api/send/relay-abort", {
      room: state.room, token: state.token, id, reason: "发送方取消", cancel: 1,
    }).catch(() => { /* ignore */ });
    resumeRemoveUpload(id);
    renderResumePrompts();
    setItemMeta(item, "已取消，服务器上的已传部分已删除", true);
    const err = new Error("已取消"); err.cancelled = true;
    throw err;
  }
  if (failure) {
    if (failure.rejected || failure.status === 410) {
      resumeRemoveUpload(id);
      renderResumePrompts();
      throw failure;
    }
    // 普通中断：已传部分留在服务器 24 小时，回来重新选这个文件续传
    persist();
    renderResumePrompts();
    setItemMeta(item, "已暂停（已传 " + Math.floor(doneBytes() / file.size * 100) +
      "%）：网络中断了，重新打开页面选这个文件可续传，只补没传完的部分", true);
    failure.paused = true;
    throw failure;
  }
  resumeRemoveUpload(id);
  renderResumePrompts();
  updateProgress(item, file.size, file.size, track,
    offline ? "已存到服务器，另一台打开页面自动下载（保留 24 小时）"
            : "中转上传完成，对方下载完服务器会自动删除");
}

/* ---------- 接收 ---------- */
function opfsAvailable() {
  return !!(navigator.storage && navigator.storage.getDirectory);
}
async function cleanupOpfsTemp(r) {
  if (!r || !r.opfsName) return;
  const name = r.opfsName;
  r.opfsName = null;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name);
  } catch (e) { /* 已删或不支持就算了 */ }
}
async function abortReceiving(r) {
  if (!r) return;
  r.rejected = true;
  if (r.batchTimer) { clearTimeout(r.batchTimer); r.batchTimer = null; }
  r.batch = []; r.batchBytes = 0;
  if (r.writable) {
    try { await r.writable.abort(); } catch (e) { /* ignore */ }
    r.writable = null;
  }
  r.chunks = [];
  await cleanupOpfsTemp(r);
}
// 暂停接收：关掉写通道但保留 OPFS 已下部分 + 续传状态，回来接着下
async function pauseReceiving(r) {
  if (!r) return;
  if (r.batchTimer) { clearTimeout(r.batchTimer); r.batchTimer = null; }
  if (r.writable) {
    try { await r.writable.close(); } catch (e) { /* ignore */ }
    r.writable = null;
  }
}
function dcSend(dc, obj) {
  try {
    if (dc && dc.readyState === "open") dc.send(JSON.stringify(obj));
  } catch (e) { /* ignore */ }
}
// 打开接收落盘通道：预检空间，优先 OPFS 边收边存，无 OPFS 时小文件退回内存。
// 直连和中转边传边下共用；空间不够/浏览器不支持时抛错，调用方决定怎么通知对方。
async function openSink(meta, item, dc, resume) {
  const size = meta.size || 0;
  // 预检剩余空间：estimate 的 quota-usage 是浏览器给本站的可用量。
  // 明确不够（连一份都放不下）就提前拒绝；放得下一份但保存时复制可能需要第二份，只提醒。
  let warning = "";
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est && typeof est.quota === "number" && typeof est.usage === "number") {
        const avail = est.quota - est.usage;
        const already = resume ? bitmapDoneBytes(resume.bitmap, resume.chunkSize, size) : 0;
        if (avail < size - already) {
          throw new Error("接收方剩余空间不够（约剩 " + fmtSize(Math.max(0, avail)) +
            "，文件 " + fmtSize(size) + "），清点空间再发");
        }
        if (avail < size * 2) {
          warning = "接收方空间偏紧，保存时可能需要额外一份空间，注意剩余容量";
        }
      }
    }
  } catch (e) {
    if (e && /^接收方剩余空间不够/.test(e.message || "")) throw e;
    /* estimate 不可用就不拦 */
  }
  const r = {
    id: meta.id, name: meta.name || "文件", size,
    mime: meta.mime || "application/octet-stream",
    chunks: [], received: 0, written: 0, item, dc: dc || null,
    writable: null, fileHandle: null, opfsName: null,
    batch: [], batchBytes: 0, batchTimer: null,
    writeChain: Promise.resolve(), writeError: null, rejected: false,
    lastAckSent: 0,
    start: performance.now(), lastBytes: 0, lastTime: performance.now(), speed: 0,
  };
  // 优先 OPFS 边收边落盘，多 GB 也不占内存；无 OPFS 时小文件退回内存接收
  let useOpfs = false;
  r.resumeBitmap = null;
  r.resumeRestarted = false;
  if (opfsAvailable()) {
    try {
      if (navigator.storage.persist) {
        try { await navigator.storage.persist(); } catch (e) { /* ignore */ }
      }
      const root = await navigator.storage.getDirectory();
      if (resume && resume.opfsName && resume.bitmap) {
        // 续传：打开已下部分校验大小，坏了就干净重下并说明
        try {
          r.fileHandle = await root.getFileHandle(resume.opfsName, { create: false });
          const existing = await r.fileHandle.getFile();
          let maxEnd = 0;
          for (let i = 0; i < resume.bitmap.length; i++) {
            if (resume.bitmap[i] === "1") {
              maxEnd = Math.max(maxEnd, Math.min(size, (i + 1) * resume.chunkSize));
            }
          }
          if (existing.size < maxEnd || existing.size > size) {
            throw new Error("partial size mismatch");
          }
          r.opfsName = resume.opfsName;
          r.writable = await r.fileHandle.createWritable({ keepExistingData: true });
          r.resumeBitmap = resume.bitmap.split("");
          r.received = bitmapDoneBytes(resume.bitmap, resume.chunkSize, size);
          r.written = r.received;
          r.lastBytes = r.received;
          useOpfs = true;
        } catch (e) {
          await deleteOpfsByName(resume.opfsName);
          resumeRemoveDownload(meta.id);
          r.fileHandle = null; r.writable = null; r.opfsName = null;
          r.received = 0; r.written = 0;
          r.resumeRestarted = true;
        }
      }
      if (!useOpfs) {
        r.opfsName = "xiangbox-send-" + Date.now() + "-" +
          Math.random().toString(36).slice(2, 10) + ".tmp";
        r.fileHandle = await root.getFileHandle(r.opfsName, { create: true });
        r.writable = await r.fileHandle.createWritable();
        useOpfs = true;
      }
    } catch (e) {
      r.writable = null; r.fileHandle = null;
      await cleanupOpfsTemp(r);
      useOpfs = false;
    }
  }
  if (!useOpfs && size > MAX_BLOB_FALLBACK) {
    throw new Error("这个浏览器不支持大文件落盘接收（超过 200MB），请用 Chrome 打开这个页面，或改用 LocalSend");
  }
  r.useOpfs = useOpfs;
  r.warning = warning;
  return r;
}
async function startReceiving(meta, dc) {
  const item = makeItem(meta.name || "文件", meta.size || 0, "接收");
  const reject = (reason) => {
    setItemMeta(item, reason, true);
    dcSend(dc, { kind: "file-reject", id: meta.id, reason });
  };
  if (state.receiving && !state.receiving.rejected) {
    reject("对方正在接收另一个文件，请稍后再发");
    return;
  }
  const size = meta.size || 0;
  if (size > MAX_FILE) {
    reject("文件超过 10GB，传不了这么大的文件");
    return;
  }
  // 先占位，防止预检 await 期间第二个 file-meta 插进来
  const placeholder = { id: meta.id, rejected: false, item };
  state.receiving = placeholder;
  const rejectAndClear = (reason) => {
    if (state.receiving === placeholder) state.receiving = null;
    reject(reason);
  };
  let r;
  try {
    r = await openSink(meta, item, dc);
  } catch (e) {
    rejectAndClear(e.message || String(e));
    return;
  }
  const warning = r.warning || "";
  // 速度计时从真正开始接收算，不含空间预检/打开落盘文件的时间
  r.start = performance.now(); r.lastTime = r.start; r.lastBytes = 0;
  state.progressBytes = 0;
  state.progressTime = performance.now();
  state.receiving = r;
  setItemMeta(item, (r.useOpfs ? "直连接收中（边收边存）…" : "直连接收中…") +
    (warning ? " " + warning : ""));
  requestWakeLock();
  dcSend(dc, { kind: "file-ready", id: meta.id, warning });
}
function flushBatch(r) {
  if (r.batchTimer) { clearTimeout(r.batchTimer); r.batchTimer = null; }
  if (!r.batch.length) return;
  const parts = r.batch;
  const bytes = r.batchBytes;
  r.batch = []; r.batchBytes = 0;
  let data;
  if (parts.length === 1) {
    data = parts[0];
  } else {
    data = new Uint8Array(bytes);
    let pos = 0;
    for (const p of parts) { data.set(new Uint8Array(p), pos); pos += p.byteLength; }
  }
  // 串行写：批次顺序即到达顺序；发送方有 ACK 窗口流控，队列不会无限涨
  r.writeChain = r.writeChain.then(async () => {
    if (r.rejected || r.writeError) return;
    try {
      await r.writable.write(data);
      r.written += bytes;
      if (r.written - r.lastAckSent >= WRITE_BATCH) {
        r.lastAckSent = r.written;
        dcSend(r.dc, { kind: "file-ack", id: r.id, received: r.written });
      }
    } catch (e) {
      r.writeError = e;
      setItemMeta(r.item, "接收写入失败（可能空间不够）：" + (e.message || e), true);
      dcSend(r.dc, { kind: "file-cancel", id: r.id, reason: "接收方写入失败，可能空间不够" });
    }
  });
}
function enqueueChunk(r, data) {
  r.received += data.byteLength;
  noteProgress(r.received);
  if (!state.pairChecked) { state.pairChecked = true; updatePairStats(); }
  updateProgress(r.item, r.received, r.size, r, "直连接收中");
  if (r.useOpfs && r.writable) {
    // 攒满 4MB 写一次 OPFS；慢速/尾部不足一批时 200ms 定时刷出，保证 ack 不卡住
    r.batch.push(data);
    r.batchBytes += data.byteLength;
    if (r.batchBytes >= WRITE_BATCH) {
      flushBatch(r);
    } else if (!r.batchTimer) {
      r.batchTimer = setTimeout(() => flushBatch(r), 200);
    }
  } else {
    r.chunks.push(data);
    r.written = r.received;
    if (r.written - r.lastAckSent >= 8 * 1024 * 1024) {
      r.lastAckSent = r.written;
      dcSend(r.dc, { kind: "file-ack", id: r.id, received: r.written });
    }
  }
}
async function cancelReceiving(obj) {
  const r = state.receiving;
  if (!r || (obj && obj.id && r.id !== obj.id)) return;
  state.receiving = null;
  releaseWakeLock();
  setItemMeta(r.item, "对方取消了发送，这个文件没收完", true);
  await abortReceiving(r);
}
async function finishReceiving(obj) {
  const r = state.receiving;
  if (!r || (obj && obj.id && r.id !== obj.id)) return;
  state.receiving = null;
  releaseWakeLock();
  try {
    if (r.useOpfs) flushBatch(r); // 尾部不足一批的先刷出再等写完
    await r.writeChain;
    if (r.writeError) throw r.writeError;
    if (r.received !== r.size) {
      throw new Error("接收不完整（" + fmtSize(r.received) + " / " + fmtSize(r.size) + "）");
    }
    await finishSink(r);
  } catch (e) {
    setItemMeta(r.item, "接收失败：" + (e.message || e) + "，请对方重发", true);
    await abortReceiving(r);
  }
}
// 收完后生成保存按钮（OPFS 临时文件延迟清理），直连/中转共用
async function finishSink(r, doneLabel) {
    resumeRemoveDownload(r.id);
    renderResumePrompts();
    let blob;
    if (r.useOpfs && r.fileHandle) {
      await r.writable.close();
      r.writable = null;
      blob = await r.fileHandle.getFile();
    } else {
      blob = new Blob(r.chunks, { type: r.mime });
      r.chunks = [];
    }
    const url = URL.createObjectURL(blob);
    updateProgress(r.item, r.size, r.size, r, doneLabel || "接收完成，点下面保存");
    const btn = document.createElement("a");
    btn.className = "btn primary";
    btn.textContent = "保存文件";
    btn.href = url;
    btn.download = r.name;
    btn.style.display = "inline-flex";
    btn.style.alignItems = "center";
    let cleanupScheduled = false;
    btn.addEventListener("click", () => {
      if (cleanupScheduled) return;
      cleanupScheduled = true;
      // 保存下载需要时间读临时文件，延迟清理；3 分钟后删 OPFS 临时文件并释放 URL
      setTimeout(async () => {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
        await cleanupOpfsTemp(r);
        btn.remove();
        setItemMeta(r.item, "已保存，临时文件已清理");
      }, 180000);
    });
    r.item.appendChild(btn);
    try { btn.click(); } catch (e) { /* 浏览器拦了就手动点按钮 */ }
}
async function cleanupStaleOpfs() {
  // 清理遗留临时文件：续传状态引用的已下部分绝不删；其余只删 25 小时前的
  if (!opfsAvailable()) return;
  try {
    const keep = new Set(resumeLoad().downloads.map((j) => j.opfsName));
    const root = await navigator.storage.getDirectory();
    const now = Date.now();
    for await (const entry of root.values()) {
      if (keep.has(entry.name)) continue;
      const m = /^xiangbox-send-(\d+)-/.exec(entry.name || "");
      if (m && now - Number(m[1]) > 25 * 3600 * 1000) {
        try { await root.removeEntry(entry.name); } catch (e) { /* ignore */ }
      }
    }
  } catch (e) { /* ignore */ }
}

/* ---------- 中转接收：边传边下 ---------- */
// 对方 relay-start 一通知就开始按序取块：块到服务器就下载写盘，
// 总时间约等于上传、下载两者中慢的那个，不再是两者相加。
// 探测 OPFS 定位写（并行下载乱序落盘的前提）；不支持就退回按序下载
async function probePositionedWrite(r) {
  if (!r.useOpfs || !r.writable) return false;
  try {
    await r.writable.write({ type: "write", position: 0, data: new Uint8Array(0) });
    return true;
  } catch (e) { return false; }
}
function startRelayReceive(obj) {
  if (!obj || !obj.id || state.relayActive[obj.id] || state.relayDoneIds[obj.id]) return;
  if (state.relayFailed[obj.id]) return;
  if (state.relayPausedUntil[obj.id] && Date.now() < state.relayPausedUntil[obj.id]) return;
  state.relayActive[obj.id] = true;
  state.relayChain = state.relayChain
    .then(() => receiveRelay(obj))
    .catch(() => { /* receiveRelay 内部已处理报错展示 */ });
}
async function receiveRelay(obj) {
  const item = makeItem(obj.name || "文件", obj.size || 0, "接收");
  const size = obj.size || 0;
  const chunkSize = obj.chunk_size || 0;
  const chunks = obj.chunks || 0;
  let r = null;
  let cancelled = false;
  state.relayReceiving++;
  requestWakeLock();
  try {
    if (!chunkSize || !chunks) throw new Error("中转文件信息不正确，请对方重发");
    const saved = resumeFindDownload(obj.id);
    const resume = saved && saved.kind === "relay" && saved.size === size &&
      saved.chunkSize === chunkSize ? saved : null;
    try {
      r = await openSink({ id: obj.id, name: obj.name, size }, item, null, resume);
    } catch (e) {
      api("/api/send/relay-abort", {
        room: state.room, token: state.token, id: obj.id, reason: e.message,
      }).catch(() => { /* ignore */ });
      throw e;
    }
    if (r.resumeRestarted) {
      setItemMeta(item, "之前已下的部分不见了/损坏了，重新从头下载…", true);
    }
    r.start = performance.now(); r.lastTime = r.start; r.lastBytes = r.received;
    const resumedPct = size ? Math.floor(r.received / size * 100) : 0;
    setItemMeta(item, (resumedPct > 0
      ? "续传下载中（已下 " + resumedPct + "%，只补没下的部分）…"
      : obj.offline ? "离线文件下载中…" : "中转下载中（边传边下）…") +
      (r.warning ? " " + r.warning : ""));
    // 下载位图：已写盘的块记 1 并持久化，中断后只补缺的
    const bitmap = r.resumeBitmap && r.resumeBitmap.length === chunks
      ? r.resumeBitmap : new Array(chunks).fill("0");
    if (!r.useOpfs) { bitmap.fill("0"); r.received = 0; r.written = 0; }
    const persistDl = () => {
      if (!r.useOpfs || !r.opfsName) return;
      resumeUpsertDownload({
        id: obj.id, name: obj.name, size, chunkSize, chunks,
        bitmap: bitmap.join(""), opfsName: r.opfsName, kind: "relay",
      });
    };
    persistDl();
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn"; cancelBtn.type = "button";
    cancelBtn.textContent = "取消下载（删掉已下部分）";
    cancelBtn.addEventListener("click", async () => {
      cancelled = true;
      state.relayDoneIds[obj.id] = true;
      resumeRemoveDownload(obj.id);
      if (r) await abortReceiving(r);
      api("/api/send/relay-done", {
        room: state.room, token: state.token, id: obj.id,
      }).catch(() => { /* ignore */ });
      setItemMeta(item, "已取消下载，已下部分和服务器上的文件都已删除", true);
      cancelBtn.remove();
    });
    item.appendChild(cancelBtn);
    const ctx = { have: "", haveCount: 0, lastProgress: performance.now() };
    const expectedLen = (i) => Math.min(chunkSize, size - i * chunkSize);
    const fetchChunk = async (index) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (cancelled) throw new Error("已取消");
        try {
          const res = await fetch("/api/send/relay-fetch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              room: state.room, token: state.token, id: obj.id, index,
            }),
          });
          if (!res.ok) {
            let d = null;
            try { d = await res.json(); } catch (e) { /* ignore */ }
            const err = new Error((d && d.error) || ("下载失败（" + res.status + "）"));
            err.status = res.status;
            throw err;
          }
          const buf = await res.arrayBuffer();
          if (buf.byteLength !== expectedLen(index)) {
            throw new Error("下载的分块不完整，请对方重发");
          }
          ctx.lastProgress = performance.now();
          return buf;
        } catch (e) {
          lastErr = e;
          if (e.status === 410 || e.status === 404 || e.status === 401) throw e;
          await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
        }
      }
      throw lastErr;
    };
    const positioned = r.useOpfs ? await probePositionedWrite(r) : false;
    if (!r.useOpfs) r.chunks = new Array(chunks);
    let writeChain = Promise.resolve();
    const writeAt = (index, buf) => {
      writeChain = writeChain.then(async () => {
        if (cancelled) return;
        if (r.useOpfs && r.writable) {
          await r.writable.write({ type: "write", position: index * chunkSize, data: buf });
        } else {
          r.chunks[index] = buf;
        }
        bitmap[index] = "1";
        persistDl();
        r.received += buf.byteLength;
        r.written = r.received;
        updateProgress(item, r.received, size, r,
          obj.offline ? "离线文件下载中（并行）" : "中转下载中（边传边下·并行）");
      });
      return writeChain;
    };
    if (r.useOpfs && !positioned) {
      // 老浏览器无定位写：只能按序下；有续传进度时干净重下并说明
      if (r.received > 0) {
        setItemMeta(item, "这个浏览器不支持断点续传落盘，重新从头下载…", true);
        await abortReceiving(r);
        resumeRemoveDownload(obj.id);
        r = await openSink({ id: obj.id, name: obj.name, size }, item, null, null);
        bitmap.fill("0");
        persistDl();
      }
      const fetchWhenReady = async (index) => {
        while (ctx.have[index] !== "1") {
          if (cancelled) throw new Error("已取消");
          if (state.relayFailed[obj.id]) throw new Error("对方取消了发送：" + state.relayFailed[obj.id]);
          const st = await api("/api/send/relay-status", { room: state.room, token: state.token, id: obj.id });
          if (st.state === "failed") throw new Error("对方上传中断，这个文件没传完，请对方重发");
          ctx.have = st.have || "";
          if (st.have_count > ctx.haveCount) { ctx.haveCount = st.have_count; ctx.lastProgress = performance.now(); }
          if (ctx.have[index] === "1") break;
          if (performance.now() - ctx.lastProgress > 180000) throw new Error("对方上传长时间没进展，可能已断开");
          await new Promise((res) => setTimeout(res, 400));
        }
        return fetchChunk(index);
      };
      let pending = fetchWhenReady(0);
      for (let i = 0; i < chunks; i++) {
        const buf = await pending;
        pending = i + 1 < chunks ? fetchWhenReady(i + 1) : null;
        if (pending) pending.catch(() => {});
        await r.writable.write(buf);
        bitmap[i] = "1"; persistDl();
        r.received += buf.byteLength; r.written = r.received;
        updateProgress(item, r.received, size, r, obj.offline ? "离线文件下载中" : "中转下载中（边传边下）");
      }
    } else {
      const claimed = new Set();
      for (let i = 0; i < chunks; i++) if (bitmap[i] === "1") claimed.add(i);
      let failure = null;
      let statusPromise = null, statusAt = 0;
      const refreshStatus = async () => {
        if (statusPromise) return statusPromise;
        if (performance.now() - statusAt < 100) return null;
        statusAt = performance.now();
        statusPromise = api("/api/send/relay-status", { room: state.room, token: state.token, id: obj.id })
          .then((st) => {
            if (st.state === "failed") throw new Error("对方上传中断，这个文件没传完，请对方重发");
            ctx.have = st.have || "";
            if (st.have_count > ctx.haveCount) { ctx.haveCount = st.have_count; ctx.lastProgress = performance.now(); }
          })
          .finally(() => { statusPromise = null; });
        return statusPromise;
      };
      const claim = async () => {
        while (!failure && !cancelled) {
          if (state.relayFailed[obj.id]) throw new Error("对方取消了发送：" + state.relayFailed[obj.id]);
          for (let i = 0; i < chunks; i++) {
            if (ctx.have[i] === "1" && !claimed.has(i)) { claimed.add(i); return i; }
          }
          if (claimed.size >= chunks) return -1;
          await refreshStatus();
          let any = false;
          for (let i = 0; i < chunks; i++) if (ctx.have[i] === "1" && !claimed.has(i)) { any = true; break; }
          if (!any) {
            if (performance.now() - ctx.lastProgress > 180000) {
              throw new Error("对方上传长时间没进展，可能已断开");
            }
            await new Promise((res) => setTimeout(res, 100));
          }
        }
        return -1;
      };
      // 10 路并行取块，信用额度限制内存里最多攒 12 块（48MB）
      let credits = 12;
      const creditWaiters = [];
      const acquire = () => credits > 0
        ? (credits--, Promise.resolve())
        : new Promise((res) => creditWaiters.push(res));
      const release = () => {
        const w = creditWaiters.shift();
        if (w) w(); else credits++;
      };
      const dlWorker = async () => {
        while (!failure && !cancelled) {
          let index;
          try { index = await claim(); } catch (e) { failure = failure || e; return; }
          if (index < 0) return;
          await acquire();
          try {
            const buf = await fetchChunk(index);
            writeAt(index, buf).then(release, (e) => { failure = failure || e; release(); });
          } catch (e) { release(); failure = failure || e; return; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(DL_PARALLEL, chunks) }, () => dlWorker()));
      await writeChain;
      if (failure) throw failure;
    }
    if (cancelled) return;
    if (r.received !== size) {
      throw new Error("接收不完整（" + fmtSize(r.received) + " / " + fmtSize(size) + "）");
    }
    cancelBtn.remove();
    await finishSink(r, obj.offline ? "离线文件接收完成，点下面保存" : "中转接收完成，点下面保存");
    state.relayDoneIds[obj.id] = true;
    api("/api/send/relay-done", {
      room: state.room, token: state.token, id: obj.id,
    }).catch(() => { /* 删不掉也会在 24 小时后过期清理 */ });
  } catch (e) {
    if (cancelled) {
      // 取消按钮已处理清理
    } else if (e.status === 401) {
      if (r) await pauseReceiving(r);
      setItemMeta(item, "连接已断开，重新连接后会自动续传下载", true);
    } else if (e.status === 410 || e.status === 404 || state.relayFailed[obj.id]) {
      if (r) await abortReceiving(r);
      resumeRemoveDownload(obj.id);
      setItemMeta(item, "中转接收失败：" + (e.message || e), true);
      state.relayDoneIds[obj.id] = true;
    } else {
      // 网络中断等：保留已下部分，可续传；15 秒后轮询会自动重试，也可手动继续
      if (r) await pauseReceiving(r);
      const pct = size && r ? Math.floor(r.received / size * 100) : 0;
      setItemMeta(item, "已暂停（已下 " + pct + "%）：下载中断了，可续传，只补没下的部分", true);
      state.relayPausedUntil[obj.id] = Date.now() + 15000;
      const go = document.createElement("button");
      go.className = "btn primary"; go.type = "button";
      go.textContent = "继续下载";
      go.addEventListener("click", () => {
        go.remove(); item.remove();
        delete state.relayPausedUntil[obj.id];
        startRelayReceive(obj);
      });
      item.appendChild(go);
    }
  } finally {
    delete state.relayActive[obj.id];
    state.relayReceiving--;
    releaseWakeLock();
  }
}

function showRelayFile(obj) {
  const item = makeItem(obj.name || "文件", obj.size || 0, "接收");
  setItemMeta(item, "对方已通过服务器中转发送，1 小时内下载，下载后服务器自动删除");
  const btn = document.createElement("button");
  btn.className = "btn primary";
  btn.type = "button";
  btn.textContent = "下载文件";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const d = await api("/api/send/relay-ticket", {
        room: state.room, token: state.token, id: obj.id,
      });
      const a = document.createElement("a");
      a.href = d.download_url;
      a.download = obj.name || "";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setItemMeta(item, "正在下载，下载完成后服务器上的文件会自动删除");
      btn.textContent = "重新下载";
      btn.disabled = false;
    } catch (e) {
      setItemMeta(item, "下载失败：" + e.message, true);
      btn.disabled = false;
    }
  });
  item.appendChild(btn);
}

/* ---------- 文字 ---------- */
function showText(from, text) {
  const box = document.createElement("div");
  box.className = "item";
  const head = document.createElement("div");
  head.className = "msg-from";
  head.textContent = from + " 发来的文字";
  const body = document.createElement("div");
  body.className = "msg-text";
  body.textContent = text;
  box.appendChild(head);
  box.appendChild(body);
  if (from === "对方") {
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.type = "button";
    btn.textContent = "复制这段文字";
    btn.addEventListener("click", () => copyText(text, "文字已复制"));
    box.appendChild(btn);
  }
  els.messageList.prepend(box);
}
async function sendText() {
  const text = els.textInput.value.trim();
  if (!text) return;
  if (!state.paired) {
    // 另一台没开：文字先存服务器，对方打开页面自动收到（保留 24 小时）
    if (!state.joined) {
      setStatus(els.transferStatus, "还没连上服务器，等一下再发", true);
      return;
    }
    try {
      await api("/api/send/inbox-text", { room: state.room, token: state.token, text });
      showText("我", text);
      setStatus(els.transferStatus, "已存到服务器，另一台打开页面就会收到");
      els.textInput.value = "";
    } catch (e) {
      setStatus(els.transferStatus, "发送失败：" + e.message, true);
    }
    return;
  }
  if (state.mode === "p2p" && state.dc && state.dc.readyState === "open") {
    state.dc.send(JSON.stringify({ kind: "text", text }));
  } else {
    signal({ kind: "text", text });
  }
  showText("我", text);
  els.textInput.value = "";
}

/* ---------- UI 小件 ---------- */
function makeItem(name, size, direction) {
  const item = document.createElement("div");
  item.className = "item";
  const head = document.createElement("div");
  head.className = "item-head";
  const nameEl = document.createElement("div");
  nameEl.className = "item-name";
  nameEl.textContent = direction + " · " + name;
  const sizeEl = document.createElement("div");
  sizeEl.className = "item-size";
  sizeEl.textContent = fmtSize(size);
  head.appendChild(nameEl);
  head.appendChild(sizeEl);
  const bar = document.createElement("div");
  bar.className = "bar";
  const fill = document.createElement("div");
  fill.className = "bar-fill";
  bar.appendChild(fill);
  const meta = document.createElement("div");
  meta.className = "item-meta";
  item.appendChild(head);
  item.appendChild(bar);
  item.appendChild(meta);
  item._fill = fill;
  item._meta = meta;
  els.transferList.prepend(item);
  return item;
}
function setItemMeta(item, msg, isError) {
  item._meta.textContent = msg;
  item._meta.classList.toggle("error", !!isError);
}
function updateProgress(item, done, total, track, label) {
  const now = performance.now();
  // 高速传输时每 64KB 刷一次 DOM 会拖慢主线程；进度 UI 最多 5 次/秒，完成时必刷
  if (track && done < total && track.lastUi && now - track.lastUi < 200) return;
  if (track) track.lastUi = now;
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 100;
  item._fill.style.width = pct.toFixed(1) + "%";
  if (track && now - track.lastTime >= 300) {
    const inst = ((done - track.lastBytes) * 1000) / (now - track.lastTime);
    track.speed = track.speed ? track.speed * 0.6 + inst * 0.4 : inst;
    track.lastBytes = done;
    track.lastTime = now;
  }
  const speed = track && done < total ? fmtSpeed(track.speed) : "";
  setItemMeta(item,
    (label || "") + " " + pct.toFixed(0) + "% · " + fmtSize(done) + " / " + fmtSize(total) +
    (speed ? " · " + speed : ""));
}
async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch (e) { /* 不支持就算了 */ }
}
function releaseWakeLock() {
  if (state.wakeLock && !state.sending && !state.receiving && !state.relayReceiving) {
    try { state.wakeLock.release(); } catch (e) { /* ignore */ }
    state.wakeLock = null;
  }
}

/* ---------- 事件 ---------- */
els.dropZone.addEventListener("click", () => els.fileInput.click());
els.dropZone.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); els.fileInput.click(); }
});
els.fileInput.addEventListener("change", () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = "";
});
["dragenter", "dragover"].forEach((name) =>
  els.dropZone.addEventListener(name, (ev) => { ev.preventDefault(); els.dropZone.classList.add("drag"); }));
["dragleave", "drop"].forEach((name) =>
  els.dropZone.addEventListener(name, (ev) => { ev.preventDefault(); els.dropZone.classList.remove("drag"); }));
els.dropZone.addEventListener("drop", (ev) => addFiles(ev.dataTransfer.files));
els.sendTextBtn.addEventListener("click", sendText);
// 中转/离线/网盘都能断点续传，关页面不再弹拦截提示
function sendLeave() {
  if (!state.joined || !state.room || !state.token) return;
  if (state.leaveSentFor === state.token) return;
  state.leaveSentFor = state.token;
  const payload = JSON.stringify({ room: state.room, token: state.token });
  if (navigator.sendBeacon) {
    navigator.sendBeacon("/api/send/leave", new Blob([payload], { type: "application/json" }));
  } else {
    fetch("/api/send/leave", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: payload, keepalive: true,
    }).catch(() => { /* ignore */ });
  }
}
window.addEventListener("pagehide", sendLeave);
window.addEventListener("beforeunload", sendLeave);

/* ---------- 私人网盘 ---------- */
const drive = {
  hasPassword: false, authed: false, checked: false,
  files: [], folders: [], currentFolder: "", search: "", sort: "date",
  view: "list", category: "all", selectMode: false, selected: new Set(), selectedFolders: new Set(),
  els: {
    card: $("driveCard"), auth: $("driveAuth"), main: $("driveMain"),
    hint: $("driveAuthHint"), pw: $("drivePassword"), pw2: $("drivePassword2"),
    authBtn: $("driveAuthBtn"), usageText: $("driveUsageText"),
    usageFill: $("driveUsageFill"), drop: $("driveDropZone"),
    input: $("driveFileInput"), uploadList: $("driveUploadList"),
    list: $("driveList"), status: $("driveStatus"),
  },
};
function driveSetStatus(msg, isError) { setStatus(drive.els.status, msg, isError); }
async function driveApi(path, body) { return api(path, body || {}); }
function driveShowUsage(d) {
  if (!d || typeof d.usage !== "number") return;
  const pct = Math.min(100, (d.usage / d.quota) * 100);
  drive.els.usageFill.style.width = pct.toFixed(1) + "%";
  drive.els.usageText.textContent =
    "已用 " + fmtSize(d.usage) + " / " + fmtSize(d.quota);
}
async function driveCheck() {
  try {
    const res = await fetch("/api/drive/status");
    const d = await res.json();
    drive.hasPassword = !!d.has_password;
    drive.authed = !!d.authed;
    drive.checked = true;
    driveShowUsage(d);
    driveRenderAuth();
    if (drive.authed) driveLoadList();
  } catch (e) {
    drive.els.hint.textContent = "网盘连接失败，刷新页面再试";
  }
}
function driveRenderAuth() {
  drive.els.auth.hidden = drive.authed;
  drive.els.main.hidden = !drive.authed;
  if (!drive.authed) {
    if (drive.hasPassword) {
      drive.els.hint.textContent = "输入网盘密码登录";
      drive.els.pw2.hidden = true;
      drive.els.authBtn.textContent = "登录网盘";
      drive.els.pw.autocomplete = "current-password";
    } else {
      drive.els.hint.textContent = "第一次用网盘，先设置一个密码（至少 6 位），以后手机电脑都用这个密码登录";
      drive.els.pw2.hidden = false;
      drive.els.authBtn.textContent = "设置密码并进入网盘";
      drive.els.pw.autocomplete = "new-password";
    }
  }
}
async function driveAuthSubmit() {
  const pw = drive.els.pw.value;
  if (!pw || pw.length < 6) {
    drive.els.hint.textContent = "密码至少 6 位";
    return;
  }
  if (!drive.hasPassword && pw !== drive.els.pw2.value) {
    drive.els.hint.textContent = "两次输入的密码不一样，再检查一下";
    return;
  }
  drive.els.authBtn.disabled = true;
  drive.els.hint.textContent = "验证中…";
  try {
    await driveApi(drive.hasPassword ? "/api/drive/login" : "/api/drive/setup",
      { password: pw });
    drive.hasPassword = true;
    drive.authed = true;
    drive.els.pw.value = ""; drive.els.pw2.value = "";
    driveRenderAuth();
    driveLoadList();
  } catch (e) {
    drive.els.hint.textContent = e.message;
  } finally {
    drive.els.authBtn.disabled = false;
  }
}
function driveFmtDate(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
    " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
function driveIsImage(name) { return /\.(jpe?g|png|gif|webp)$/i.test(name); }
function driveIsVideo(name) { return /\.(mp4|webm|mov)$/i.test(name); }
async function driveLoadList() {
  try {
    const res = await fetch("/api/drive/list");
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "加载失败");
    driveShowUsage(d);
    drive.files = d.files || [];
    drive.folders = d.folders || [];
    if (drive.currentFolder &&
        !drive.folders.some((f) => f.id === drive.currentFolder)) {
      drive.currentFolder = "";
    }
    renderResumePrompts();
    driveRenderList();
  } catch (e) {
    if (/登录/.test(e.message)) {
      drive.authed = false;
      driveRenderAuth();
    }
    driveSetStatus("加载列表失败：" + e.message, true);
  }
}
function driveFolderPath(id) {
  const parts = [];
  let cur = id;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const f = drive.folders.find((x) => x.id === cur);
    if (!f) break;
    parts.unshift(f);
    cur = f.parent || "";
  }
  return parts;
}
function driveFileKind(name) {
  const n = name.toLowerCase();
  if (/\.(jpe?g|png|gif|webp|bmp|svg|heic|avif)$/.test(n)) return "image";
  if (/\.(mp4|webm|mov|mkv|avi|m4v)$/.test(n)) return "video";
  if (/\.(mp3|wav|flac|m4a|ogg|aac)$/.test(n)) return "audio";
  if (/\.pdf$/.test(n)) return "pdf";
  if (/\.(zip|rar|7z|tar|gz|xz)$/.test(n)) return "zip";
  if (/\.apk$/.test(n)) return "apk";
  if (/\.(txt|md|log|json|csv|xml|html?|js|css|py|c|cpp|java|sh|pl)$/.test(n)) return "text";
  if (/\.(docx?|xlsx?|pptx?|odt|rtf|epub)$/.test(n)) return "doc";
  return "other";
}
function driveKindLabel(kind, name) {
  const ext = (name.split(".").pop() || "").toUpperCase().slice(0, 4);
  return { image: "图片", video: "视频", audio: "音频", pdf: "PDF", zip: "压缩包",
    apk: "APK", text: ext || "文本", doc: ext || "文档", other: ext || "文件" }[kind] || "文件";
}
const DRIVE_ICONS = {
  folder: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" opacity=".92"/><path d="M3 10h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="#fff" opacity=".28"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17 4.5-4 3 2.5L16 12l3 3"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="3"/><path d="m10.5 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/></svg>',
  zip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
  apk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 11h5M10 15h5"/></svg>',
  other: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/></svg>',
};
function driveIconTile(kind, file) {
  const tile = document.createElement("span");
  tile.className = "dfile-ico t-" + kind;
  if (kind === "image" && file) {
    const img = document.createElement("img");
    img.loading = "lazy"; img.alt = "";
    img.src = "/api/drive/thumb?id=" + encodeURIComponent(file.id);
    img.addEventListener("error", () => { img.remove(); tile.innerHTML = DRIVE_ICONS.image; });
    tile.appendChild(img);
  } else {
    tile.innerHTML = DRIVE_ICONS[kind] || DRIVE_ICONS.other;
  }
  return tile;
}
function driveCloseSheet() { const w = $("driveSheetWrap"); if (w) w.hidden = true; }
function driveOpenSheet(title, actions) {
  const wrap = $("driveSheetWrap"), box = $("driveSheetActions");
  if (!wrap || !box) return;
  $("driveSheetTitle").textContent = title;
  box.innerHTML = "";
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = a.label;
    if (a.danger) b.className = "danger";
    b.addEventListener("click", () => { driveCloseSheet(); a.fn(); });
    box.appendChild(b);
  }
  wrap.hidden = false;
}
function driveDownloadFile(f) {
  if (f.size >= 8 * 1024 * 1024 && opfsAvailable()) {
    driveParallelDownload(f, { disabled: false });
    return;
  }
  const a = document.createElement("a");
  a.href = "/api/drive/download?id=" + encodeURIComponent(f.id);
  a.download = f.name;
  document.body.appendChild(a); a.click(); a.remove();
}
function driveMoveSheet(files, done) {
  const actions = [{ label: "网盘根目录", fn: () => driveMoveFiles(files, "", done) }];
  for (const folder of drive.folders) {
    actions.push({
      label: driveFolderPath(folder.id).map((x) => x.name).join(" / "),
      fn: () => driveMoveFiles(files, folder.id, done),
    });
  }
  driveOpenSheet("移动到…", actions);
}
async function driveMoveFiles(files, target, done) {
  try {
    for (const f of files) await driveApi("/api/drive/move", { id: f.id, folder: target });
    driveSetStatus("已移动 " + files.length + " 个文件");
    if (done) done();
    driveLoadList();
  } catch (e) { driveSetStatus("移动失败：" + e.message, true); }
}
function driveFileSheet(f) {
  const savedDl = resumeFindDownload(f.id);
  const dlLabel = savedDl && savedDl.kind === "drive"
    ? "继续下载（已下 " + Math.floor(bitmapDoneBytes(savedDl.bitmap, savedDl.chunkSize, f.size) / f.size * 100) + "%）"
    : "下载";
  const actions = [
    { label: dlLabel, fn: () => driveDownloadFile(f) },
    { label: "预览", fn: () => window.open("/api/drive/preview?id=" + encodeURIComponent(f.id), "_blank") },
    { label: f.has_share ? "重新生成分享链接" : "分享", fn: () => {
      driveOpenSheet("分享有效期", [[1, "1 天"], [7, "7 天"], [30, "30 天"], [0, "不过期"]].map(([days, label]) => ({
        label, fn: async () => {
          try {
            const d = await driveApi("/api/drive/share", { id: f.id, days });
            const url = location.origin + d.share_url;
            await copyText(url, "");
            driveSetStatus("分享链接已复制：" + url);
            driveLoadList();
          } catch (e) { driveSetStatus("分享失败：" + e.message, true); }
        },
      })));
    } },
  ];
  if (f.has_share) actions.push({ label: "取消分享", fn: async () => {
    try {
      await driveApi("/api/drive/unshare", { id: f.id });
      driveSetStatus("已取消分享，旧链接失效了");
      driveLoadList();
    } catch (e) { driveSetStatus("取消分享失败：" + e.message, true); }
  } });
  actions.push(
    { label: "重命名", fn: async () => {
      const name = prompt("新文件名", f.name);
      if (!name || name === f.name) return;
      try { await driveApi("/api/drive/rename", { id: f.id, name }); driveLoadList(); }
      catch (e) { driveSetStatus("重命名失败：" + e.message, true); }
    } },
    { label: "移动到…", fn: () => driveMoveSheet([f]) },
    { label: "删除", danger: true, fn: async () => {
      if (!confirm("确定删除「" + f.name + "」吗？删了就找不回来了")) return;
      try {
        const d = await driveApi("/api/drive/delete", { id: f.id });
        driveShowUsage(d);
        drive.selected.delete(f.id);
        driveSetStatus("已删除 " + f.name);
        driveLoadList();
      } catch (e) { driveSetStatus("删除失败：" + e.message, true); }
    } },
  );
  driveOpenSheet(f.name, actions);
}
function driveFolderSheet(folder) {
  driveOpenSheet(folder.name, [
    { label: "打开", fn: () => { drive.currentFolder = folder.id; driveRenderList(); } },
    { label: "重命名", fn: async () => {
      const name = prompt("文件夹新名字", folder.name);
      if (!name || name === folder.name) return;
      try { await driveApi("/api/drive/folder-rename", { id: folder.id, name }); driveLoadList(); }
      catch (e) { driveSetStatus("重命名失败：" + e.message, true); }
    } },
    { label: "删除文件夹", danger: true, fn: async () => {
      if (!confirm("确定删除文件夹「" + folder.name + "」吗？里面的文件和子文件夹会一起删掉，找不回来")) return;
      try {
        await driveApi("/api/drive/folder-delete", { id: folder.id });
        drive.selectedFolders.delete(folder.id);
        driveSetStatus("已删除文件夹 " + folder.name);
        driveLoadList();
      } catch (e) { driveSetStatus("删除失败：" + e.message, true); }
    } },
  ]);
}
function driveSetSelectMode(on) {
  drive.selectMode = on;
  if (!on) { drive.selected.clear(); drive.selectedFolders.clear(); }
  driveRenderList();
}
function driveUpdateZipBtn() {
  const n = drive.selected.size + drive.selectedFolders.size;
  const bar = $("driveSelBar");
  if (bar) bar.hidden = !drive.selectMode;
  const count = $("driveSelCount");
  if (count) count.textContent = "已选 " + n + " 项";
  const zip = $("driveZipBtn");
  if (zip) zip.disabled = n === 0;
  const selBtn = $("driveSelectBtn");
  if (selBtn) selBtn.textContent = drive.selectMode ? "完成" : "多选";
}
function driveAttachLongPress(el, onLong) {
  let timer = null, fired = false;
  el.addEventListener("pointerdown", () => {
    fired = false;
    timer = setTimeout(() => { fired = true; onLong(); }, 520);
  });
  const clear = () => { if (timer) clearTimeout(timer); timer = null; };
  el.addEventListener("pointerup", clear);
  el.addEventListener("pointerleave", clear);
  el.addEventListener("pointercancel", clear);
  el.addEventListener("click", (ev) => {
    if (fired) { ev.preventDefault(); ev.stopPropagation(); fired = false; }
  }, true);
}
function driveRenderList() {
  const list = drive.els.list;
  list.innerHTML = "";
  list.className = drive.view === "grid" ? "drive-files drive-files-grid" : "drive-files";
  const countEl = $("driveCountText");
  if (countEl) countEl.textContent = drive.files.length + " 个文件 · " + drive.folders.length + " 个文件夹";
  // 分类高亮 + 视图分段
  document.querySelectorAll("#driveCats .drive-cat").forEach((b) =>
    b.classList.toggle("active", b.dataset.cat === drive.category));
  const lv = $("driveViewListBtn"), gv = $("driveViewGridBtn");
  if (lv) lv.classList.toggle("active", drive.view === "list");
  if (gv) gv.classList.toggle("active", drive.view === "grid");
  // 面包屑 chips
  const bc = $("driveBreadcrumb");
  if (bc) {
    bc.innerHTML = "";
    const rootBtn = document.createElement("button");
    rootBtn.type = "button"; rootBtn.className = "crumb-chip" + (!drive.currentFolder ? " active" : "");
    rootBtn.textContent = "全部文件";
    rootBtn.addEventListener("click", () => {
      drive.currentFolder = ""; drive.search = ""; drive.category = "all";
      const inp = $("driveSearch"); if (inp) inp.value = "";
      driveRenderList();
    });
    bc.appendChild(rootBtn);
    for (const f of driveFolderPath(drive.currentFolder)) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "crumb-chip" + (f.id === drive.currentFolder ? " active" : "");
      b.textContent = f.name;
      b.addEventListener("click", () => { drive.currentFolder = f.id; drive.category = "all"; driveRenderList(); });
      bc.appendChild(b);
    }
    const note = drive.search ? "搜索「" + drive.search + "」" :
      drive.category !== "all" ? { image: "图片", video: "视频", doc: "文档", audio: "音频", other: "其他" }[drive.category] + "（全部文件夹）" : "";
    if (note) {
      const chip = document.createElement("span");
      chip.className = "crumb-chip note"; chip.textContent = note;
      bc.appendChild(chip);
    }
  }
  const q = drive.search.trim().toLowerCase();
  const cat = drive.category;
  const inCat = (f) => {
    if (cat === "all") return true;
    const k = driveFileKind(f.name);
    if (cat === "doc") return ["doc", "pdf", "text"].includes(k);
    if (cat === "other") return ["zip", "apk", "other"].includes(k);
    return k === cat;
  };
  const global = !!q || cat !== "all";
  let folders = global ? [] : drive.folders.filter((f) => (f.parent || "") === drive.currentFolder);
  let files = drive.files.filter((f) => (global || (f.folder || "") === drive.currentFolder) &&
    (!q || f.name.toLowerCase().includes(q)) && inCat(f));
  const by = {
    date: (a, b) => (b.created || 0) - (a.created || 0),
    size: (a, b) => (b.size || 0) - (a.size || 0),
    name: (a, b) => a.name.localeCompare(b.name, "zh"),
  }[drive.sort] || (() => 0);
  folders = folders.slice().sort((a, b) => a.name.localeCompare(b.name, "zh"));
  files = files.slice().sort(by);
  if (!folders.length && !files.length) {
    const empty = document.createElement("div");
    empty.className = "drive-empty";
    empty.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.2 8.6 4.5 4.5 0 0 0 7 18z"/><path d="M12 12v6m0-6-2 2m2-2 2 2"/></svg>';
    const t = document.createElement("div");
    t.className = "drive-empty-title";
    t.textContent = q ? "没搜到这个文件" : cat !== "all" ? "这一类还没有文件" : "这里还是空的";
    const s = document.createElement("div");
    s.className = "drive-empty-sub";
    s.textContent = q || cat !== "all" ? "换个关键词或分类看看" : "把文件传上来，手机电脑都能看";
    empty.appendChild(t); empty.appendChild(s);
    if (!q && cat === "all") {
      const up = document.createElement("button");
      up.type = "button"; up.className = "btn primary"; up.textContent = "上传文件";
      up.addEventListener("click", () => drive.els.input.click());
      empty.appendChild(up);
    }
    list.appendChild(empty);
    driveUpdateZipBtn();
    return;
  }
  const makeCheck = (checked, label, onChange) => {
    const check = document.createElement("input");
    check.type = "checkbox"; check.className = "select-box dfile-check";
    check.checked = checked;
    check.setAttribute("aria-label", label);
    check.addEventListener("click", (ev) => ev.stopPropagation());
    check.addEventListener("change", () => onChange(check.checked));
    return check;
  };
  const makeMore = (fn) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "dfile-more"; b.textContent = "⋯";
    b.setAttribute("aria-label", "更多操作");
    b.addEventListener("click", (ev) => { ev.stopPropagation(); fn(); });
    return b;
  };
  for (const folder of folders) {
    const count = drive.files.filter((f) => (f.folder || "") === folder.id).length;
    const subCount = drive.folders.filter((f) => (f.parent || "") === folder.id).length;
    const metaText = (count + subCount) + " 项" + (folder.created ? " · " + driveFmtDate(folder.created) : "");
    let el;
    if (drive.view === "grid") {
      el = document.createElement("div"); el.className = "dgrid-card";
      el.appendChild(driveIconTile("folder", null));
      const nm = document.createElement("div"); nm.className = "dgrid-name"; nm.textContent = folder.name;
      const mt = document.createElement("div"); mt.className = "dgrid-meta"; mt.textContent = metaText;
      el.appendChild(nm); el.appendChild(mt);
      el.appendChild(makeMore(() => driveFolderSheet(folder)));
      if (drive.selectMode) el.appendChild(makeCheck(drive.selectedFolders.has(folder.id), "选择文件夹 " + folder.name, (on) => {
        if (on) drive.selectedFolders.add(folder.id); else drive.selectedFolders.delete(folder.id);
        driveUpdateZipBtn(); el.classList.toggle("selected", on);
      }));
      el.classList.toggle("selected", drive.selectedFolders.has(folder.id));
    } else {
      el = document.createElement("div"); el.className = "dfile-row";
      if (drive.selectMode) el.appendChild(makeCheck(drive.selectedFolders.has(folder.id), "选择文件夹 " + folder.name, (on) => {
        if (on) drive.selectedFolders.add(folder.id); else drive.selectedFolders.delete(folder.id);
        driveUpdateZipBtn(); el.classList.toggle("selected", on);
      }));
      el.appendChild(driveIconTile("folder", null));
      const mid = document.createElement("div"); mid.className = "dfile-mid";
      const nm = document.createElement("div"); nm.className = "dfile-name"; nm.textContent = folder.name;
      const mt = document.createElement("div"); mt.className = "dfile-meta"; mt.textContent = metaText;
      mid.appendChild(nm); mid.appendChild(mt);
      el.appendChild(mid);
      el.appendChild(makeMore(() => driveFolderSheet(folder)));
      el.classList.toggle("selected", drive.selectedFolders.has(folder.id));
    }
    el.addEventListener("click", () => {
      if (drive.selectMode) {
        const on = !drive.selectedFolders.has(folder.id);
        if (on) drive.selectedFolders.add(folder.id); else drive.selectedFolders.delete(folder.id);
        driveRenderList();
        return;
      }
      drive.currentFolder = folder.id;
      driveRenderList();
    });
    driveAttachLongPress(el, () => {
      if (!drive.selectMode) { drive.selectedFolders.add(folder.id); driveSetSelectMode(true); }
    });
    list.appendChild(el);
  }
  for (const f of files) {
    const kind = driveFileKind(f.name);
    const folderPath = global && f.folder
      ? driveFolderPath(f.folder).map((x) => x.name).join("/") + " · " : "";
    const metaText = folderPath + driveFmtDate(f.created) + " · " + fmtSize(f.size) +
      (f.has_share ? " · 已分享" : "");
    let el;
    if (drive.view === "grid") {
      el = document.createElement("div"); el.className = "dgrid-card";
      const tile = driveIconTile(kind, f);
      tile.classList.add("dgrid-thumb");
      el.appendChild(tile);
      const badge = document.createElement("span");
      badge.className = "dgrid-badge"; badge.textContent = driveKindLabel(kind, f.name);
      el.appendChild(badge);
      const nm = document.createElement("div"); nm.className = "dgrid-name"; nm.textContent = f.name;
      const mt = document.createElement("div"); mt.className = "dgrid-meta"; mt.textContent = fmtSize(f.size);
      el.appendChild(nm); el.appendChild(mt);
      el.appendChild(makeMore(() => driveFileSheet(f)));
      if (drive.selectMode) el.appendChild(makeCheck(drive.selected.has(f.id), "选择 " + f.name, (on) => {
        if (on) drive.selected.add(f.id); else drive.selected.delete(f.id);
        driveUpdateZipBtn(); el.classList.toggle("selected", on);
      }));
      el.classList.toggle("selected", drive.selected.has(f.id));
    } else {
      el = document.createElement("div"); el.className = "dfile-row";
      if (drive.selectMode) el.appendChild(makeCheck(drive.selected.has(f.id), "选择 " + f.name, (on) => {
        if (on) drive.selected.add(f.id); else drive.selected.delete(f.id);
        driveUpdateZipBtn(); el.classList.toggle("selected", on);
      }));
      el.appendChild(driveIconTile(kind, f));
      const mid = document.createElement("div"); mid.className = "dfile-mid";
      const nm = document.createElement("div"); nm.className = "dfile-name"; nm.textContent = f.name;
      const mt = document.createElement("div"); mt.className = "dfile-meta"; mt.textContent = metaText;
      mid.appendChild(nm); mid.appendChild(mt);
      el.appendChild(mid);
      el.appendChild(makeMore(() => driveFileSheet(f)));
      el.classList.toggle("selected", drive.selected.has(f.id));
    }
    el.addEventListener("click", () => {
      if (drive.selectMode) {
        const on = !drive.selected.has(f.id);
        if (on) drive.selected.add(f.id); else drive.selected.delete(f.id);
        driveRenderList();
        return;
      }
      window.open("/api/drive/preview?id=" + encodeURIComponent(f.id), "_blank");
    });
    driveAttachLongPress(el, () => {
      if (!drive.selectMode) { drive.selected.add(f.id); driveSetSelectMode(true); }
    });
    list.appendChild(el);
  }
  driveUpdateZipBtn();
}
async function driveParallelDownload(f, btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  const item = driveMakeUploadItem(f.name, f.size);
  item.querySelector(".item-name").textContent = "下载 · " + f.name;
  const size = f.size;
  const seg = 4 * 1024 * 1024;
  const segs = Math.ceil(size / seg);
  let r = null;
  let cancelled = false;
  requestWakeLock();
  try {
    const saved = resumeFindDownload(f.id);
    const resume = saved && saved.kind === "drive" && saved.size === size &&
      saved.chunkSize === seg ? saved : null;
    r = await openSink({ id: f.id, name: f.name, size }, item, null, resume);
    if (r.resumeRestarted) {
      setItemMeta(item, "之前已下的部分不见了/损坏了，重新从头下载…", true);
    }
    if (!r.useOpfs || !(await probePositionedWrite(r))) {
      if (r) await abortReceiving(r);
      resumeRemoveDownload(f.id);
      const a = document.createElement("a");
      a.href = "/api/drive/download?id=" + encodeURIComponent(f.id);
      a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      item.remove();
      return;
    }
    const bitmap = r.resumeBitmap && r.resumeBitmap.length === segs
      ? r.resumeBitmap : new Array(segs).fill("0");
    const persistDl = () => resumeUpsertDownload({
      id: f.id, name: f.name, size, chunkSize: seg, chunks: segs,
      bitmap: bitmap.join(""), opfsName: r.opfsName, kind: "drive",
    });
    persistDl();
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn"; cancelBtn.type = "button";
    cancelBtn.textContent = "取消下载（删掉已下部分）";
    cancelBtn.addEventListener("click", async () => {
      cancelled = true;
      resumeRemoveDownload(f.id);
      if (r) await abortReceiving(r);
      setItemMeta(item, "已取消下载，已下部分已删除", true);
      cancelBtn.remove();
      renderResumePrompts();
    });
    item.appendChild(cancelBtn);
    r.start = performance.now(); r.lastTime = r.start; r.lastBytes = r.received;
    if (r.received > 0) {
      updateProgress(item, r.received, size, r, "网盘续传下载中（只补没下的部分）");
    }
    let writeChain = Promise.resolve();
    const todo = [];
    for (let i = 0; i < segs; i++) if (bitmap[i] !== "1") todo.push(i);
    let next = 0, failure = null;
    let credits = 12;
    const creditWaiters = [];
    const acquire = () => credits > 0
      ? (credits--, Promise.resolve())
      : new Promise((res) => creditWaiters.push(res));
    const release = () => {
      const w = creditWaiters.shift();
      if (w) w(); else credits++;
    };
    const fetchSeg = async (i) => {
      const start = i * seg, end = Math.min(size, start + seg) - 1;
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (cancelled) throw new Error("已取消");
        try {
          const res = await fetch("/api/drive/download?id=" + encodeURIComponent(f.id),
            { headers: { Range: "bytes=" + start + "-" + end } });
          if (res.status !== 206) throw new Error("下载失败（" + res.status + "）");
          const buf = await res.arrayBuffer();
          if (buf.byteLength !== end - start + 1) throw new Error("下载的分段不完整");
          return buf;
        } catch (e) {
          lastErr = e;
          await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
        }
      }
      throw lastErr;
    };
    const worker = async () => {
      while (!failure && !cancelled && next < todo.length) {
        const i = todo[next++];
        await acquire();
        try {
          const buf = await fetchSeg(i);
          writeChain = writeChain.then(async () => {
            if (cancelled) return;
            await r.writable.write({ type: "write", position: i * seg, data: buf });
            bitmap[i] = "1"; persistDl();
            r.received += buf.byteLength; r.written = r.received;
            updateProgress(item, r.received, size, r, "网盘下载中（并行，可续传）");
          });
          writeChain.then(release, (e) => { failure = failure || e; release(); });
        } catch (e) { release(); failure = failure || e; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DL_PARALLEL, Math.max(1, todo.length)) }, () => worker()));
    await writeChain;
    if (cancelled) return;
    if (failure) throw failure;
    if (r.received !== size) throw new Error("下载不完整，请重试");
    cancelBtn.remove();
    await finishSink(r, "网盘下载完成，点下面保存");
    renderResumePrompts();
    driveLoadList();
  } catch (e) {
    if (cancelled) {
      // 取消已处理
    } else {
      if (r) await pauseReceiving(r);
      const pct = size && r ? Math.floor(r.received / size * 100) : 0;
      setItemMeta(item, "已暂停（已下 " + pct + "%）：下载中断了，点「继续下载」可续传", true);
      driveSetStatus("下载中断，已暂停可续传：" + (e.message || e), true);
      renderResumePrompts();
      driveLoadList();
    }
  } finally {
    btn.disabled = false;
    releaseWakeLock();
  }
}
function driveMakeUploadItem(name, size) {
  const item = document.createElement("div");
  item.className = "item";
  const head = document.createElement("div");
  head.className = "item-head";
  const nameEl = document.createElement("div");
  nameEl.className = "item-name";
  nameEl.textContent = "上传 · " + name;
  const sizeEl = document.createElement("div");
  sizeEl.className = "item-size";
  sizeEl.textContent = fmtSize(size);
  head.appendChild(nameEl); head.appendChild(sizeEl);
  const bar = document.createElement("div");
  bar.className = "bar";
  const fill = document.createElement("div");
  fill.className = "bar-fill";
  bar.appendChild(fill);
  const meta = document.createElement("div");
  meta.className = "item-meta";
  item.appendChild(head); item.appendChild(bar); item.appendChild(meta);
  item._fill = fill; item._meta = meta;
  drive.els.uploadList.prepend(item);
  return item;
}
async function driveUploadFile(file, resumeJob, folderOverride) {
  const item = driveMakeUploadItem(file.name, file.size);
  const track = { start: performance.now(), lastBytes: 0, lastTime: performance.now(), speed: 0 };
  let id = resumeJob ? resumeJob.id : null;
  try {
    const matched = !resumeJob && resumeLoad().uploads.find((j) =>
      j.kind === "drive" && fileMatchesJob(file, j));
    if (matched) { resumeJob = matched; id = matched.id; }
    const start = await driveApi("/api/drive/upload-start", {
      name: file.name, size: file.size,
      folder: folderOverride !== undefined ? folderOverride : (drive.currentFolder || ""),
      resume_id: id || "",
    });
    id = start.id;
    const chunkSize = start.chunk_size, chunks = start.chunks;
    const have = start.have || "";
    const loaded = new Array(chunks).fill(0);
    for (let i = 0; i < chunks; i++) {
      if (have[i] === "1") loaded[i] = Math.min(chunkSize, file.size - i * chunkSize);
    }
    const doneBytes = () => loaded.reduce((a, b) => a + b, 0);
    track.lastBytes = doneBytes();
    const persist = () => resumeUpsertUpload({
      id, name: file.name, size: file.size, lastModified: file.lastModified || 0,
      kind: "drive", folder: drive.currentFolder || "",
      pct: Math.floor(doneBytes() / file.size * 100),
    });
    persist();
    renderResumePrompts();
    const show = () => updateProgress(item,
      Math.min(doneBytes(), file.size), file.size, track,
      "上传到网盘中（中断可续传）");
    show();
    let cancelled = false;
    const xhrs = new Set();
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn"; cancelBtn.type = "button";
    cancelBtn.textContent = "取消上传（删掉已传部分）";
    cancelBtn.addEventListener("click", () => {
      cancelled = true;
      for (const x of xhrs) { try { x.abort(); } catch (e) { /* ignore */ } }
    });
    item.appendChild(cancelBtn);
    const uploadChunk = (index) => new Promise((resolve, reject) => {
      const begin = index * chunkSize;
      const blob = file.slice(begin, Math.min(begin + chunkSize, file.size));
      const xhr = new XMLHttpRequest();
      xhrs.add(xhr);
      xhr.open("POST", "/api/drive/upload-chunk?id=" + encodeURIComponent(id) +
        "&index=" + index);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) { loaded[index] = ev.loaded; show(); }
      };
      xhr.onload = () => {
        xhrs.delete(xhr);
        let d = null;
        try { d = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) {
          loaded[index] = blob.size; show(); persist(); resolve();
        } else {
          const err = new Error((d && d.error) || ("上传失败（" + xhr.status + "）"));
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = () => { xhrs.delete(xhr); reject(new Error("网络错误，上传中断")); };
      xhr.onabort = () => { xhrs.delete(xhr); reject(new Error("已取消")); };
      xhr.send(blob);
    });
    const todo = [];
    for (let i = 0; i < chunks; i++) if (have[i] !== "1") todo.push(i);
    let next = 0, failure = null;
    const worker = async () => {
      while (!failure && !cancelled && next < todo.length) {
        const index = todo[next++];
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !failure && !cancelled; attempt++) {
          try { await uploadChunk(index); lastErr = null; break; }
          catch (e) {
            lastErr = e;
            if (cancelled) break;
            loaded[index] = 0;
            if (e.status === 401 || e.status === 404 || e.status === 413) break;
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          }
        }
        if (lastErr && !failure && !cancelled) failure = lastErr;
      }
    };
    await Promise.all(Array.from({ length: Math.min(UP_PARALLEL, Math.max(1, todo.length)) }, () => worker()));
    cancelBtn.remove();
    if (cancelled) {
      await driveApi("/api/drive/delete", { id }).catch(() => { /* ignore */ });
      resumeRemoveUpload(id);
      renderResumePrompts();
      setItemMeta(item, "已取消上传，已传部分已删除", true);
      return;
    }
    if (failure) throw failure;
    resumeRemoveUpload(id);
    renderResumePrompts();
    updateProgress(item, file.size, file.size, track, "已存入网盘");
    setTimeout(() => item.remove(), 4000);
  } catch (e) {
    if (id && e.status !== 404) {
      setItemMeta(item, "已暂停：上传中断了（" + e.message +
        "），重新打开页面选这个文件可续传，只补没传完的部分", true);
      renderResumePrompts();
    } else {
      if (id) resumeRemoveUpload(id);
      setItemMeta(item, "上传失败：" + e.message, true);
    }
  }
}
async function driveAddFiles(fileList) {
  for (const f of Array.from(fileList || [])) {
    if (f.size === 0) { driveSetStatus("空文件不用传", true); continue; }
    await driveUploadFile(f);
  }
  driveLoadList();
}
function driveInit() {
  const tabTransfer = $("tabTransfer"), tabDrive = $("tabDrive");
  const showTab = (which) => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    tabTransfer.classList.toggle("active", which === "transfer");
    tabDrive.classList.toggle("active", which === "drive");
    const pc = document.querySelector(".page-content");
    if (pc) pc.scrollTop = 0;
    els.transferCard.hidden = which !== "transfer";
    const hc = document.getElementById("homeCard"); if (hc) hc.hidden = true;
    drive.els.card.hidden = which !== "drive";
    if (window.featShowTab) window.featShowTab(which);
    if (which === "drive" && !drive.checked) driveCheck();
    else if (which === "drive" && drive.authed) driveLoadList();
  };
  tabTransfer.addEventListener("click", () => showTab("transfer"));
  tabDrive.addEventListener("click", () => showTab("drive"));
  drive.els.authBtn.addEventListener("click", driveAuthSubmit);
  drive.els.pw.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") driveAuthSubmit();
  });
  drive.els.drop.addEventListener("click", () => drive.els.input.click());
  drive.els.drop.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); drive.els.input.click(); }
  });
  drive.els.input.addEventListener("change", () => {
    driveAddFiles(drive.els.input.files);
    drive.els.input.value = "";
  });
  ["dragenter", "dragover"].forEach((name) =>
    drive.els.drop.addEventListener(name, (ev) => {
      ev.preventDefault(); drive.els.drop.classList.add("drag");
    }));
  ["dragleave", "drop"].forEach((name) =>
    drive.els.drop.addEventListener(name, (ev) => {
      ev.preventDefault(); drive.els.drop.classList.remove("drag");
    }));
  drive.els.drop.addEventListener("drop", (ev) => driveAddFiles(ev.dataTransfer.files));
  $("driveRefreshBtn").addEventListener("click", driveLoadList);
  $("driveLogoutBtn").addEventListener("click", async () => {
    try { await driveApi("/api/drive/logout", {}); } catch (e) { /* ignore */ }
    drive.authed = false;
    driveRenderAuth();
  });
  $("driveChangePwBtn").addEventListener("click", () => {
    $("driveChangePwForm").hidden = !$("driveChangePwForm").hidden;
  });
  $("driveChangePwSubmit").addEventListener("click", async () => {
    try {
      await driveApi("/api/drive/change-password", {
        old_password: $("driveOldPw").value,
        new_password: $("driveNewPw").value,
      });
      $("driveOldPw").value = ""; $("driveNewPw").value = "";
      $("driveChangePwForm").hidden = true;
      driveSetStatus("密码已修改，其他设备需要重新登录");
    } catch (e) { driveSetStatus("改密码失败：" + e.message, true); }
  });
  const searchInp = $("driveSearch");
  if (searchInp) searchInp.addEventListener("input", () => {
    drive.search = searchInp.value;
    driveRenderList();
  });
  const sortSel = $("driveSort");
  if (sortSel) sortSel.addEventListener("change", () => {
    drive.sort = sortSel.value;
    driveRenderList();
  });
  const setView = (v) => { drive.view = v; driveRenderList(); };
  const lvBtn = $("driveViewListBtn"), gvBtn = $("driveViewGridBtn");
  if (lvBtn) lvBtn.addEventListener("click", () => setView("list"));
  if (gvBtn) gvBtn.addEventListener("click", () => setView("grid"));
  document.querySelectorAll("#driveCats .drive-cat").forEach((b) =>
    b.addEventListener("click", () => { drive.category = b.dataset.cat; driveRenderList(); }));
  const driveNewFolder = async () => {
    const name = prompt("新文件夹名字");
    if (!name) return;
    try {
      await driveApi("/api/drive/folder-create", { name, parent: drive.currentFolder || "" });
      driveLoadList();
    } catch (e) { driveSetStatus("建文件夹失败：" + e.message, true); }
  };
  const newFolderBtn = $("driveNewFolderBtn");
  if (newFolderBtn) newFolderBtn.addEventListener("click", driveNewFolder);
  const fab = $("driveFab"), fabMenu = $("driveFabMenu");
  if (fab) fab.addEventListener("click", () => {
    fabMenu.hidden = !fabMenu.hidden;
    fab.classList.toggle("open", !fabMenu.hidden);
  });
  const fabClose = () => { if (fabMenu) fabMenu.hidden = true; if (fab) fab.classList.remove("open"); };
  const fabUp = $("driveFabUpload");
  if (fabUp) fabUp.addEventListener("click", () => { fabClose(); drive.els.input.click(); });
  const fabFolder = $("driveFabFolder");
  if (fabFolder) fabFolder.addEventListener("click", () => { fabClose(); driveNewFolder(); });
  const selBtn = $("driveSelectBtn");
  if (selBtn) selBtn.addEventListener("click", () => driveSetSelectMode(!drive.selectMode));
  const selCancel = $("driveSelCancelBtn");
  if (selCancel) selCancel.addEventListener("click", () => driveSetSelectMode(false));
  const selMove = $("driveSelMoveBtn");
  if (selMove) selMove.addEventListener("click", () => {
    const files = drive.files.filter((f) => drive.selected.has(f.id));
    if (!files.length) { driveSetStatus("先选文件再移动（文件夹不能移动）", true); return; }
    driveMoveSheet(files, () => driveSetSelectMode(false));
  });
  const selDel = $("driveSelDelBtn");
  if (selDel) selDel.addEventListener("click", async () => {
    const n = drive.selected.size + drive.selectedFolders.size;
    if (!n) return;
    if (!confirm("确定删除选中的 " + n + " 项吗？删了就找不回来了")) return;
    try {
      for (const id of Array.from(drive.selected)) await driveApi("/api/drive/delete", { id });
      for (const id of Array.from(drive.selectedFolders)) await driveApi("/api/drive/folder-delete", { id });
      driveSetStatus("已删除 " + n + " 项");
      driveSetSelectMode(false);
      driveLoadList();
    } catch (e) { driveSetStatus("删除失败：" + e.message, true); driveLoadList(); }
  });
  const sheetCancel = $("driveSheetCancel"), sheetBackdrop = $("driveSheetBackdrop");
  if (sheetCancel) sheetCancel.addEventListener("click", driveCloseSheet);
  if (sheetBackdrop) sheetBackdrop.addEventListener("click", driveCloseSheet);
  // 拖文件到网盘页任意位置上传（桌面）
  ["dragenter", "dragover"].forEach((name) =>
    drive.els.card.addEventListener(name, (ev) => ev.preventDefault()));
  drive.els.card.addEventListener("drop", (ev) => {
    ev.preventDefault();
    if (drive.authed && ev.dataTransfer.files.length) driveAddFiles(ev.dataTransfer.files);
  });
  const zipBtn = $("driveZipBtn");
  if (zipBtn) zipBtn.addEventListener("click", () => {
    const ids = Array.from(drive.selected).join(",");
    const folders = Array.from(drive.selectedFolders).join(",");
    const a = document.createElement("a");
    a.href = "/api/drive/zip?ids=" + encodeURIComponent(ids) +
      "&folders=" + encodeURIComponent(folders);
    a.download = "";
    document.body.appendChild(a); a.click(); a.remove();
    driveSetStatus("正在打包下载（不压缩，原样打包）…");
  });
}

(function init() {
  // 旧的 ?room= 配对链接直接忽略，打开页面就自动连接
  cleanupStaleOpfs();
  if (!window.RTCPeerConnection) {
    setStatus(els.pairStatus, "这个浏览器不支持直连，连接后会自动走服务器中转");
  }
  setMode("waiting", "正在连接…");
  driveInit();
  renderResumePrompts();
  autoJoin();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* ignore */ });
  }
  const installHint = $("installHint");
  const standalone = window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone;
  if (installHint && !standalone) {
    let deferred = null;
    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      deferred = ev;
      installHint.hidden = false;
      installHint.innerHTML = "";
      const btn = document.createElement("button");
      btn.className = "btn"; btn.type = "button";
      btn.textContent = "添加到桌面，像 App 一样打开";
      btn.addEventListener("click", async () => {
        if (!deferred) return;
        deferred.prompt();
        try { await deferred.userChoice; } catch (e) { /* ignore */ }
        deferred = null;
        installHint.hidden = true;
      });
      installHint.appendChild(btn);
    });
    if (/iphone|ipad/i.test(navigator.userAgent)) {
      installHint.hidden = false;
      installHint.textContent = "想像 App 一样用：点浏览器分享按钮 →「添加到主屏幕」";
    }
  }
})();
