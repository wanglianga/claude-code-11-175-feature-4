"""本地多账号邮件工作台（可恢复附件交付版）。

纯标准库实现：
- 静态托管前端（site/）与样本数据（data/）；
- 按 lab.json 注入网络延迟，复现旧正文晚到的竞态场景；
- 摘要 / 正文 / 附件分离：未读清单只取摘要，正文按需打开；
- 已读状态只在“打开正文”时于服务端落账；
- 单回只投原发件人；回全按公开地址投递并排除当前发件账号；密送箱永不收回复；
- 各收件箱副本独立持久化（records/state.json）。

附件交付（本题新增）：
- 原邮件始终引用“固定附件版本”（attachmentId + version + 不可变 ETag/SHA256），
  版本撤回后邮件引用不变，仅数据接口返回 410，绝不以替代版内容顶替；
- 下载权限由当前邮箱的收件副本决定：只有持有该封邮件的箱能命中附件接口，
  其他箱（含猜 URL）一律 403；服务端不保存任何下载进度，无跨账号断点可泄漏；
- 原件按固定分段文件交付并支持 HTTP Range（206）与 If-Match 版本校验，
  客户端可在已确认的完整分段处暂停、随后只取剩余分段，不重复收取已得字节；
- 每个附件请求写入内存遥测（/api/telemetry），供核对请求数、字节数与重复投递。
"""

import argparse
import hashlib
import json
import mimetypes
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
SITE_DIR = PROJECT_ROOT / "site"
MAIL_DIR = DATA_DIR / "mail"
FILES_DIR = DATA_DIR / "files"
STATE_PATH = PROJECT_ROOT / "records" / "state.json"
REVOKED_PATH = PROJECT_ROOT / "records" / "revoked.json"
TELEMETRY_LIMIT = 4096


class Store:
    """线程安全的已读 / 副本持久化存储。"""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.state = {
            "read": {"A": [], "B": []},
            "copies": {"A": [], "B": [], "from": [], "bcc": []},
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                for box in ("A", "B"):
                    self.state["read"][box] = list(saved.get("read", {}).get(box, []))
                for box in ("A", "B", "from", "bcc"):
                    self.state["copies"][box] = list(saved.get("copies", {}).get(box, []))
            except (ValueError, OSError):
                pass

    def _flush(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def is_read(self, box, mail_id):
        with self.lock:
            return mail_id in self.state["read"].get(box, [])

    def mark_read(self, box, mail_id):
        with self.lock:
            bucket = self.state["read"].setdefault(box, [])
            if mail_id not in bucket:
                bucket.append(mail_id)
                self._flush()
            return list(bucket)

    def add_copy(self, box, entry):
        with self.lock:
            self.state["copies"].setdefault(box, []).append(entry)
            self._flush()

    def copies(self, box):
        with self.lock:
            return list(self.state["copies"].get(box, []))

    def reset(self):
        with self.lock:
            self.state = {
                "read": {"A": [], "B": []},
                "copies": {"A": [], "B": [], "from": [], "bcc": []},
            }
            self._flush()


class Revocations:
    """被撤回的附件版本（attachmentId/version），持久化、可重置。"""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.revoked = set()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                self.revoked = {tuple(item) for item in saved.get("revoked", [])}
            except (ValueError, OSError):
                pass

    def _flush(self):
        tmp = self.path.with_suffix(".tmp")
        payload = {"revoked": sorted(list(self.revoked))}
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def is_revoked(self, attachment_id, version):
        with self.lock:
            return (attachment_id, version) in self.revoked

    def revoke(self, attachment_id, version):
        with self.lock:
            self.revoked.add((attachment_id, version))
            self._flush()

    def reset(self):
        with self.lock:
            self.revoked.clear()
            self._flush()


class AttachmentCatalog:
    """附件版本目录：启动时计算固定文件的尺寸与 SHA256，作为不可变版本凭证。"""

    def __init__(self, manifest: dict, data_dir: Path):
        self.data_dir = data_dir
        self.attachments = manifest.get("attachments", {})
        self.mailboxes = manifest["mailboxes"]
        self._hash_cache = {}
        self._prepare()

    def _read(self, rel_path):
        target = (self.data_dir / rel_path).resolve()
        if not str(target).startswith(str(self.data_dir.resolve())) or not target.is_file():
            raise FileNotFoundError(rel_path)
        return target.read_bytes()

    def _file_meta(self, rel_path):
        if rel_path not in self._hash_cache:
            data = self._read(rel_path)
            self._hash_cache[rel_path] = {
                "data": data,
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        return self._hash_cache[rel_path]

    def _prepare(self):
        # 预热：让首个请求的等待只包含配置的受控延迟，不含杂散磁盘抖动。
        for att in self.attachments.values():
            for ver in att["versions"].values():
                self._file_meta(ver["file"])
                for rel in ver.get("segmentFiles", []):
                    self._file_meta(rel)
                for chunk in ver.get("tailSegments", []):
                    self._file_meta(chunk["file"])
                if ver.get("preview"):
                    self._file_meta(ver["preview"])

    def locate_mail(self, box, mail_id):
        """按“当前邮箱的收件副本”定位邮件；他箱邮件返回 None（调用方回 403）。"""
        for item in self.mailboxes.get(box, []):
            if item.get("id") == mail_id:
                return item
        return None

    def resolve(self, box, mail_id):
        """返回 (邮件条目, 附件ID, 版本号, 版本文档)；无副本或非目录附件返回 None。"""
        item = self.locate_mail(box, mail_id)
        if not item or "attachmentId" not in item:
            return None
        attachment_id = item["attachmentId"]
        version = item["version"]
        att = self.attachments.get(attachment_id)
        ver = (att or {}).get("versions", {}).get(version)
        if not att or not ver:
            return None
        return item, attachment_id, version, ver

    def etag(self, attachment_id, version, ver):
        whole = self._file_meta(ver["file"])
        return f'"{attachment_id}-{version}-{whole["sha256"][:12]}"'

    def manifest_doc(self, box, mail_id, revoked):
        resolved = self.resolve(box, mail_id)
        if not resolved:
            return None
        item, attachment_id, version, ver = resolved
        whole = self._file_meta(ver["file"])
        etag = self.etag(attachment_id, version, ver)
        segment_size = ver["segmentSize"]
        segments = []
        for index, rel in enumerate(ver.get("segmentFiles", [])):
            meta = self._file_meta(rel)
            start = index * segment_size
            segments.append({
                "index": index,
                "url": f"/api/attach/{box}/{mail_id}/segment/{index}",
                "start": start,
                "end": start + meta["size"] - 1,
                "size": meta["size"],
                "sha256": meta["sha256"],
            })
        tail_segments = []
        for index, chunk in enumerate(ver.get("tailSegments", [])):
            meta = self._file_meta(chunk["file"])
            tail_segments.append({
                "index": index,
                "url": f"/api/attach/{box}/{mail_id}/tail-segment/{index}",
                "start": chunk["start"],
                "end": chunk["end"],
                "size": meta["size"],
                "sha256": meta["sha256"],
            })
        preview = None
        if ver.get("preview"):
            pmeta = self._file_meta(ver["preview"])
            preview = {
                "url": f"/api/attach/{box}/{mail_id}/preview",
                "size": pmeta["size"],
                "sha256": pmeta["sha256"],
            }
        return {
            "box": box,
            "mailId": mail_id,
            "attachmentId": attachment_id,
            "attachmentName": item.get("attachmentId"),
            "version": version,
            "etag": etag,
            "revoked": revoked,
            "replacedBy": None,
            "size": whole["size"],
            "wholeSha256": whole["sha256"],
            "segmentSize": segment_size,
            "segments": segments,
            "tailSegments": tail_segments,
            "preview": preview,
        }


def build_app(manifest: dict, store: Store, revocations: Revocations):
    accounts = manifest["accounts"]
    origin = manifest["origin"]
    mailboxes = manifest["mailboxes"]
    delays = manifest.get("delay_ms", {})
    catalog = AttachmentCatalog(manifest, DATA_DIR)

    telemetry_lock = threading.Lock()
    telemetry = []

    def record_telemetry(entry):
        entry["ts"] = time.time()
        with telemetry_lock:
            telemetry.append(entry)
            if len(telemetry) > TELEMETRY_LIMIT:
                del telemetry[: len(telemetry) - TELEMETRY_LIMIT]

    def public(person):
        a = accounts[person]
        return {"id": person, "name": a["name"], "address": a["address"]}

    def locate(box, n):
        if box not in mailboxes:
            return None
        for item in mailboxes[box]:
            if item["n"] == n:
                return item
        return None

    def send_envelope(box, mail_id, mode, text):
        """按规则构造回复信封。密送地址在任何分支都不会出现。"""
        customer = public(origin["from"])
        sender = public(box)
        subject = "Re: " + origin["subject"]
        base = {
            "id": f"{mode == 'all' and '回全' or '单回'}-{mail_id}-{time.time_ns()}",
            "kind": mode,
            "inReplyTo": mail_id,
            "subject": subject,
            "text": text or "",
            "from": sender,
            "ts": time.time(),
        }
        if mode == "single":
            # 单回：只投原发件人。
            return {**base, "to": [customer], "cc": []}
        # 回全：公开收件人（客服甲、乙）去掉当前发件账号，原发件人保留。
        others = [public(p) for p in origin["to"] if p != box]
        return {**base, "to": [customer], "cc": others}

    class Handler(BaseHTTPRequestHandler):
        server_version = "LocalMailLab/3.0"

        def log_message(self, fmt, *args):
            pass

        def _json(self, payload, status=200, extra_headers=None):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for name, value in (extra_headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def _not_found(self):
            self._json({"error": "not found"}, 404)

        def _forbidden(self, reason="no recipient copy in current mailbox"):
            # 不承认资源存在：当前邮箱没有这封收件副本。
            self._json({"error": "forbidden", "reason": reason}, 403)

        def _gone(self, attachment_id, version):
            self._json({"error": "revoked", "attachmentId": attachment_id, "version": version,
                        "message": "该附件版本已撤回，旧分段不得拼接进任何替代版"}, 410)

        @staticmethod
        def _split_box_n(path):
            # 解析 /api/<资源>/<box>/<n>，非法编号返回 None 由调用方回 404。
            parts = path.strip("/").split("/")
            if len(parts) != 4:
                return None
            try:
                return parts[2], int(parts[3])
            except ValueError:
                return None

        def _read_json_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if not length:
                return {}
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError:
                return {}

        def _maybe_delay(self):
            delay = delays.get(urlparse(self.path).path, 0)
            if delay:
                time.sleep(delay / 1000)

        # ---- 路由 ----
        def do_GET(self):
            self._maybe_delay()
            parsed = urlparse(self.path)
            path = parsed.path
            try:
                if path == "/api/accounts":
                    return self._accounts()
                if path.startswith("/api/inbox/"):
                    return self._inbox(path.rsplit("/", 1)[-1])
                if path.startswith("/api/mail/"):
                    return self._mail_body(path)
                if path.startswith("/api/attachment/"):
                    return self._legacy_attachment(path)
                if path.startswith("/api/attach/"):
                    return self._attach_get(path)
                if path == "/api/telemetry":
                    return self._telemetry()
                if path.startswith("/api/copies/"):
                    return self._copies(path.rsplit("/", 1)[-1])
                return self._static(path)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def do_POST(self):
            parsed = urlparse(self.path)
            path = parsed.path
            try:
                if path == "/api/send":
                    return self._send(self._read_json_body())
                if path.startswith("/api/read/"):
                    return self._mark_read(path)
                if path.startswith("/api/attach/") and path.endswith("/revoke"):
                    return self._revoke(path)
                if path == "/api/reset":
                    store.reset()
                    revocations.reset()
                    with telemetry_lock:
                        telemetry.clear()
                    return self._json({"ok": True})
                self._not_found()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        # ---- 账号 / 收件箱 / 正文 ----
        def _accounts(self):
            self._json({
                "accounts": accounts,
                "origin": {
                    "id": origin["id"],
                    "subject": origin["subject"],
                    "from": public(origin["from"]),
                    "to": [public(p) for p in origin["to"]],
                },
            })

        def _inbox(self, box):
            if box in ("from", "bcc"):
                return self._copies(box)
            if box not in mailboxes:
                return self._not_found()
            items = []
            for item in mailboxes[box]:
                doc = json.loads((MAIL_DIR / item["file"]).read_text(encoding="utf-8"))
                items.append({
                    "n": item["n"],
                    "id": item["id"],
                    "subject": doc["subject"],
                    "unread": not store.is_read(box, item["id"]),
                    "hasAttachment": True,
                    "attachmentId": item.get("attachmentId"),
                    "version": item.get("version"),
                })
            # 本箱收到的回复副本与原信并列、各自独立，不参与已读统计。
            self._json({
                "box": box,
                "account": public(box),
                "items": items,
                "copies": store.copies(box),
            })

        def _mail_body(self, path):
            parsed = self._split_box_n(path)
            # /api/mail/<box>/<n>
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            doc = json.loads((MAIL_DIR / item["file"]).read_text(encoding="utf-8"))
            payload = {
                "box": box,
                "n": item["n"],
                "id": doc["id"],
                "subject": doc["subject"],
                "body": doc["body"],
                "proof": doc["proof"],
                "attachmentName": item["attachment"],
                "envelope": {
                    "from": public(origin["from"]),
                    "to": [public(p) for p in origin["to"]],
                    "viewer": public(box),
                },
                "read": store.is_read(box, item["id"]),
            }
            # 目录型附件（A3/B3）：只暴露本箱副本自己的固定版本指针。
            if item.get("attachmentId"):
                payload["catalog"] = {
                    "attachmentId": item["attachmentId"],
                    "version": item["version"],
                    "mailId": item["id"],
                    "manifestUrl": f"/api/attach/{box}/{item['id']}/manifest",
                    "hasPreview": bool(item.get("preview")),
                }
            self._json(payload)

        def _mark_read(self, path):
            parsed = self._split_box_n(path)
            # /api/read/<box>/<n>
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            read_set = store.mark_read(box, item["id"])
            self._json({"box": box, "id": item["id"], "read": read_set})

        def _legacy_attachment(self, path):
            parsed = self._split_box_n(path)
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            if item.get("attachmentId"):
                # 目录型附件走版本化 /api/attach 接口，旧接口不提供。
                return self._not_found()
            data = (MAIL_DIR / item["attachment"]).read_bytes()
            self.send_response(200)
            ctype = mimetypes.guess_type(item["attachment"])[0] or "application/octet-stream"
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header(
                "Content-Disposition",
                f'attachment; filename="{item["attachment"]}"',
            )
            self.end_headers()
            self.wfile.write(data)

        def _copies(self, box):
            if box == "bcc":
                # 密送箱只持有原信副本；回复信封从不包含密送地址。
                entry = {
                    "kind": "original",
                    "id": origin["id"],
                    "subject": origin["subject"],
                    "from": public(origin["from"]),
                    "to": [public(p) for p in origin["to"]],
                    "receivedAsBcc": public("bcc"),
                }
                return self._json({"box": "bcc", "account": public("bcc"), "items": [entry]})
            if box != "from":
                return self._not_found()
            return self._json({"box": "from", "account": public("from"), "items": store.copies("from")})

        def _send(self, payload):
            box = payload.get("box")
            mail_id = payload.get("id")
            mode = payload.get("mode")
            if box not in ("A", "B") or mode not in ("single", "all"):
                return self._json({"error": "bad request"}, 400)
            try:
                n = int(payload.get("n", 0))
            except (TypeError, ValueError):
                return self._json({"error": "bad request"}, 400)
            if not locate(box, n):
                return self._json({"error": "unknown mail"}, 404)
            envelope = send_envelope(box, mail_id, mode, payload.get("text", ""))
            # 受理：原发件人（客户箱）必得副本；回全另投另一公开客服箱的同级副本。
            store.add_copy("from", envelope)
            if mode == "all":
                other = next((p for p in origin["to"] if p != box), None)
                if other:
                    store.add_copy(other, {**envelope, "receivedAs": "cc"})
            self._json({"accepted": True, "receipt": envelope})

        # ---- 可恢复附件交付 ----
        def _attach_parts(self, path):
            # /api/attach/<box>/<mailId>/<kind...>
            parts = path.strip("/").split("/")
            if len(parts) < 5 or parts[0] != "api" or parts[1] != "attach":
                return None
            return parts[2], parts[3], parts[4:]

        def _attach_get(self, path):
            parts = self._attach_parts(path)
            if not parts:
                return self._not_found()
            box, mail_id, rest = parts
            if box not in ("A", "B"):
                return self._forbidden()
            resolved = catalog.resolve(box, mail_id)
            if not resolved:
                # 无论邮件不存在还是他箱副本：当前邮箱无副本，统一 403。
                record_telemetry({"box": box, "mailId": mail_id, "kind": "denied",
                                  "path": path, "status": 403, "bytes": 0})
                return self._forbidden()
            item, attachment_id, version, ver = resolved
            etag = catalog.etag(attachment_id, version, ver)
            kind = rest[0]
            if kind == "manifest":
                return self._attach_manifest(box, mail_id, attachment_id, version, etag)
            is_revoked = revocations.is_revoked(attachment_id, version)
            if kind == "preview":
                if is_revoked:
                    record_telemetry({"box": box, "mailId": mail_id, "kind": "preview",
                                      "status": 410, "bytes": 0, "etag": etag})
                    return self._gone(attachment_id, version)
                return self._serve_file(ver["preview"], "preview", box, mail_id, etag,
                                        attachment_id, version, text=True)
            if kind in ("segment", "tail-segment"):
                if len(rest) != 2:
                    return self._not_found()
                try:
                    index = int(rest[1])
                except ValueError:
                    return self._not_found()
                if is_revoked:
                    record_telemetry({"box": box, "mailId": mail_id, "kind": kind,
                                      "segment": index, "status": 410, "bytes": 0, "etag": etag})
                    return self._gone(attachment_id, version)
                if not self._if_match_ok(etag):
                    record_telemetry({"box": box, "mailId": mail_id, "kind": kind,
                                      "segment": index, "status": 412, "bytes": 0, "etag": etag})
                    return self._json({"error": "version mismatch", "expected": etag}, 412)
                if kind == "segment":
                    files = ver.get("segmentFiles", [])
                    if not 0 <= index < len(files):
                        return self._not_found()
                    rel = files[index]
                else:
                    chunks = ver.get("tailSegments", [])
                    if not 0 <= index < len(chunks):
                        return self._not_found()
                    rel = chunks[index]["file"]
                return self._serve_file(rel, kind, box, mail_id, etag,
                                        attachment_id, version, segment=index)
            return self._not_found()

        def _attach_manifest(self, box, mail_id, attachment_id, version, etag):
            doc = catalog.manifest_doc(box, mail_id, revocations.is_revoked(attachment_id, version))
            record_telemetry({"box": box, "mailId": mail_id, "kind": "manifest",
                              "status": 200, "bytes": None, "etag": etag})
            self._json(doc)

        def _if_match_ok(self, etag):
            # If-Match 缺省视为放行（首次取清单后客户端应始终回传固定 ETag）。
            cond = self.headers.get("If-Match")
            if not cond:
                return True
            if cond.strip() == "*":
                return True
            return etag in [part.strip() for part in cond.split(",")]

        @staticmethod
        def _parse_range(header, length):
            # 仅支持 bytes=start-end / bytes=start- ；返回 (start, end) 闭区间或 None。
            if not header or not header.startswith("bytes="):
                return None
            spec = header[len("bytes="):].split(",", 1)[0].strip()
            if "-" not in spec:
                return None
            start_s, end_s = spec.split("-", 1)
            try:
                if start_s == "":
                    # 后缀范围 bytes=-N：最后 N 字节。
                    suffix = int(end_s)
                    if suffix <= 0:
                        return None
                    start = max(0, length - suffix)
                    end = length - 1
                else:
                    start = int(start_s)
                    end = int(end_s) if end_s else length - 1
            except ValueError:
                return None
            if start >= length or start > end:
                return None
            return start, min(end, length - 1)

        def _serve_file(self, rel_path, kind, box, mail_id, etag,
                        attachment_id, version, segment=None, text=False):
            meta = catalog._file_meta(rel_path)
            data = meta["data"]
            rng = self._parse_range(self.headers.get("Range"), len(data))
            headers = {
                "ETag": etag,
                "Accept-Ranges": "bytes",
                "Cache-Control": "no-store",
                "X-Attachment-Id": attachment_id,
                "X-Attachment-Version": version,
            }
            if rng is None:
                payload = data
                status = 200
                headers["Content-Length"] = str(len(payload))
                headers["Content-Range"] = f"bytes 0-{len(data) - 1}/{len(data)}"
            else:
                start, end = rng
                payload = data[start:end + 1]
                status = 206
                headers["Content-Length"] = str(len(payload))
                headers["Content-Range"] = f"bytes {start}-{end}/{len(data)}"
            ctype = "text/plain; charset=utf-8" if text else "application/octet-stream"
            headers["Content-Type"] = ctype
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(payload)
            record_telemetry({
                "box": box, "mailId": mail_id, "kind": kind, "segment": segment,
                "status": status, "bytes": len(payload), "etag": etag,
                "range": headers["Content-Range"], "sha256": meta["sha256"],
            })

        def _revoke(self, path):
            parts = self._attach_parts(path)
            if not parts or parts[2] != ["revoke"]:
                return self._not_found()
            box, mail_id, _ = parts
            resolved = catalog.resolve(box, mail_id)
            if not resolved:
                return self._forbidden()
            _item, attachment_id, version, _ver = resolved
            revocations.revoke(attachment_id, version)
            record_telemetry({"box": box, "mailId": mail_id, "kind": "revoke",
                              "status": 200, "bytes": 0, "attachmentId": attachment_id,
                              "version": version})
            self._json({"ok": True, "revoked": True, "attachmentId": attachment_id,
                        "version": version})

        def _telemetry(self):
            with telemetry_lock:
                self._json({"requests": list(telemetry)})

        # ---- 静态文件 ----
        def _static(self, path):
            if path == "/":
                path = "/index.html"
            target = (SITE_DIR / path.lstrip("/")).resolve()
            if not str(target).startswith(str(SITE_DIR.resolve())) or not target.is_file():
                return self._not_found()
            data = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or target.suffix in (".js", ".mjs"):
                ctype = "text/html; charset=utf-8" if target.suffix == ".html" else "application/javascript; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

    return Handler


def serve(host, port, manifest, store, revocations):
    handler = build_app(manifest, store, revocations)
    with ThreadingHTTPServer((host, port), handler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://{host}:{httpd.server_port}"
        finally:
            httpd.shutdown()
            thread.join()


def main():
    global MAIL_DIR, DATA_DIR
    parser = argparse.ArgumentParser(description="本地多账号邮件工作台（可恢复附件交付版）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--data", default=str(DATA_DIR))
    parser.add_argument("--state", default=str(STATE_PATH))
    parser.add_argument("--revoked", default=str(REVOKED_PATH))
    args = parser.parse_args()

    DATA_DIR = Path(args.data)
    MAIL_DIR = DATA_DIR / "mail"
    manifest = json.loads((DATA_DIR / "lab.json").read_text(encoding="utf-8"))
    store = Store(Path(args.state))
    revocations = Revocations(Path(args.revoked))

    for url in serve(args.host, args.port, manifest, store, revocations):
        print(url, flush=True)
        threading.Event().wait()


if __name__ == "__main__":
    main()
