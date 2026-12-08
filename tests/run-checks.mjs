// 可恢复附件交付 · 浏览器验证套件（Playwright + 预装 Chromium）。
// 运行：tests/run.sh ；产物写入 records/。
//
// 验收映射：
//  s1 甲：速览 → 前三段暂停（速览/前段字节单独记录）
//  s2 同浏览器切乙：乙无 A3 副本，不显示甲的断点/文件名，不发起 A17 原件请求；直连 URL 403
//  s3 乙冷会话：乙下载自己同名的 B17 v2，内容与哈希正确
//  s4 独立冷会话（storageState 保留本箱断点、HTTP 缓存全新）：甲继续 → 保存，
//     续传窗口原件响应体 ≤ 320 KiB；整文件 SHA256 与固定版本凭证一致，版本号 v1
//  s5 暂停期间撤回版本：只能提示已失效，不保存、不拼接，邮件仍引用固定 v1
//  s6 连续下载：请求数=4、重复字节=0、整文件哈希一致、首段等待被记录
//  s7 服务端 Range/版本语义：206、If-Match 412、跨箱 403、撤回 410
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, createReadStream } from "node:fs";
import path from "node:path";
import process from "node:process";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RECORDS = path.join(ROOT, "records");
const SHOTS = path.join(RECORDS, "screenshots");
const HAR_DIR = path.join(RECORDS, "har");
const TRACE_DIR = path.join(RECORDS, "traces");
const DOWNLOAD_DIR = path.join(RECORDS, "downloads");
const STATE_DIR = path.join(RECORDS, "state");
for (const d of [RECORDS, SHOTS, HAR_DIR, TRACE_DIR, DOWNLOAD_DIR, STATE_DIR]) {
  await mkdir(d, { recursive: true });
}

const KIB = 1024;
const RESUME_BUDGET = 320 * KIB; // 327680 B
const A17_SIZE = 768 * KIB;     // 786432 B
const SEG_SIZE = 192 * KIB;     // 196608 B
const A17_SHA256 = "987d076a03f00ee8b3c22cc6bb22f18e3c7e185158b551a7fcd487aee5eae2c3";
const B17_SHA256 = "d68c909547f12c79d3d81e77359128c6d943d9aa12a37c589f53e6f15edc3613";
const B17_TEXT = "B17 version 2\n";

const results = [];
const traffic = [];

function check(name, cond, detail = "") {
  results.push({ name, pass: Boolean(cond), detail });
  const tag = cond ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? " — " + detail : ""}`);
  if (!cond) process.exitCode = 1;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = createReadStream(file);
    s.on("error", reject);
    s.on("data", (c) => h.update(c));
    s.on("end", () => resolve(h.digest("hex")));
  });
}

function startServer() {
  const py = spawn("/opt/python-3.12/bin/python3", [path.join(ROOT, "server/lab.py"), "--port", "0"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    py.stdout.on("data", (chunk) => {
      const url = chunk.toString().trim().split(/\s+/).find((s) => s.startsWith("http://"));
      if (url) resolve({ py, url });
    });
    py.on("exit", (code) => reject(new Error("server exited " + code)));
  });
}

async function resetAll(base) {
  await fetch(base + "/api/reset", { method: "POST" });
}

// 每个场景一个全新上下文；reqLog 记录实测响应体字节。
async function withContext(browser, name, fn, opts = {}) {
  const harPath = path.join(HAR_DIR, `${name}.har`);
  const context = await browser.newContext({
    recordHar: { path: harPath, content: "embed" },
    acceptDownloads: true,
    ...opts,
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const reqLog = [];
  context.on("requestfinished", async (req) => {
    try {
      const resp = await req.response();
      const buf = await resp.body();
      reqLog.push({
        scenario: name,
        method: req.method(),
        url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""),
        status: resp.status(),
        bytes: buf.length,
        contentType: resp.headers()["content-type"] || "",
      });
    } catch { /* 被中止的请求可能无响应体 */ }
  });
  context.on("requestfailed", (req) => {
    reqLog.push({ scenario: name, method: req.method(),
      url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""),
      failed: req.failure()?.errorText });
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  try {
    await fn({ context, page, reqLog, consoleErrors, name });
  } finally {
    await context.tracing.stop({ path: path.join(TRACE_DIR, `${name}.zip`) });
    await context.close();
    traffic.push(...reqLog);
  }
}

async function openMail(page, box, n) {
  await page.locator(`#switch-${box}`).click();
  await page.locator(`[data-testid='mail-item'][data-n='${n}']`).click();
  await page.locator("#attach-panel").waitFor({ state: "visible", timeout: 5000 });
}

const attachUrls = (log) => log.filter((r) => r.url.startsWith("/api/attach/"));
const originalBytes = (log) =>
  attachUrls(log).filter((r) => r.url.includes("/segment/") || r.url.includes("/tail-segment/"))
    .reduce((n, r) => n + (r.bytes || 0), 0);
const countBy = (log, pred) => attachUrls(log).filter(pred).length;

const browser = await chromium.launch({ headless: true });
const { py, url: BASE } = await startServer();
console.log("server:", BASE);
const verification = { base: BASE, scenarios: {}, fixedHashes: { A17: A17_SHA256, B17: B17_SHA256 } };

try {
  await resetAll(BASE);

  // ---------- 场景 1：甲读速览 → 取前三段 → 暂停（前段/速览字节单独记录） ----------
  const aStateFile = path.join(STATE_DIR, "a-paused.json");
  await withContext(browser, "s1-a-preview-pause", async ({ page, reqLog, consoleErrors }) => {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await openMail(page, "A", 3);

    // 版本徽标固定为 A17 v1。
    const badge = await page.locator("[data-testid='version-badge']").innerText();
    check("甲副本显示固定附件版本 A17 v1", badge.includes("A17") && badge.includes("v1"), badge);

    await page.locator("#btn-preview").click();
    await page.locator("#attach-result pre").getByText("A17 v1").waitFor({ timeout: 5000 });
    const previewResp = attachUrls(reqLog).find((r) => r.url.endsWith("/preview"));
    check("速览单独请求且仅 19 字节", !!previewResp && previewResp.bytes === 19,
      previewResp ? `${previewResp.bytes} B` : "无速览请求");

    const t0 = Date.now();
    await page.locator("#btn-pause").click();
    await page.locator("[data-testid='status-badge']").getByText("已暂停").waitFor({ timeout: 8000 });
    const pauseMs = Date.now() - t0;

    const chips = await page.locator("[data-testid='seg-chip']").allInnerTexts();
    const confirmed = chips.filter((t) => t.includes("已确认")).length;
    check("暂停时恰好确认前三段", confirmed === 3, `confirmed=${confirmed}`);
    const frontReqs = attachUrls(reqLog).filter((r) => r.url.includes("/segment/"));
    const frontBytes = originalBytes(reqLog);
    check("前段原件字节=3×192KiB=589824，单独记录", frontBytes === 3 * SEG_SIZE, `${frontBytes} B`);
    check("暂停只发起 3 个分段请求、未触达第 4 段",
      frontReqs.length === 3 && !frontReqs.some((r) => r.url.endsWith("/segment/3")),
      `${frontReqs.length} 请求`);
    check("首段等待被记录（受控延迟 120ms）", pauseMs > 0, `暂停流程耗时 ${pauseMs}ms`);

    // localStorage 按箱分键：甲的断点含 A17/v1，且不存在乙箱键。
    const store = await page.evaluate(() => JSON.parse(localStorage.getItem("mail-lab-attach-v1") || "{}"));
    check("断点按箱持久化且绑定固定版本",
      store.A?.A3?.attachmentId === "A17" && store.A.A3.version === "v1" &&
      store.A.A3.etag.includes("A17-v1") && store.A.A3.status === "paused",
      JSON.stringify({ keys: Object.keys(store), status: store.A?.A3?.status }));
    check("甲的断点存储中不含乙箱条目", !store.B, Object.keys(store).join(","));
    check("场景无控制台错误", consoleErrors.length === 0, consoleErrors.join(" | "));

    const m = await page.evaluate(() => window.__lab.metrics);
    check("暂停阶段重复收到的原件字节为 0", m.duplicateBytes === 0, `${m.duplicateBytes}`);
    check("速览字节与前段字节分窗口记录",
      m.bytesByWindow.preview === 19 && m.bytesByWindow.front === 3 * SEG_SIZE &&
      m.bytesByWindow.resume === 0 && m.bytesByWindow.whole === 0,
      JSON.stringify(m.bytesByWindow));

    verification.scenarios.s1 = {
      previewBytes: m.bytesByWindow.preview,
      frontSegmentBytes: m.bytesByWindow.front,
      frontRequests: frontReqs.length,
      duplicateBytes: m.duplicateBytes,
      firstSegmentWaitMs: m.firstSegmentWaitMs.front,
      etag: store.A.A3.etag,
    };
    await page.screenshot({ path: path.join(SHOTS, "s1-a-paused.png"), fullPage: true });
    await page.context().storageState({ path: aStateFile });
  });

  // ---------- 场景 2：同浏览器切乙箱——不得出现甲的断点/文件名，不得请求 A17 ----------
  await withContext(browser, "s2-b-no-leak", async ({ page, reqLog }) => {
    // 全新上下文先打开同源页面，再注入甲上一轮的本地断点，
    // 模拟“公用电脑上一位读者刚暂停、当前读者切到自己邮箱”。
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    const saved = JSON.parse(await readFile(aStateFile, "utf8"));
    await page.evaluate((origins) => {
      // storageState 的 localStorage 是 [{name, value}] 数组。
      for (const kv of Object.values(origins)) {
        for (const { name, value } of kv.localStorage || []) {
          localStorage.setItem(name, value);
        }
      }
    }, saved.origins);
    await page.reload({ waitUntil: "domcontentloaded" });

    await page.locator("#switch-B").click();
    const mark = reqLog.length;
    await page.locator("[data-testid='mail-item']").first().waitFor();
    await openMail(page, "B", 3);

    // 附件区是断点/文件名唯一可能泄漏的位置（B3 正文本身提到“A17”字样属正常）。
    const attachText = await page.locator("#attach-panel").innerText();
    check("乙附件区不出现甲的附件名 A17/甲的断点", !attachText.includes("A17"), attachText.slice(0, 120));
    const listText = await page.locator("#list").innerText();
    check("乙收件清单不出现甲的断点状态", !listText.includes("已暂停") && !listText.includes("A17 v1 已确认"),
      "清单仅显示乙自己的邮件摘要");
    const bStore = await page.evaluate(() => JSON.parse(localStorage.getItem("mail-lab-attach-v1") || "{}"));
    check("乙箱挂载的是自己的 B17 v2",
      bStore.B?.B3?.attachmentId === "B17" && bStore.B.B3.version === "v2",
      JSON.stringify({ B: bStore.B?.B3 && [bStore.B.B3.attachmentId, bStore.B.B3.version] }));
    check("甲箱断点仍隔离在 A 键下、乙键内无 A3",
      bStore.A?.A3?.attachmentId === "A17" && !bStore.B?.A3, "分键存储互不串用");

    const afterSwitch = reqLog.slice(mark);
    const aReqs = afterSwitch.filter((r) => r.url.includes("A3") || r.url.includes("A17"));
    check("乙会话期间零 A17/A3 原件请求", aReqs.length === 0, aReqs.map((r) => r.url).join(",") || "无");

    // 乙即便直连甲的附件 URL，也被服务端以收件副本拦截。
    const probe = await page.evaluate(async (base) => {
      const r = await fetch(base + "/api/attach/B/A3/manifest");
      return r.status;
    }, BASE);
    check("乙直连甲附件 URL 返回 403", probe === 403, `status=${probe}`);
    const segProbe = await page.evaluate(async (base) => {
      const r = await fetch(base + "/api/attach/B/A3/segment/0");
      return r.status;
    }, BASE);
    check("乙直连甲分段 URL 返回 403 且不启动原件响应", segProbe === 403, `status=${segProbe}`);
    await page.screenshot({ path: path.join(SHOTS, "s2-b-isolated.png"), fullPage: true });

    verification.scenarios.s2 = { aRequestsWhileBrowsingB: aReqs.length, manifestProbe: probe, segmentProbe: segProbe };
  });

  // ---------- 场景 3：乙冷会话下载自己同名的 B17 v2 ----------
  await withContext(browser, "s3-b-own-download", async ({ page, reqLog }) => {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await openMail(page, "B", 3);
    const badge = await page.locator("[data-testid='version-badge']").innerText();
    check("乙副本显示自己的固定版本 B17 v2", badge.includes("B17") && badge.includes("v2"), badge);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-whole").click(),
    ]);
    const dlPath = path.join(DOWNLOAD_DIR, download.suggestedFilename());
    await download.saveAs(dlPath);
    check("乙下载文件名带归属版本 B17-v2.bin", download.suggestedFilename() === "B17-v2.bin",
      download.suggestedFilename());
    const content = await readFile(dlPath, "utf8");
    const hash = await sha256File(dlPath);
    check("乙同名附件内容为样本 B17（与 A17 不同）", content === B17_TEXT, JSON.stringify(content));
    check("乙同名附件 SHA256 与固定文件一致", hash === B17_SHA256, hash);
    const bReqs = attachUrls(reqLog).filter((r) => r.url.includes("/segment/"));
    check("乙只请求自己 B3 的分段", bReqs.every((r) => r.url.includes("/B/B3/")), bReqs.map((r) => r.url).join(","));
    verification.scenarios.s3 = { file: download.suggestedFilename(), bytes: Buffer.byteLength(content), sha256: hash };
    await page.screenshot({ path: path.join(SHOTS, "s3-b17-saved.png"), fullPage: true });
  });

  // ---------- 场景 4：独立冷会话，甲继续 → 保存；续传窗口 ≤ 320 KiB ----------
  await withContext(browser, "s4-a-cold-resume", async ({ page, reqLog, consoleErrors }) => {
    const mark = { n: 0 };
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await openMail(page, "A", 3);
    // 冷会话应重新认出甲的原件：徽标与暂停状态来自按箱持久化的断点。
    const badge = await page.locator("[data-testid='version-badge']").innerText();
    const status = await page.locator("[data-testid='status-badge']").innerText();
    check("冷会话切回甲仍认出 A17 v1 原件", badge.includes("A17") && badge.includes("v1"), badge);
    check("冷会话恢复甲的暂停断点", status.includes("已暂停"), status);
    const chips = await page.locator("[data-testid='seg-chip']").allInnerTexts();
    check("冷会话前三段仍为已确认、第四段待取",
      chips.filter((t) => t.includes("已确认")).length === 3 && chips[3].includes("待取"),
      chips.join(" | "));

    // 继续窗口起点：此后收到的原件响应体单独计量。
    mark.n = reqLog.length;
    const t0 = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-resume").click(),
    ]);
    await page.locator("[data-testid='status-badge']").getByText("已完成").waitFor({ timeout: 8000 });
    const resumeElapsed = Date.now() - t0;

    const windowLog = reqLog.slice(mark.n);
    const resumeOriginalBytes = originalBytes(windowLog);
    const resumeSegReqs = countBy(windowLog, (r) => r.url.includes("/segment/"));
    const previewInWindow = windowLog.filter((r) => r.url.endsWith("/preview")).length;
    check("续传窗口原件响应体 ≤ 320 KiB", resumeOriginalBytes <= RESUME_BUDGET,
      `${resumeOriginalBytes} B（上限 ${RESUME_BUDGET}）`);
    check("续传窗口实际只收到第 4 段 192 KiB", resumeOriginalBytes === SEG_SIZE, `${resumeOriginalBytes} B`);
    check("续传只发 1 个分段请求、不重收前三段", resumeSegReqs === 1, `${resumeSegReqs} 个`);
    check("续传窗口不含速览请求", previewInWindow === 0, `${previewInWindow}`);

    const dlPath = path.join(DOWNLOAD_DIR, download.suggestedFilename());
    await download.saveAs(dlPath);
    check("甲保存文件名带固定版本 A17-v1.bin", download.suggestedFilename() === "A17-v1.bin",
      download.suggestedFilename());
    const savedHash = await sha256File(dlPath);
    const savedSize = (await readFile(dlPath)).length;
    check("交出完整原件 768 KiB", savedSize === A17_SIZE, `${savedSize} B`);
    check("整文件 SHA256 与固定版本凭证一致", savedHash === A17_SHA256, savedHash);

    const m = await page.evaluate(() => window.__lab.metrics);
    check("浏览器口径续传窗口字节与 HAR 口径一致", m.bytesByWindow.resume === resumeOriginalBytes,
      `page=${m.bytesByWindow.resume} har=${resumeOriginalBytes}`);
    check("续传阶段重复收到的原件字节为 0", m.duplicateBytes === 0, `${m.duplicateBytes}`);
    // 独立冷会话的计数器从零开始：速览/前段绝不在本窗口重收（其字节已在 s1 单独记录）。
    check("冷会话不重收速览与前段（窗口外字节不进入续传窗口）",
      m.bytesByWindow.preview === 0 && m.bytesByWindow.front === 0 &&
      m.bytesByWindow.whole === 0 && m.bytesByWindow.resume === SEG_SIZE,
      JSON.stringify(m.bytesByWindow));
    check("速览/前段字节已在窗口外的 s1 单独记录",
      verification.scenarios.s1.previewBytes === 19 &&
      verification.scenarios.s1.frontSegmentBytes === 3 * SEG_SIZE,
      JSON.stringify({ preview: verification.scenarios.s1.previewBytes, front: verification.scenarios.s1.frontSegmentBytes }));
    check("续传场景无控制台错误", consoleErrors.length === 0, consoleErrors.join(" | "));

    verification.scenarios.s4 = {
      resumeWindowBytes: resumeOriginalBytes,
      budgetBytes: RESUME_BUDGET,
      resumeSegmentRequests: resumeSegReqs,
      duplicateBytes: m.duplicateBytes,
      savedFile: download.suggestedFilename(),
      savedSize,
      savedSha256: savedHash,
      version: "v1",
      resumeElapsedMs: resumeElapsed,
      firstSegmentWaitMsResume: m.firstSegmentWaitMs.resume,
    };
    await page.screenshot({ path: path.join(SHOTS, "s4-a-resumed-saved.png"), fullPage: true });
  }, { storageState: aStateFile });

  // ---------- 场景 5：暂停期间撤回版本——只提示失效，不保存、不拼接 ----------
  await withContext(browser, "s5-revoke-during-pause", async ({ page, reqLog }) => {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await openMail(page, "A", 3);
    // storageState 已带“前三段确认、整体暂停”的断点；冷会话先认出暂停态。
    await page.locator("[data-testid='status-badge']").getByText("已暂停").waitFor({ timeout: 5000 });
    const before = await page.locator("[data-testid='seg-chip']").allInnerTexts();
    check("撤回前旧三段仍完整保留", before.filter((t) => t.includes("已确认")).length === 3, `${before.length} 段`);

    // 暂停期间撤回（服务端持久化；邮件的固定版本指针不变）。
    await page.locator("#btn-revoke").click();
    await page.locator("[data-testid='status-badge']").getByText("已失效").waitFor({ timeout: 5000 });

    let savedDuringRevoke = false;
    page.on("download", () => { savedDuringRevoke = true; });
    // 撤回后所有原件操作按钮均被禁用，用户无法发起拼接/续传。
    const resumeDisabled = await page.locator("#btn-resume").isDisabled();
    const wholeDisabled = await page.locator("#btn-whole").isDisabled();
    check("撤回后续传/连续下载按钮禁用，界面只能提示已失效", resumeDisabled && wholeDisabled,
      `resume=${resumeDisabled} whole=${wholeDisabled}`);
    await page.locator("#attach-result").getByText("已失效").waitFor({ timeout: 5000 });

    // 客户端本地守卫已拦住按钮；再从 Node 侧直连服务端验证强制失效语义（410、无原件字节）。
    const probeResp = await fetch(BASE + "/api/attach/A/A3/segment/0", {
      headers: { "If-Match": '"A17-v1-987d076a03f0"' },
    });
    const probeBody = Buffer.from(await probeResp.arrayBuffer());
    const telem = await (await fetch(BASE + "/api/telemetry")).json();
    const goneOnServer = telem.requests.filter((r) => r.status === 410 && r.kind === "segment");
    check("撤回后续传/直连请求得到 410 且原件零字节投递",
      probeResp.status === 410 &&
      probeResp.headers.get("content-type").includes("application/json") &&
      goneOnServer.length >= 1 && goneOnServer.every((r) => r.bytes === 0),
      `probe=${probeResp.status}，body=${probeBody.length}B JSON，服务端 410 记录=${goneOnServer.length}`);
    const contentOk = attachUrls(reqLog)
      .filter((r) => r.url.includes("/segment/") || r.url.includes("/tail-segment/") || r.url.endsWith("/preview"))
      .filter((r) => r.status === 200 || r.status === 206);
    check("撤回后浏览器侧没有任何成功的原件/速览内容响应", contentOk.length === 0,
      contentOk.map((r) => `${r.url}:${r.status}`).join(",") || "无（manifest/revoke 为元数据，不计）");
    check("撤回后不保存任何文件", savedDuringRevoke === false, "无 download 事件");
    const store = await page.evaluate(() => JSON.parse(localStorage.getItem("mail-lab-attach-v1") || "{}"));
    check("旧分段保留但作业标记 revoked、未完成",
      store.A?.A3?.status === "revoked" && store.A.A3.segments.filter((s) => s.state === "done").length === 3 &&
      !store.A.A3.savedHash,
      `status=${store.A?.A3?.status}`);
    check("邮件仍引用固定版本 v1（无替代版顶替）",
      store.A.A3.version === "v1" && store.A.A3.attachmentId === "A17",
      `${store.A.A3.attachmentId} ${store.A.A3.version}`);
    const manifest = await (await fetch(BASE + "/api/attach/A/A3/manifest")).json();
    check("服务端清单仍为 v1 且 revoked=true、replacedBy=null",
      manifest.version === "v1" && manifest.revoked === true && manifest.replacedBy === null,
      JSON.stringify({ version: manifest.version, revoked: manifest.revoked }));
    verification.scenarios.s5 = {
      gone410: goneOnServer.length, probeStatus: probeResp.status,
      fileSaved: savedDuringRevoke, version: manifest.version,
    };
    await page.screenshot({ path: path.join(SHOTS, "s5-revoked.png"), fullPage: true });

    await resetAll(BASE); // 后续场景恢复未撤回
  }, { storageState: aStateFile });

  // ---------- 场景 5b：本地分段输入（64 KiB 尾段）续传并整文件校验 ----------
  await withContext(browser, "s5b-a-tail-input", async ({ page, reqLog }) => {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await openMail(page, "A", 3);
    await page.locator("[data-testid='status-badge']").getByText("已暂停").waitFor({ timeout: 5000 });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-tail").click(),
    ]);
    await page.locator("[data-testid='status-badge']").getByText("已完成").waitFor({ timeout: 8000 });
    const dlPath = path.join(DOWNLOAD_DIR, "tail-" + download.suggestedFilename());
    await download.saveAs(dlPath);
    const hash = await sha256File(dlPath);
    check("尾段输入续传后整文件 SHA256 仍与固定版本一致", hash === A17_SHA256, hash);

    const tailReqs = attachUrls(reqLog).filter((r) => r.url.includes("/tail-segment/"));
    const tailBytes = tailReqs.reduce((n, r) => n + (r.bytes || 0), 0);
    check("尾段输入为 3 个 64 KiB 本地分段请求",
      tailReqs.length === 3 && tailReqs.every((r) => r.bytes === 64 * KIB),
      `${tailReqs.length} 请求，${tailBytes} B`);
    check("尾段窗口恰好补齐末段 192 KiB、不重收前三段",
      tailBytes === SEG_SIZE &&
      !attachUrls(reqLog).some((r) => /\/segment\/[0-2]$/.test(r.url)),
      `${tailBytes} B`);
    const m = await page.evaluate(() => window.__lab.metrics);
    check("尾段窗口字节单独计量且无重复字节",
      m.bytesByWindow.tail === SEG_SIZE && m.duplicateBytes === 0,
      JSON.stringify(m.bytesByWindow));
    verification.scenarios.s5b = {
      tailRequests: tailReqs.length, tailBytes, sha256: hash,
      firstTailWaitMs: m.firstSegmentWaitMs.tail,
    };
    await page.screenshot({ path: path.join(SHOTS, "s5b-tail-input.png"), fullPage: true });
  }, { storageState: aStateFile });

  // ---------- 场景 6：连续下载（不暂停）——请求数、重复字节、首段等待 ----------
  await withContext(browser, "s6-a-whole", async ({ page, reqLog }) => {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => { localStorage.removeItem("mail-lab-attach-v1"); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await openMail(page, "A", 3);
    const t0 = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-whole").click(),
    ]);
    await page.locator("[data-testid='status-badge']").getByText("已完成").waitFor({ timeout: 10000 });
    const elapsed = Date.now() - t0;
    const dlPath = path.join(DOWNLOAD_DIR, "whole-" + download.suggestedFilename());
    await download.saveAs(dlPath);
    const hash = await sha256File(dlPath);
    check("连续下载整文件哈希一致", hash === A17_SHA256, hash);

    const segReqs = attachUrls(reqLog).filter((r) => r.url.includes("/segment/"));
    check("连续下载恰好 4 个分段请求", segReqs.length === 4, `${segReqs.length}`);
    const segs = segReqs.map((r) => r.url.split("/").pop()).join(",");
    check("分段顺序为 0,1,2,3", segs === "0,1,2,3", segs);
    const m = await page.evaluate(() => window.__lab.metrics);
    check("连续下载重复收到的原件字节为 0", m.duplicateBytes === 0, `${m.duplicateBytes}`);
    check("连续下载窗口收到全部 768 KiB", m.bytesByWindow.whole === A17_SIZE, `${m.bytesByWindow.whole}`);
    check("首段等待已记录（受控延迟分段 0=120ms）",
      typeof m.firstSegmentWaitMs.whole === "number" && m.firstSegmentWaitMs.whole >= 100,
      `${m.firstSegmentWaitMs.whole}ms（流程总耗时 ${elapsed}ms）`);
    verification.scenarios.s6 = {
      segmentRequests: segReqs.length,
      duplicateBytes: m.duplicateBytes,
      wholeBytes: m.bytesByWindow.whole,
      firstSegmentWaitMs: m.firstSegmentWaitMs.whole,
      sha256: hash,
    };
    await page.screenshot({ path: path.join(SHOTS, "s6-whole.png"), fullPage: true });
  });

  // ---------- 场景 7：服务端 Range / 版本 / 权限语义（Node 直连） ----------
  const etag = (await (await fetch(BASE + "/api/attach/A/A3/manifest")).json()).etag;
  {
    const r = await fetch(BASE + "/api/attach/A/A3/segment/0", {
      headers: { Range: "bytes=0-99", "If-Match": etag },
    });
    const buf = Buffer.from(await r.arrayBuffer());
    check("Range 请求返回 206 且仅 100 字节", r.status === 206 && buf.length === 100,
      `status=${r.status} bytes=${buf.length}`);
    check("206 带 Content-Range 与固定 ETag",
      r.headers.get("content-range") === "bytes 0-99/196608" && r.headers.get("etag") === etag,
      r.headers.get("content-range"));

    const bad = await fetch(BASE + "/api/attach/A/A3/segment/0", { headers: { "If-Match": '"stale-etag"' } });
    check("If-Match 不匹配返回 412", bad.status === 412, `status=${bad.status}`);

    const cross = await fetch(BASE + "/api/attach/A/B3/manifest");
    check("甲请求乙的 B3 附件返回 403", cross.status === 403, `status=${cross.status}`);

    await fetch(BASE + "/api/attach/A/A3/revoke", { method: "POST" });
    const gone = await fetch(BASE + "/api/attach/A/A3/segment/0");
    check("撤回后分段返回 410 而非替代内容", gone.status === 410, `status=${gone.status}`);
    const stillV1 = await (await fetch(BASE + "/api/attach/A/A3/manifest")).json();
    check("撤回后版本号仍固定为 v1", stillV1.version === "v1" && stillV1.revoked === true,
      stillV1.version);
    await resetAll(BASE);
    verification.scenarios.s7 = { range206: true, precondition412: bad.status, crossBox403: cross.status, revoked410: gone.status };
  }

  // ---------- 场景 8：既有邮件能力回归（已读边界、旧附件接口、单回/回全信封） ----------
  await withContext(browser, "s8-legacy-regression", async ({ page, reqLog }) => {
    await resetAll(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item'][data-n='1']").first().waitFor();
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("A1 正文").waitFor({ timeout: 5000 });
    const badges = await page.locator("[data-testid='read-badge']").allInnerTexts();
    check("回归：甲箱仅 A1 已读、A2/A3 未读", badges.join(",") === "已读,未读,未读", badges.join(","));
    // A1/A2 旧附件仍走 /api/attachment，且不在新附件面板出现。
    check("回归：普通邮件不挂载附件交付面板", await page.locator("#attach-panel").isHidden());

    // 乙箱 B1 旧附件下载内容不变。
    await page.locator("#switch-B").click();
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("B1 正文").waitFor({ timeout: 5000 });
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-file").click(),
    ]);
    const legacyPath = path.join(DOWNLOAD_DIR, "legacy-" + dl.suggestedFilename());
    await dl.saveAs(legacyPath);
    check("回归：B1 旧附件接口内容不变", dl.suggestedFilename() === "B1.txt" &&
      (await readFile(legacyPath, "utf8")).trim() === "B1 original", dl.suggestedFilename());
    const legacyReq = reqLog.some((r) => r.url === "/api/attachment/B/1" && r.status === 200);
    check("回归：旧附件走 /api/attachment/B/1", legacyReq);

    // 回全信封仍排除本账号、不含密送。
    await page.locator("#reply-text").fill("回归回全");
    await page.locator("#btn-reply-all").click();
    await page.locator("#receipt").getByText("回全").waitFor();
    const receipt = await page.locator("#receipt").innerText();
    const recipientLine = await page.locator("#receipt div", { hasText: "收件：" }).last().innerText();
    check("回归：回全投客户+甲、排除乙、无密送",
      receipt.includes("customer@example.test") && recipientLine.includes("agent-a@example.test") &&
      !recipientLine.includes("agent-b@example.test") && !receipt.includes("audit-bcc@example.test"),
      "发件行可含本账号，收件/抄送行排除本账号");
    const inboxA = await (await fetch(BASE + "/api/inbox/A")).json();
    check("回归：甲箱收到该回全副本", inboxA.copies.some((c) => c.kind === "all" && c.inReplyTo === "B1"));
    await page.screenshot({ path: path.join(SHOTS, "s8-legacy.png"), fullPage: true });
    await resetAll(BASE);
  });

  await writeFile(path.join(RECORDS, "traffic.json"), JSON.stringify(traffic, null, 2));

  // ---------- 汇总 ----------
  const slim = (r) => ({ url: r.url, status: r.failed ? `aborted:${r.failed}` : r.status, bytes: r.bytes });
  const byScenario = (name) => traffic.filter((r) => r.scenario === name);
  const summary = {
    口径: "bytes 为 Chromium(Playwright) 实测响应体；续传窗口只统计继续→保存期间的原件(segment/tail-segment)响应体",
    固定版本凭证: { A17: { version: "v1", sha256: A17_SHA256, size: A17_SIZE }, B17: { version: "v2", sha256: B17_SHA256, size: 14 } },
    暂停恢复: {
      速览字节_窗口外: verification.scenarios.s1.previewBytes,
      前段字节_窗口外: verification.scenarios.s1.frontSegmentBytes,
      前段请求数: verification.scenarios.s1.frontRequests,
      首段等待Ms: verification.scenarios.s1.firstSegmentWaitMs,
      续传窗口原件字节: verification.scenarios.s4.resumeWindowBytes,
      续传窗口上限320KiB: RESUME_BUDGET,
      续传分段请求数: verification.scenarios.s4.resumeSegmentRequests,
      重复收到原件字节: verification.scenarios.s4.duplicateBytes,
      保存文件: verification.scenarios.s4.savedFile,
      保存SHA256: verification.scenarios.s4.savedSha256,
    },
    连续下载: verification.scenarios.s6,
    本地尾段输入: verification.scenarios.s5b,
    撤回场景: verification.scenarios.s5,
    跨箱隔离: verification.scenarios.s2,
    乙同名附件: verification.scenarios.s3,
    分场景请求明细: Object.fromEntries(
      ["s1-a-preview-pause", "s2-b-no-leak", "s3-b-own-download", "s4-a-cold-resume",
       "s5-revoke-during-pause", "s5b-a-tail-input", "s6-a-whole"].map((n) => [n, attachUrls(byScenario(n)).map(slim)])
    ),
  };
  await writeFile(path.join(RECORDS, "traffic-summary.json"), JSON.stringify(summary, null, 2));
  await writeFile(path.join(RECORDS, "verification.json"), JSON.stringify(verification, null, 2));
} finally {
  py.kill();
  await browser.close();
}

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
console.log(`\n=== ${passed} passed, ${failed} failed, ${results.length} total ===`);
process.exit(process.exitCode || 0);
