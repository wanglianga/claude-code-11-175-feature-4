// 本地邮件工作台 · 可恢复附件交付
// 关键设计：
// 1) 附件状态按“箱/邮件”分键持久化（localStorage），切箱/冷开都不会读到他箱断点或文件名。
// 2) 每个断点绑定固定版本（etag + wholeSha256）：续传全程回传 If-Match；版本不一致或已撤回
//    立即失败，绝不把旧分段拼进任何替代版。
// 3) 分段下载逐段校验 SHA256，仅已确认的完整分段允许暂停与续传；续传只请求缺失分段，
//    已收字节不重复下载（duplicateBytes 恒为 0）。
// 4) 切箱/换信推进会话号并中止在途请求，迟到字节一律丢弃；下载权限由服务端按收件副本拦截。
// 5) 全部附件请求计入 window.__lab.metrics，便于核对请求数、首段等待、重复字节与分窗口字节。

const $ = (sel) => document.querySelector(sel);
const KIB = 1024;
const LS_KEY = "mail-lab-attach-v1";

const state = {
  accounts: null,
  origin: null,
  box: null,
  session: 0,
  current: null, // {box,n,id,subject,attachmentName,catalog?}
  inboxCache: new Map(),
  bodyCache: new Map(),
  bodyController: null,
  attachController: null,
  job: null, // 当前阅读区的附件作业（只可能属于当前箱/当前邮件）
};

// 浏览器实测口径：只记录本模块发出的附件请求，供测试与页面指标区读取。
const metrics = {
  requests: [], // {box,mailId,kind,index,status,bytes,window,ms}
  bytesByWindow: { preview: 0, front: 0, resume: 0, whole: 0, tail: 0 },
  duplicateBytes: 0,
  firstSegmentWaitMs: {}, // 按 flow 记录首段完整到达等待
  saved: [], // {box,mailId,attachmentId,version,bytes,sha256}
  denied: [], // 观测到的 403
};
window.__lab = { metrics, resetMetrics: () => {
  metrics.requests = [];
  metrics.bytesByWindow = { preview: 0, front: 0, resume: 0, whole: 0, tail: 0 };
  metrics.duplicateBytes = 0;
  metrics.firstSegmentWaitMs = {};
  metrics.saved = [];
  metrics.denied = [];
} };

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options = {}) {
  const r = await fetch(path, options);
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json()).message || ""; } catch { /* ignore */ }
    const err = new Error(`${path} -> ${r.status} ${detail}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// ---------- 本地持久化：严格按箱分键 ----------
function loadStore() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || "{}"); }
  catch { return {}; }
}
function saveStore(store) {
  localStorage.setItem(LS_KEY, JSON.stringify(store));
}
function loadJob(box, mailId) {
  const store = loadStore();
  return (store[box] && store[box][mailId]) || null;
}
function persistJob(job) {
  const store = loadStore();
  store[job.box] = store[job.box] || {};
  store[job.box][job.mailId] = job;
  saveStore(store);
}
function clearJob(box, mailId) {
  const store = loadStore();
  if (store[box]) {
    delete store[box][mailId];
    saveStore(store);
  }
}
window.__labReset = () => { localStorage.removeItem(LS_KEY); window.__lab.resetMetrics(); };

function bytesToB64(u8) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function saveBlob(bytes, name) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(new Blob([bytes]));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function addrChip(p, cls = "") {
  return `<span class="chip ${cls}">${esc(p.name)} &lt;${esc(p.address)}&gt;</span>`;
}

class VersionError extends Error {
  constructor(message, status) { super(message); this.name = "VersionError"; this.status = status; }
}

// ---------- 初始化 ----------
async function init() {
  const meta = await api("/api/accounts");
  state.accounts = meta.accounts;
  state.origin = meta.origin;
  renderSwitcher();
  await switchBox("A");
}

function renderSwitcher() {
  const defs = [
    ["A", `甲箱 · ${state.accounts.A.address}`],
    ["B", `乙箱 · ${state.accounts.B.address}`],
    ["from", `客户箱 · ${state.accounts.from.address}`],
    ["bcc", `密送箱 · ${state.accounts.bcc.address}`],
  ];
  $("#switcher").innerHTML = defs
    .map(([id, label]) => `<button id="switch-${id}" data-box="${id}">${esc(label)}</button>`)
    .join("");
  $("#switcher").querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => switchBox(btn.dataset.box));
  });
}

// ---------- 切箱：隔离一切在途旧箱操作（含附件字节流） ----------
async function switchBox(box) {
  state.session += 1;
  state.box = box;
  state.current = null;
  state.job = null;
  if (state.bodyController) state.bodyController.abort();
  if (state.attachController) state.attachController.abort();
  state.bodyController = null;
  state.attachController = null;

  document.querySelectorAll("#switcher button").forEach((b) =>
    b.classList.toggle("active", b.dataset.box === box));
  const acc = state.accounts[box];
  $("#whoami").textContent = `当前查看：${acc.name}（${acc.address}）`;
  $("#body-panel").hidden = !(box === "A" || box === "B");
  $("#attach-panel").hidden = true;
  $("#receipt-panel").hidden = true;
  $("#list").innerHTML = '<span class="empty">加载中…</span>';

  await loadInbox(box);
}

// ---------- 收件箱摘要（不含正文） ----------
async function loadInbox(box) {
  const session = state.session;
  let payload;
  try {
    payload = await api(`/api/inbox/${box}`);
  } catch (err) {
    if (session === state.session) $("#list").innerHTML = `<span class="empty">摘要加载失败：${esc(err.message)}</span>`;
    return;
  }
  if (session !== state.session || state.box !== box) return;
  state.inboxCache.set(box, payload);
  renderInbox(box, payload);
}

function renderInbox(box, payload) {
  const parts = [];
  if (box === "A" || box === "B") {
    parts.push(
      ...payload.items.map(
        (m) => `
      <div class="mail-item" data-testid="mail-item" data-box="${box}" data-n="${m.n}" data-id="${esc(m.id)}">
        <strong>#${m.n} ${esc(m.subject)}</strong>
        <span class="addr">${esc(m.id)}</span>
        <span class="badge ${m.unread ? "unread" : "read"}" data-testid="read-badge">${m.unread ? "未读" : "已读"}</span>
        <span class="muted">附件：${m.hasAttachment ? "有" : "无"}${m.attachmentId ? `（${esc(m.attachmentId)} ${esc(m.version)}）` : ""}</span>
      </div>`
      )
    );
    if (payload.copies?.length) {
      parts.push("<h2>本箱收到的回复副本</h2>");
      parts.push(...payload.copies.map(copyCard));
    }
  } else if (box === "from") {
    parts.push("<p class='muted'>客户箱视角：仅显示客服回复到本箱的副本。</p>");
    parts.push(payload.items.length ? payload.items.map(copyCard) : ['<span class="empty">暂无回复副本</span>']);
  } else {
    parts.push("<p class='muted'>密送箱视角：仅持有原信密送副本；单回/回全都不会投递到本箱。</p>");
    parts.push(payload.items.length ? payload.items.map(originalBccCard) : ['<span class="empty">无副本</span>']);
  }
  $("#list").innerHTML = parts.join("");
  $("#list").querySelectorAll("[data-testid='mail-item']").forEach((node) => {
    node.addEventListener("click", () => openMail(Number(node.dataset.n)));
  });
}

function copyCard(c) {
  const cc = (c.cc || []).map((p) => addrChip(p, "cc")).join("");
  return `
  <aside class="copy-card" data-testid="copy-card" data-kind="${esc(c.kind)}" data-id="${esc(c.id)}">
    <div><span class="badge copy">${c.kind === "all" ? "回全副本" : "单回副本"}</span>
      <strong>${esc(c.subject)}</strong></div>
    <div class="muted">回复自 ${addrChip(c.from)} · 关联原信 ${esc(c.inReplyTo)}</div>
    <div>收件：${c.to.map(addrChip).join("")}${cc ? " 抄送：" + cc : ""}</div>
    <pre>${esc(c.text)}</pre>
  </aside>`;
}

function originalBccCard(c) {
  return `
  <aside data-testid="bcc-card">
    <div><span class="badge copy">原信密送副本</span><strong>${esc(c.subject)}</strong></div>
    <div class="muted">发件人 ${addrChip(c.from)} · 公开收件人 ${c.to.map(addrChip).join("")}</div>
    <div class="muted">本箱地址不出现在任何回复信封中。</div>
  </aside>`;
}

// ---------- 打开正文 ----------
async function openMail(n) {
  const box = state.box;
  if (box !== "A" && box !== "B") return;
  const session = state.session;
  const key = `${box}/${n}`;

  if (state.bodyController) state.bodyController.abort();
  if (state.attachController) state.attachController.abort();
  const controller = new AbortController();
  state.bodyController = controller;

  $("#body-panel").hidden = false;
  $("#attach-panel").hidden = true;
  $("#body-title").textContent = "正文加载中…";
  $("#body-meta").innerHTML = "";
  $("#body-text").innerHTML = '<span class="empty">等待正文响应</span>';
  $("#proof").textContent = "";
  $("#proof-summary").textContent = "完整性填充（proof）";

  let mail;
  try {
    if (state.bodyCache.has(key)) {
      mail = state.bodyCache.get(key);
    } else {
      mail = await api(`/api/mail/${box}/${n}`, { signal: controller.signal });
      state.bodyCache.set(key, mail);
    }
  } catch (err) {
    if (err.name === "AbortError") return;
    if (session === state.session) $("#body-text").innerHTML = `<span class="empty">正文加载失败：${esc(err.message)}</span>`;
    return;
  }
  if (session !== state.session || state.box !== box) return;

  state.current = {
    box,
    n,
    id: mail.id,
    subject: mail.subject,
    attachmentName: mail.attachmentName,
    catalog: mail.catalog || null,
  };
  renderBody(mail);
  // 普通邮件（A1/A2/B1/B2）保留旧整文件附件入口；目录型邮件改走可恢复附件面板。
  $("#legacy-file-row").hidden = Boolean(mail.catalog);
  try {
    await api(`/api/read/${box}/${n}`, { method: "POST" });
  } catch { /* 已读落账失败不影响阅读 */ }
  if (session === state.session && state.box === box) await loadInbox(box);

  if (mail.catalog) await mountAttachment(mail.catalog, session);
}

function renderBody(mail) {
  $("#body-title").textContent = `#${mail.n} ${mail.subject}（${mail.id}）`;
  $("#body-meta").innerHTML = `
    <dt>发件人</dt><dd>${addrChip(mail.envelope.from)}</dd>
    <dt>公开收件人</dt><dd>${mail.envelope.to.map(addrChip).join("")}</dd>
    <dt>当前副本</dt><dd>${addrChip(mail.envelope.viewer)}（仅本副本记已读）</dd>`;
  $("#body-text").textContent = mail.body;
  $("#proof").textContent = mail.proof;
  $("#proof-summary").textContent = `完整性填充 proof（${mail.proof.length} 字符）`;
  renderReplyPreview();
}

function renderReplyPreview() {
  const cur = state.current;
  if (!cur) return;
  const customer = state.origin.from;
  const other = state.origin.to.find((p) => p.id !== cur.box);
  const single = `单回投递：${customer.name} <${customer.address}>（仅原发件人）`;
  const all = `回全投递：${customer.name} <${customer.address}>；${other.name} <${other.address}>（已排除本账号 ${state.accounts[cur.box].address}）。密送箱不在投递范围。`;
  $("#reply-preview").innerHTML = `<div>${esc(single)}</div><div>${esc(all)}</div>`;
}

// ---------- 附件交付 ----------
async function mountAttachment(catalog, session) {
  const panel = $("#attach-panel");
  panel.hidden = false;
  setAttachResult('<span class="muted">正在加载固定版本清单…</span>', "");
  let manifest;
  try {
    manifest = await api(catalog.manifestUrl);
  } catch (err) {
    if (session !== state.session || state.box !== catalog.box) return;
    if (err.status === 403) {
      metrics.denied.push({ box: state.box, mailId: catalog.mailId });
      setAttachResult("当前邮箱无该收件副本，不能显示附件。", "err");
    } else {
      setAttachResult(`清单加载失败：${esc(err.message)}`, "err");
    }
    return;
  }
  if (session !== state.session || !state.current || state.current.id !== catalog.mailId) return;

  const saved = loadJob(manifest.box, manifest.mailId);
  let job;
  if (saved) {
    if (saved.etag !== manifest.etag) {
      // 固定版本与本地断点不一致：禁止任何拼接，旧段只展示、不参与续传。
      job = { ...saved, status: "conflict", manifest };
      persistJob(job);
    } else {
      // 清单可能刷新了 URL，但版本凭证不变：保留已确认分段，仅替换清单参数。
      job = adoptManifest(saved, manifest);
      job.status = manifest.revoked ? "revoked" : (saved.status === "complete" ? "complete" : saved.status);
      persistJob(job);
    }
  } else {
    job = jobFromManifest(manifest);
    persistJob(job);
  }
  state.job = job;
  renderAttach();
}

function jobFromManifest(m) {
  return {
    box: m.box,
    mailId: m.mailId,
    attachmentId: m.attachmentId,
    version: m.version,
    etag: m.etag,
    size: m.size,
    wholeSha256: m.wholeSha256,
    segmentSize: m.segmentSize,
    hasPreview: Boolean(m.preview),
    previewUrl: m.preview?.url || null,
    segments: m.segments.map((s) => ({ ...s, state: "pending", b64: null })),
    tailSegments: (m.tailSegments || []).map((s) => ({ ...s, state: "pending", b64: null })),
    status: m.revoked ? "revoked" : "idle",
    savedHash: null,
    previewText: null,
  };
}

function adoptManifest(saved, m) {
  const job = { ...saved };
  job.segments = m.segments.map((s) => {
    const old = saved.segments.find((x) => x.index === s.index);
    return old && old.state === "done" && old.sha256 === s.sha256
      ? { ...old, url: s.url, start: s.start, end: s.end, size: s.size }
      : { ...s, state: "pending", b64: null };
  });
  job.tailSegments = (m.tailSegments || []).map((s) => {
    const old = (saved.tailSegments || []).find((x) => x.index === s.index);
    return old && old.state === "done" && old.sha256 === s.sha256
      ? { ...old, url: s.url }
      : { ...s, state: "pending", b64: null };
  });
  job.size = m.size;
  job.wholeSha256 = m.wholeSha256;
  job.hasPreview = Boolean(m.preview);
  job.previewUrl = m.preview?.url || null;
  return job;
}

function setAttachResult(html, cls) {
  const node = $("#attach-result");
  node.className = cls || "";
  node.innerHTML = html;
}

function renderAttach() {
  const job = state.job;
  if (!job) return;
  const doneCount = job.segments.filter((s) => s.state === "done").length;
  const total = job.segments.length;
  const gotBytes = job.segments.filter((s) => s.state === "done").reduce((n, s) => n + s.size, 0);
  const statusText = {
    idle: "未开始", downloading: "下载中", paused: "已暂停", complete: "已完成",
    revoked: "已失效", conflict: "版本冲突", error: "出错",
  }[job.status] || job.status;

  $("#attach-head").innerHTML = `
    <span class="badge v" data-testid="version-badge">${esc(job.attachmentId)} ${esc(job.version)}</span>
    <span class="badge ${job.status === "revoked" ? "gone" : "ok"}" data-testid="status-badge">${esc(statusText)}</span>
    <span class="muted">固定 ETag：${esc(job.etag)}</span>
    <span class="muted">原件 ${job.size} 字节（${(job.size / KIB / KIB).toFixed(0)} KiB）· 已确认 ${gotBytes} 字节</span>`;

  $("#seg-chips").innerHTML = job.segments.map((s) =>
    `<span class="seg ${s.state === "done" ? "done" : s.state === "working" ? "working" : ""}"
          data-testid="seg-chip" data-index="${s.index}" data-state="${esc(s.state)}">
      段 ${s.index} · ${s.size} B · ${s.state === "done" ? "已确认" : "待取"}
    </span>`).join("");
  $("#progress-bar").style.width = `${total ? (doneCount / total) * 100 : 0}%`;

  const locked = job.status === "revoked" || job.status === "conflict";
  $("#btn-preview").disabled = !job.hasPreview || locked;
  $("#btn-whole").disabled = locked || job.status === "downloading";
  $("#btn-pause").disabled = locked || job.status === "downloading" || doneCount >= 3;
  $("#btn-resume").disabled = locked || job.status === "downloading" || !(job.status === "paused");
  $("#btn-tail").disabled = locked || job.status === "downloading" || !(job.status === "paused") || !job.tailSegments.length;
  $("#btn-revoke").disabled = job.status === "revoked";
  renderMetrics();
}

function renderMetrics() {
  const w = metrics.bytesByWindow;
  const reqCount = metrics.requests.length;
  const lines = [
    `附件请求总数：${reqCount}`,
    `分窗口原件/速览字节：速览=${w.preview} 前段=${w.front} 续传=${w.resume} 连续=${w.whole} 尾段=${w.tail}`,
    `重复收到的原件字节：${metrics.duplicateBytes}`,
    `首段等待（ms）：${Object.entries(metrics.firstSegmentWaitMs).map(([k, v]) => `${k}=${v}`).join("，") || "—"}`,
  ];
  if (metrics.denied.length) lines.push(`越权拦截：${JSON.stringify(metrics.denied)}`);
  $("#metrics").textContent = lines.join("\n");
}

function newAttachController() {
  if (state.attachController) state.attachController.abort();
  const controller = new AbortController();
  state.attachController = controller;
  return controller;
}

// 拉取一个分段：固定版本 If-Match 校验 + 逐段 SHA256 校验，并写入实测口径。
async function fetchChunk(job, seg, kind, index, flowWindow, signal, flowName) {
  if (seg.state === "done" && seg.b64) {
    // 正常流程不会走到这里；若发生则计为重复字节，便于暴露错误实现。
    metrics.duplicateBytes += seg.size;
  }
  const t0 = performance.now();
  const r = await fetch(seg.url, {
    headers: { "If-Match": job.etag },
    signal,
  });
  if (r.status === 410) throw new VersionError(`${job.attachmentId} ${job.version} 已失效`, 410);
  if (r.status === 412) throw new VersionError("固定版本与服务端不一致，拒绝拼接", 412);
  if (r.status === 403) {
    metrics.denied.push({ box: job.box, mailId: job.mailId, url: seg.url });
    throw new VersionError("当前邮箱无该收件副本", 403);
  }
  if (!r.ok) throw new Error(`分段请求失败 ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const ms = Math.round(performance.now() - t0);
  if (bytes.length !== seg.size) throw new Error(`分段 ${index} 尺寸不符：${bytes.length} != ${seg.size}`);
  const hash = await sha256Hex(bytes);
  if (hash !== seg.sha256) throw new Error(`分段 ${index} 哈希不符`);

  metrics.requests.push({
    box: job.box, mailId: job.mailId, kind, index,
    status: r.status, bytes: bytes.length, window: flowWindow, ms,
  });
  metrics.bytesByWindow[flowWindow] += bytes.length;
  if (metrics.firstSegmentWaitMs[flowName] === undefined) {
    metrics.firstSegmentWaitMs[flowName] = ms;
  }
  return bytes;
}

async function confirmSegment(job, seg, kind, index, windowName, signal, flowName) {
  const bytes = await fetchChunk(job, seg, kind, index, windowName, signal, flowName);
  seg.state = "working";
  renderAttach();
  seg.b64 = bytesToB64(bytes);
  seg.state = "done";
  persistJob(job);
  renderAttach();
  return bytes;
}

function ensureNotRevoked(job) {
  if (job.status === "revoked") {
    setAttachResult(`<strong>${esc(job.attachmentId)} ${esc(job.version)} 已失效</strong>：该固定版本已撤回，旧分段保留但不会拼进任何替代版。`, "gone");
    return false;
  }
  if (job.status === "conflict") {
    setAttachResult(`<strong>版本冲突</strong>：本地断点属于 ${esc(job.version)}（${esc(job.etag)}），与邮件当前固定版本不一致，拒绝拼接。`, "gone");
    return false;
  }
  return true;
}

async function assembleAndSave(job) {
  const parts = job.segments.map((s) => {
    if (s.state !== "done" || !s.b64) throw new Error(`分段 ${s.index} 未确认，无法拼装`);
    return b64ToBytes(s.b64);
  });
  const total = parts.reduce((n, p) => n + p.length, 0);
  const whole = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { whole.set(p, off); off += p.length; }
  const hash = await sha256Hex(whole);
  if (hash !== job.wholeSha256) throw new Error(`整文件哈希不符：${hash} != ${job.wholeSha256}`);
  const filename = `${job.attachmentId}-${job.version}.bin`;
  saveBlob(whole, filename);
  job.status = "complete";
  job.savedHash = hash;
  persistJob(job);
  metrics.saved.push({
    box: job.box, mailId: job.mailId, attachmentId: job.attachmentId,
    version: job.version, bytes: total, sha256: hash,
  });
  renderAttach();
  setAttachResult(`<strong>已保存 ${esc(job.attachmentId)} ${esc(job.version)}</strong>（${filename}）<br>
    整文件 ${total} 字节，SHA256 <code>${esc(hash)}</code>，与邮件固定版本凭证一致。`, "");
  return { bytes: total, sha256: hash, filename };
}

$("#btn-preview").addEventListener("click", async () => {
  const job = state.job;
  if (!job || !ensureNotRevoked(job)) return;
  const controller = newAttachController();
  try {
    const t0 = performance.now();
    const r = await fetch(job.previewUrl, { headers: { "If-Match": job.etag }, signal: controller.signal });
    if (r.status === 410) throw new VersionError(`${job.attachmentId} ${job.version} 已失效`, 410);
    if (!r.ok) throw new Error(`速览请求失败 ${r.status}`);
    const text = await r.text();
    const ms = Math.round(performance.now() - t0);
    metrics.requests.push({ box: job.box, mailId: job.mailId, kind: "preview", index: null,
      status: r.status, bytes: new Blob([text]).size, window: "preview", ms });
    metrics.bytesByWindow.preview += new Blob([text]).size;
    job.previewText = text;
    persistJob(job);
    setAttachResult(`<strong>速览（先核对页码）</strong><pre>${esc(text)}</pre>
      <span class="muted">所属固定版本：${esc(job.attachmentId)} ${esc(job.version)} · ${esc(job.etag)}</span>`, "");
    renderMetrics();
  } catch (err) {
    if (err.name === "AbortError") return;
    if (err.status === 410) {
      job.status = "revoked";
      persistJob(job);
      renderAttach();
      setAttachResult(`<strong>${esc(job.attachmentId)} ${esc(job.version)} 已失效</strong>，速览不再提供。`, "gone");
    } else {
      setAttachResult(`速览读取失败：${esc(err.message)}`, "err");
    }
  }
});

// 连续下载：一次流程内顺序取完全部分段（window=whole）。
$("#btn-whole").addEventListener("click", async () => {
  const job = state.job;
  if (!job || !ensureNotRevoked(job)) return;
  const controller = newAttachController();
  job.status = "downloading";
  renderAttach();
  try {
    for (const seg of job.segments) {
      if (seg.state === "done") continue; // 不重复请求已确认分段
      await confirmSegment(job, seg, "segment", seg.index, "whole", controller.signal, "whole");
    }
    await assembleAndSave(job);
  } catch (err) {
    if (err.name === "AbortError") return;
    job.status = "error";
    persistJob(job);
    renderAttach();
    setAttachResult(`连续下载中断：${esc(err.message)}`, "err");
  }
});

// 取前三段后暂停：只确认 0..2，剩余分段绝不发起请求。
$("#btn-pause").addEventListener("click", async () => {
  const job = state.job;
  if (!job || !ensureNotRevoked(job)) return;
  const controller = newAttachController();
  job.status = "downloading";
  renderAttach();
  try {
    for (const seg of job.segments.slice(0, 3)) {
      if (seg.state === "done") continue;
      await confirmSegment(job, seg, "segment", seg.index, "front", controller.signal, "front");
    }
    job.status = "paused";
    persistJob(job);
    renderAttach();
    const got = job.segments.filter((s) => s.state === "done").reduce((n, s) => n + s.size, 0);
    setAttachResult(`<strong>已暂停 ${esc(job.attachmentId)} ${esc(job.version)}</strong>：已确认前三段（${got} 字节），断点已按本箱持久化；续传只会请求缺失分段。`, "");
  } catch (err) {
    if (err.name === "AbortError") return;
    job.status = "error";
    persistJob(job);
    renderAttach();
    setAttachResult(`暂停流程失败：${esc(err.message)}`, "err");
  }
});

// 继续原件：续传窗口独立计量；任何版本错误都不会落盘或拼接。
$("#btn-resume").addEventListener("click", async () => {
  const job = state.job;
  if (!job) return;
  if (!ensureNotRevoked(job)) return;
  if (job.status !== "paused") return;
  const controller = newAttachController();
  job.status = "downloading";
  renderAttach();
  try {
    for (const seg of job.segments) {
      if (seg.state === "done") continue; // 关键：已确认分段不再请求，重复字节为 0
      await confirmSegment(job, seg, "segment", seg.index, "resume", controller.signal, "resume");
    }
    await assembleAndSave(job);
  } catch (err) {
    if (err.name === "AbortError") return;
    if (err instanceof VersionError) {
      if (err.status === 410) {
        job.status = "revoked";
        persistJob(job);
        renderAttach();
        setAttachResult(`<strong>${esc(job.attachmentId)} ${esc(job.version)} 已失效</strong>：暂停期间该固定版本被撤回，仅提示失效，旧分段不会拼进替代版，也未产生新文件。`, "gone");
      } else {
        job.status = "conflict";
        persistJob(job);
        renderAttach();
        setAttachResult(`<strong>版本冲突</strong>：${esc(err.message)}，已停止续传。`, "gone");
      }
      return;
    }
    job.status = "paused";
    persistJob(job);
    renderAttach();
    setAttachResult(`续传中断，断点保留：${esc(err.message)}`, "err");
  }
});

// 尾段输入续传：用 64 KiB 本地分段输入补齐剩余字节（window=tail），演示可用的本地分段源。
$("#btn-tail").addEventListener("click", async () => {
  const job = state.job;
  if (!job || !ensureNotRevoked(job) || !job.tailSegments.length) return;
  const controller = newAttachController();
  job.status = "downloading";
  renderAttach();
  try {
    for (const chunk of job.tailSegments) {
      if (chunk.state === "done") continue;
      const bytes = await fetchChunk(job, chunk, "tail-segment", chunk.index, "tail",
        controller.signal, "tail");
      chunk.b64 = bytesToB64(bytes);
      chunk.state = "done";
      persistJob(job);
    }
    // 尾段覆盖原件最后 192 KiB；用尾段字节替换对应主分段位置后再整文件校验。
    const tailBytes = job.tailSegments.map((c) => b64ToBytes(c.b64));
    const tailJoined = new Uint8Array(tailBytes.reduce((n, b) => n + b.length, 0));
    let off = 0;
    for (const b of tailBytes) { tailJoined.set(b, off); off += b.length; }
    const tailStart = job.tailSegments[0].start;
    const tailLen = tailJoined.length;
    // 以尾段输入重建最后一个主分段（其范围与尾段整体一致）。
    const lastSeg = job.segments[job.segments.length - 1];
    if (lastSeg.size !== tailLen) throw new Error("尾段总尺寸与末段不一致");
    lastSeg.b64 = bytesToB64(tailJoined);
    lastSeg.state = "done";
    if (tailStart + tailLen !== job.size) throw new Error("尾段未覆盖到原件末尾");
    persistJob(job);
    await assembleAndSave(job);
  } catch (err) {
    if (err.name === "AbortError") return;
    if (err instanceof VersionError && err.status === 410) {
      job.status = "revoked";
      persistJob(job);
      renderAttach();
      setAttachResult(`<strong>${esc(job.attachmentId)} ${esc(job.version)} 已失效</strong>，尾段续传拒绝拼接。`, "gone");
      return;
    }
    job.status = "paused";
    persistJob(job);
    renderAttach();
    setAttachResult(`尾段续传中断：${esc(err.message)}`, "err");
  }
});

$("#btn-revoke").addEventListener("click", async () => {
  const job = state.job;
  if (!job || job.status === "revoked") return;
  try {
    await api(`/api/attach/${job.box}/${job.mailId}/revoke`, { method: "POST" });
    job.status = "revoked";
    persistJob(job);
    renderAttach();
    setAttachResult(`<strong>${esc(job.attachmentId)} ${esc(job.version)} 已失效</strong>：版本撤回已生效；邮件仍引用该固定版本，后续原件/速览请求都会被拒绝（410），旧分段不会拼进替代版。`, "gone");
  } catch (err) {
    setAttachResult(`撤回失败：${esc(err.message)}`, "err");
  }
});

// ---------- 单回 / 回全（沿用既有规则） ----------
async function send(mode) {
  const target = state.current;
  if (!target) return;
  const session = state.session;
  const text = $("#reply-text").value;
  let result;
  try {
    result = await api("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ box: target.box, n: target.n, id: target.id, mode, text }),
    });
  } catch (err) {
    showReceipt(`发送失败：${esc(err.message)}`, true);
    return;
  }
  if (session !== state.session || !state.current || state.current.id !== target.id) return;
  const receipt = result.receipt;
  state.inboxCache.delete("from");
  state.inboxCache.delete(target.box);
  if (mode === "all") {
    const other = state.origin.to.find((p) => p.id !== target.box)?.id;
    if (other) state.inboxCache.delete(other);
  }
  await loadInbox(state.box);
  renderReceipt(receipt);
}

function renderReceipt(r) {
  const cc = (r.cc || []).map((p) => addrChip(p, "cc")).join("");
  $("#receipt-panel").hidden = false;
  $("#receipt").innerHTML = `
    <h2>发送受理回执</h2>
    <p><span class="badge copy">${r.kind === "all" ? "回全" : "单回"}</span>
       <strong>${esc(r.subject)}</strong>（${esc(r.id)}）</p>
    <div>发件：${addrChip(r.from)}</div>
    <div>收件：${r.to.map(addrChip).join("")}${cc ? " 抄送：" + cc : ""}</div>
    <p class="muted">密送箱未出现在信封中；本次受理不改变任何副本的已读状态。</p>`;
}

function showReceipt(msg, warn) {
  $("#receipt-panel").hidden = false;
  $("#receipt").innerHTML = `<p class="${warn ? "warn" : ""}">${esc(msg)}</p>`;
}

$("#btn-reply").addEventListener("click", () => send("single"));
$("#btn-reply-all").addEventListener("click", () => send("all"));

// 普通邮件（非版本化目录附件）仍走整文件旧接口，操作对象锁定当前阅读区。
$("#btn-file").addEventListener("click", async () => {
  const target = state.current;
  if (!target || target.catalog) return;
  const session = state.session;
  $("#file-hint").textContent = `正在下载 ${target.attachmentName}…`;
  try {
    const r = await fetch(`/api/attachment/${target.box}/${target.n}`);
    if (!r.ok) throw new Error(String(r.status));
    const buf = await r.arrayBuffer();
    if (session !== state.session || !state.current || state.current.id !== target.id) return;
    saveBlob(buf, target.attachmentName);
    $("#file-hint").textContent = `已下载 ${target.attachmentName}（归属 ${target.box} 箱 #${target.n}）`;
  } catch (err) {
    $("#file-hint").textContent = `下载失败：${err.message}`;
  }
});

init().catch((err) => {
  $("#list").innerHTML = `<span class="empty">初始化失败：${esc(err.message)}</span>`;
});
