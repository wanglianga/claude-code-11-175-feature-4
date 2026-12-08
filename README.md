# 本地多账号邮件工作台 · 可恢复附件交付

一个纯本地、纯前端 + 标准库 Python 服务的多账号邮件工作台。所有地址、邮件与投递均为
**虚构样本**（`*.example.test`），不连接任何真实邮件服务。本次在既有“多账号竞态隔离”
基础上，交付**可恢复的附件下载**，并修复两个发布页缺陷：

1. 下载进度停顿后，恢复时把已经完整收到的内容重新下载（重复收取已得字节）；
2. 公用电脑上换账号打开页面，会看到上一位读者的附件文件名与断点。

## 1. 附件交付设计（本题核心）

| 要求 | 实现 |
| --- | --- |
| 同一封邮件的原件 + 小型速览 | 甲的 A3 邮件带固定原件 **A17 v1**（768 KiB）与 19 字节速览；先“读速览”核对页码再取原件 |
| 原邮件保留**固定附件版本** | 版本目录 `data/lab.json` 给出版本号 `v1`、不可变 `ETag`（含整文件 SHA256 前 12 位）、整文件与每段 SHA256；邮件 JSON 只存 `attachmentId+version` 指针，永不改写 |
| 可恢复、不重收 | 原件按 4 个固定 192 KiB 分段文件交付，支持 HTTP `Range`(206)；客户端只把**已确认的完整分段**落为断点，继续时仅请求缺失分段，已收字节不重复下载 |
| 下载权限由**当前邮箱的收件副本**决定 | 服务端按 `/api/attach/<当前箱>/<邮件id>/...` 定位“本箱是否持有这封收件副本”；他箱邮件（含猜 URL）一律 `403`。服务端不保存任何下载进度，无跨账号断点可泄漏 |
| 断点不串账号 | 浏览器本地状态按 `箱 → 邮件` 双层分键（`localStorage`），切箱/冷开只读当前箱自己的键；乙箱页面不会出现甲的文件名或断点 |
| 同名 A17 / B17 来自不同邮件、内容不同 | 甲的 A3→A17 v1（768 KiB 二进制）；乙的 B3→B17 v2（14 字节 `B17 version 2`），各自独立版本与哈希 |
| 暂停期间版本被撤回 | 撤回只把固定版本标记为 revoked：之后原件/速览/分段请求返回 `410` 且零字节，界面只提示“已失效”；旧分段保留但**绝不拼接进替代版**，邮件仍引用原 `v1`（`replacedBy=null`），不产生新文件 |
| 受控延迟 / 固定文件 / 本地分段输入 | 延迟在 `data/lab.json` 的 `delay_ms` 配置；固定文件在 `data/files/`；另提供 3 个 64 KiB 尾段（`A17-tail-0..2.bin`）作为“可用的本地分段输入”，可从暂停态用尾段补齐末段并整文件校验 |

每个分段响应都带固定 `ETag`，客户端全程回传 `If-Match`：版本不匹配返回 `412`，撤回返回
`410`，从协议层杜绝把旧段拼进不同版本。

## 2. 目录结构

```
.
├── data/
│   ├── lab.json            # 账号、邮件归属、附件版本目录（哈希/分段/延迟）
│   ├── mail/               # 每封邮件正文 JSON 与普通附件 .txt（含新增 A3/B3）
│   └── files/              # 固定附件文件：A17 原件/4 分段/3 尾段/速览、B17 原件
├── server/lab.py           # 标准库 HTTP 服务：静态托管 + 邮件 API + 版本化附件 API + 遥测
├── site/
│   ├── index.html          # 工作台界面（含可恢复附件面板）
│   └── app.js              # 分箱断点、版本校验、分段续传、撤回守卫、指标计量
├── tests/
│   ├── run-checks.mjs      # Playwright 浏览器验证（8 场景 68 断言）
│   └── run.sh              # 一键运行验证
├── records/                # 浏览器记录（HAR/trace/截图/下载/流量汇总/状态）
├── Dockerfile
└── docker-compose.yml
```

## 3. 本地启动

### 方式 A：直接用容器自带 Python（无第三方依赖）

```bash
/opt/python-3.12/bin/python3 server/lab.py --port 8000
# 打开输出的 http://127.0.0.1:8000 ；端口传 0 则随机分配
```

### 方式 B：Docker / Compose（一键启动）

```bash
docker compose up --build
# 浏览器访问 http://127.0.0.1:8000
```

> 当前交付容器内没有 Docker 守护进程，Dockerfile/Compose 已交付但未在本容器实际构建；
> 已用与容器 `CMD` 等价的 `python3 server/lab.py --host 0.0.0.0 --port 8000` 验证可启动，
> 页面、静态脚本与附件接口均返回 200。

### 测试账号（全部为虚构样本地址）

| 视图 | 名称 | 地址 | 持有的版本化附件 |
| --- | --- | --- | --- |
| 甲箱 A | 客服甲 | `agent-a@example.test` | A3 邮件 → **A17 v1**（原件 + 速览） |
| 乙箱 B | 客服乙 | `agent-b@example.test` | B3 邮件 → **B17 v2**（同名但不同内容） |
| 客户箱 | 客户箱（原发件人） | `customer@example.test` | 仅回复副本 |
| 密送箱 | 审计密送 | `audit-bcc@example.test` | 仅原信密送副本 |

### 重置数据（已读、回复副本、撤回状态、服务端遥测全部清空）

```bash
curl -X POST http://127.0.0.1:8000/api/reset
```

## 4. 附件相关接口

- `GET /api/attach/<box>/<mailId>/manifest`：该箱该封的**固定版本清单**（版本号、ETag、整文件/分段 SHA256、尺寸、分段与速览 URL、是否 revoked）。他箱邮件返回 `403`。
- `GET /api/attach/<box>/<mailId>/preview`：小型速览；撤回后 `410`。
- `GET /api/attach/<box>/<mailId>/segment/<i>`：第 i 个 192 KiB 固定分段，支持 `Range`(206) 与 `If-Match`（版本不符 `412`，撤回 `410`）。
- `GET /api/attach/<box>/<mailId>/tail-segment/<i>`：64 KiB 本地尾段输入（3 段覆盖末 192 KiB）。
- `POST /api/attach/<box>/<mailId>/revoke`：撤回固定版本（演示用，持久化）。
- `GET /api/telemetry`：服务端记录的每个附件请求（类型、状态码、实发字节、Range、ETag）。
- 普通邮件（A1/A2/B1/B2）仍走原 `GET /api/attachment/<box>/<n>` 整文件接口，行为不变。

## 5. 浏览器验证（验证方式与实测结论）

### 运行

```bash
bash tests/run.sh
```

脚本自动启动服务，为每个场景创建**全新浏览器上下文**（冷 HTTP 缓存），用预装 Chromium
（Playwright 1.65.1，chromium-1255）执行，记录写入 `records/`。最近一次实测：

```
=== 68 passed, 0 failed, 68 total ===
```

### 八个验证场景

1. `s1-a-preview-pause`：甲读速览（19 B 单独记录）→ 取前三段后暂停；恰好 3 个分段请求、589824 B，断点按箱持久化并绑定 A17 v1，重复字节 0。
2. `s2-b-no-leak`：注入甲的断点后切乙箱；乙附件区无 A17/断点字样，会话内零 A17/A3 请求，直连甲的清单/分段 URL 均 `403`。
3. `s3-b-own-download`：乙冷会话下载自己同名的 B17 v2，内容 `B17 version 2`，SHA256 与固定文件一致。
4. `s4-a-cold-resume`：**独立冷会话**（storageState 保留本箱断点、HTTP 缓存全新）切回甲，认出 A17 v1 暂停断点；继续后只发 1 个分段请求、仅收第 4 段 192 KiB，保存完整 768 KiB 且整文件 SHA256 与固定凭证一致。
5. `s5-revoke-during-pause`：暂停期间撤回；按钮禁用、只提示已失效，直连分段 `410` 且零字节，不保存文件，旧三段保留但作业标记 revoked，邮件仍固定引用 v1。
6. `s5b-a-tail-input`：用 3 个 64 KiB 本地尾段输入补齐末段，整文件 SHA256 仍与 v1 一致，尾段窗口单独计量。
7. `s6-a-whole`：连续下载恰好 4 个分段请求（顺序 0,1,2,3）、768 KiB、重复字节 0，记录首段等待。
8. `s7` 服务端语义 + `s8-legacy-regression`：Range 206、If-Match 412、跨箱 403、撤回 410；普通邮件已读边界、旧附件接口、单回/回全信封均无回归。

### 关键实测数据（Chromium 实测响应体，来自 `records/traffic-summary.json`）

| 口径 | 实测 | 说明 |
| --- | --- | --- |
| **续传窗口（继续→保存）原件响应体** | **196608 B（192 KiB），上限 320 KiB = 327680 B** | 冷会话只收到缺失的第 4 段 |
| 续传窗口分段请求数 | **1** | 不重收前三段 |
| 窗口外速览字节 | 19 B | s1 单独记录，不进续传窗口 |
| 窗口外前段字节 | 589824 B（3×192 KiB，3 个请求） | s1 单独记录 |
| 重复收到的原件字节 | **0 B**（暂停恢复 / 连续下载 / 尾段均为 0） | 已确认分段不再请求 |
| 连续下载请求数 | 4（segment 0,1,2,3） | 整文件 786432 B |
| 首段等待 | 124 ms（受控延迟分段 0=120ms） | 页面指标区与汇总均记录 |
| 本地尾段输入 | 3 请求 × 65536 B = 196608 B | 整文件哈希仍一致 |
| 保存文件哈希 | A17 `987d076a…eae2c3`；B17 `d68c909…c3613` | 与 `data/files` 固定文件 SHA256 完全一致 |

### 实际下载字节核验

- `records/downloads/A17-v1.bin`、`whole-A17-v1.bin`、`tail-A17-v1.bin`：均 786432 B，SHA256 `987d076a03f00ee8b3c22cc6bb22f18e3c7e185158b551a7fcd487aee5eae2c3`，与 A17 v1 固定凭证一致。
- `records/downloads/B17-v2.bin`：14 B，SHA256 `d68c909547f12c79d3d81e77359128c6d943d9aa12a37c589f53e6f15edc3613`，内容 `B17 version 2`，与 A17 明确不同。
- `records/downloads/legacy-B1.txt`：普通邮件旧附件回归样本，内容 `B1 original`。

### 浏览器记录位置

- HAR（响应体内联）：`records/har/s1…s8*.har`
- Trace（含快照/截图）：`records/traces/*.zip`，查看：
  `NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/npx playwright show-trace records/traces/s4-a-cold-resume.zip`
- 截图：`records/screenshots/*.png`
- 逐请求流量：`records/traffic.json`；分窗口汇总：`records/traffic-summary.json`；
  断言结构化结果：`records/verification.json`

### 人工核对要点

- 甲箱打开 A3 → 读速览 → 取前三段暂停；刷新/重开页面仍认出 A17 v1 暂停断点，继续后只下载第 4 段即得到完整原件。
- 切到乙箱打开 B3：看不到任何甲的 A17 信息；乙可正常下载自己的 B17 v2；在 DevTools 里直连 `/api/attach/B/A3/...` 得到 403。
- 暂停时点“撤回版本（演示）”：附件区只提示已失效，所有原件按钮禁用，不产生下载；`/api/attach/A/A3/manifest` 仍显示版本 v1、revoked=true。

## 6. 备注

- 已读/回复副本持久化在 `records/state.json`，撤回状态在 `records/revoked.json`；删除文件或调用 `/api/reset` 即恢复初始状态。
- 全程仅使用 Python 标准库与预装的 Node/Playwright，无需联网安装运行时依赖。
