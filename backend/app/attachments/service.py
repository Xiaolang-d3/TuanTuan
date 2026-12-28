from __future__ import annotations

import base64
from collections import OrderedDict
import hashlib
import shutil
import threading
import uuid
from dataclasses import dataclass
from datetime import timedelta
from io import BytesIO
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from ..config import get_settings
from ..branding import LEGACY_ATTACHMENT_BUCKET
from ..db import connect, json_dump, row_to_dict, rows_to_dicts
from ..workspace import attachments_dir

AttachmentKind = Literal["image", "document"]
AttachmentStorage = Literal["local", "minio", "cos"]
COS_KEY_PREFIX = "cos/"
ATTACHMENT_SOURCE_TYPE = "conversation_attachment"

MAX_BYTES: dict[AttachmentKind, int] = {"image": 10 * 1024 * 1024, "document": 8 * 1024 * 1024}
ALLOWED_SUFFIXES: dict[AttachmentKind, set[str]] = {
    "image": {".png", ".jpg", ".jpeg", ".webp"},
    "document": {".pdf", ".docx", ".txt", ".md"},
}
_CLIENT_CACHE_MAX_SIZE = 16
_CLIENT_CACHE_LOCK = threading.Lock()
_MINIO_CLIENT_CACHE: OrderedDict[tuple[Any, ...], tuple[Any, Any]] = OrderedDict()
_COS_STORAGE_CACHE: OrderedDict[tuple[Any, ...], tuple[Any, Any, Any]] = OrderedDict()


@dataclass(frozen=True)
class StoredAttachment:
    object_key: str
    content_type: str
    size_bytes: int
    sha256: str


def attachment_alias(attachment_id: str, kind: AttachmentKind = "document") -> str:
    """根据服务端附件 ID 和类型生成稳定的模型展示名，避免传出原文件名。"""
    return f"{'图片' if kind == 'image' else '文档'}-{attachment_id[:8]}"


def validate_attachment(kind: AttachmentKind, filename: str, content: bytes) -> str:
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_SUFFIXES[kind]:
        raise ValueError(f"该附件类型不支持 {suffix or '无扩展名'} 文件")
    if not content:
        raise ValueError("附件文件为空")
    if len(content) > MAX_BYTES[kind]:
        raise ValueError(f"附件不能超过 {MAX_BYTES[kind] // 1024 // 1024}MB")
    if kind == "image":
        try:
            from PIL import Image
            with Image.open(BytesIO(content)) as image:
                actual_format = image.format
                image.verify()
            allowed_formats = {
                ".png": "PNG",
                ".jpg": "JPEG",
                ".jpeg": "JPEG",
                ".webp": "WEBP",
            }
            if actual_format != allowed_formats[suffix]:
                raise ValueError("图片扩展名与实际文件格式不一致")
        except Exception as exc:
            if isinstance(exc, ValueError):
                raise
            raise ValueError("无法识别该图片文件") from exc
    return suffix


class AttachmentStore:
    """Private object storage with a local fallback for development."""

    def __init__(
        self,
        local_root: Path | None = None,
        *,
        storage: AttachmentStorage | None = None,
    ) -> None:
        self.settings = get_settings()
        self.local_root = local_root or attachments_dir()
        # Passing an explicit directory means the caller intentionally wants an
        # isolated local store (for example, a test or an offline operation).
        self.storage = storage or (
            "local" if local_root is not None else self.settings.attachment_storage
        )
        self._minio_clients: dict[tuple[Any, ...], Any] = {}
        self._cos_storages: dict[tuple[Any, ...], Any] = {}

    def _bucket(self) -> str:
        bucket = self.settings.minio_bucket
        # Existing implicit-default deployments keep their original private bucket.
        # Do not guess or probe another bucket when an operator configured one.
        if (
            bucket == "tuantuan-attachments"
            and self.settings.minio_bucket_legacy_fallback
            and self._minio_client().bucket_exists(LEGACY_ATTACHMENT_BUCKET)
        ):
            return LEGACY_ATTACHMENT_BUCKET
        return bucket

    def put(self, attachment_id: str, filename: str, content: bytes) -> StoredAttachment:
        from ..library.sources import _guess_mime_type

        suffix = Path(filename).suffix.lower()
        object_key = f"{attachment_id[:2]}/{attachment_id}{suffix}"
        content_type = _guess_mime_type(filename)
        if self.storage == "cos":
            object_key = COS_KEY_PREFIX + object_key
            self._cos_storage().put(object_key, content, content_type)
        elif self.storage == "minio":
            client = self._minio_client()
            if not client.bucket_exists(self._bucket()):
                client.make_bucket(self._bucket())
            client.put_object(self._bucket(), object_key, BytesIO(content), len(content), content_type=content_type)
        else:
            self._write_local(object_key, content)
        return StoredAttachment(object_key, content_type, len(content), hashlib.sha256(content).hexdigest())

    def _local_path(self, object_key: str) -> Path:
        root = self.local_root.resolve()
        path = (root / object_key).resolve()
        if root not in path.parents:
            raise ValueError("附件文件路径无效")
        return path

    def _write_local(self, object_key: str, content: bytes) -> Path:
        path = self._local_path(object_key)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            self.local_root.chmod(0o700)
            path.parent.chmod(0o700)
        except OSError:
            pass
        path.write_bytes(content)
        try:
            path.chmod(0o600)
        except OSError:
            pass
        return path

    def get(self, object_key: str) -> bytes:
        path = self._local_path(object_key)
        # 按对象键识别 COS 附件，切回本地写入时仍然可以读取已上传的对象。
        if object_key.startswith(COS_KEY_PREFIX):
            return self._cos_storage().get(object_key)
        # Existing local attachments and immutable preview caches stay readable
        # when the installation switches to MinIO.
        if path.is_file():
            return path.read_bytes()
        if self.storage == "minio":
            from minio.error import S3Error

            try:
                response = self._minio_client().get_object(self._bucket(), object_key)
            except S3Error as exc:
                if exc.code in {"NoSuchKey", "NoSuchBucket"}:
                    raise ValueError("附件原文件不存在，可能已被移除") from exc
                raise
            try:
                return response.read()
            finally:
                response.close()
                response.release_conn()
        return path.read_bytes()

    def delete(self, object_key: str) -> None:
        path = self._local_path(object_key)
        if object_key.startswith(COS_KEY_PREFIX):
            self._cos_storage().delete(object_key)
            return
        if self.storage == "minio":
            self._minio_client().remove_object(self._bucket(), object_key)
        path.unlink(missing_ok=True)
        if path.parent != self.local_root and path.parent.exists() and not any(path.parent.iterdir()):
            shutil.rmtree(path.parent)

    def presigned_get_url(self, object_key: str, expires_seconds: int | None = None) -> str:
        if self.storage != "minio":
            raise RuntimeError("图片直传需要先启用 MinIO 私有对象存储")
        if not self.settings.minio_public_endpoint:
            raise RuntimeError("图片直传需要配置可被模型网关访问的 MINIO_PUBLIC_ENDPOINT")
        expires = timedelta(seconds=expires_seconds or self.settings.attachment_vision_url_ttl_seconds)
        return self._minio_client(endpoint=self.settings.minio_public_endpoint).presigned_get_object(
            self._bucket(),
            object_key,
            expires=expires,
        )

    def _cos_storage(self):
        from . import cos

        storage_cls = cos.CosAttachmentStorage
        session_cls = cos.Session
        key = (
            id(storage_cls),
            id(session_cls),
            self.settings.cos_region,
            self.settings.cos_bucket,
            self.settings.cos_secret_id,
            self.settings.cos_secret_key,
        )
        cached = self._cos_storages.get(key)
        if cached is not None:
            return cached
        with _CLIENT_CACHE_LOCK:
            entry = _COS_STORAGE_CACHE.get(key)
            if entry is not None and entry[0] is storage_cls and entry[1] is session_cls:
                _COS_STORAGE_CACHE.move_to_end(key)
                self._cos_storages[key] = entry[2]
                return entry[2]
        storage = storage_cls(self.settings)
        with _CLIENT_CACHE_LOCK:
            entry = _COS_STORAGE_CACHE.get(key)
            if entry is not None and entry[0] is storage_cls and entry[1] is session_cls:
                _COS_STORAGE_CACHE.move_to_end(key)
                storage = entry[2]
            else:
                while len(_COS_STORAGE_CACHE) >= _CLIENT_CACHE_MAX_SIZE:
                    _COS_STORAGE_CACHE.popitem(last=False)
                _COS_STORAGE_CACHE[key] = (storage_cls, session_cls, storage)
        self._cos_storages[key] = storage
        return storage

    def _minio_client(self, endpoint: str | None = None):
        target_endpoint = endpoint or self.settings.minio_endpoint
        if not (target_endpoint and self.settings.minio_access_key and self.settings.minio_secret_key):
            raise RuntimeError("未完成 MinIO 配置，请检查 MINIO_ENDPOINT、MINIO_ACCESS_KEY 和 MINIO_SECRET_KEY")
        try:
            from minio import Minio
        except ImportError as exc:
            raise RuntimeError("缺少 minio 依赖，请重新安装 backend/requirements.txt") from exc
        parsed = urlparse(target_endpoint if "://" in target_endpoint else f"http://{target_endpoint}")
        secure = parsed.scheme == "https" if endpoint else self.settings.minio_secure
        address = parsed.netloc or parsed.path
        key = (
            id(Minio),
            address,
            self.settings.minio_access_key,
            self.settings.minio_secret_key,
            secure,
        )
        cached = self._minio_clients.get(key)
        if cached is not None:
            return cached
        with _CLIENT_CACHE_LOCK:
            entry = _MINIO_CLIENT_CACHE.get(key)
            if entry is not None and entry[0] is Minio:
                _MINIO_CLIENT_CACHE.move_to_end(key)
                self._minio_clients[key] = entry[1]
                return entry[1]
        client = Minio(
            address,
            access_key=self.settings.minio_access_key,
            secret_key=self.settings.minio_secret_key,
            secure=secure,
        )
        with _CLIENT_CACHE_LOCK:
            entry = _MINIO_CLIENT_CACHE.get(key)
            if entry is not None and entry[0] is Minio:
                _MINIO_CLIENT_CACHE.move_to_end(key)
                client = entry[1]
            else:
                while len(_MINIO_CLIENT_CACHE) >= _CLIENT_CACHE_MAX_SIZE:
                    _MINIO_CLIENT_CACHE.popitem(last=False)
                _MINIO_CLIENT_CACHE[key] = (Minio, client)
        self._minio_clients[key] = client
        return client


def get_attachment_store() -> AttachmentStore:
    return AttachmentStore(storage=get_settings().attachment_storage)


def attachment_thumbnail(attachment_id: str, *, db_path: str | Path | None = None) -> bytes:
    from PIL import Image, ImageOps

    metadata = get_attachment_metadata(attachment_id, db_path=db_path)
    if metadata["kind"] != "image":
        raise ValueError("该附件不是图片")
    content, _, _ = get_attachment_download(attachment_id, db_path=db_path)
    try:
        with Image.open(BytesIO(content) if isinstance(content, bytes) else content) as original:
            if original.width * original.height > 40_000_000:
                raise ValueError("图片尺寸过大，请下载原图查看")
            image = ImageOps.exif_transpose(original)
            image.thumbnail((480, 320))
            output = BytesIO()
            image.save(output, format="WEBP", quality=80)
            return output.getvalue()
    except (OSError, Image.DecompressionBombError) as exc:
        raise ValueError("无法读取图片缩略图") from exc


def _safe_attachment(row: dict[str, Any]) -> dict[str, Any]:
    """Return attachment metadata without an object-store path or signed URL."""
    return {
        key: value
        for key, value in row.items()
        if key not in {"object_key"}
    }


def create_attachment(
    conversation_id: int,
    kind: AttachmentKind,
    filename: str,
    content: bytes,
    *,
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
    publish=None,
) -> dict[str, Any]:
    validate_attachment(kind, filename, content)
    attachment_id = uuid.uuid4().hex
    attachment_store = store or get_attachment_store()
    stored = attachment_store.put(attachment_id, filename, content)
    try:
        with connect(db_path) as conn:
            conversation = conn.execute(
                "SELECT id FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            if conversation is None:
                raise ValueError("对话不存在")
            conn.execute(
                """
                INSERT INTO attachments (
                    id, conversation_id, kind, object_key, original_filename,
                    content_type, size_bytes, sha256
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    attachment_id,
                    conversation_id,
                    kind,
                    stored.object_key,
                    Path(filename).name[:255],
                    stored.content_type,
                    stored.size_bytes,
                    stored.sha256,
                ),
            )
            if publish is not None:
                # Trusted server callback: commit a document-version receipt in
                # the same transaction as the attachment identity.
                publish(conn, attachment_id)
            row = conn.execute("SELECT * FROM attachments WHERE id = ?", (attachment_id,)).fetchone()
    except Exception:
        attachment_store.delete(stored.object_key)
        raise
    return _safe_attachment(row_to_dict(row) or {})


def get_attachment(
    attachment_id: str, *, db_path: str | Path | None = None
) -> dict[str, Any] | None:
    with connect(db_path) as conn:
        row = conn.execute("SELECT * FROM attachments WHERE id = ?", (attachment_id,)).fetchone()
    return row_to_dict(row)


def get_attachment_file(
    attachment_id: str,
    *,
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
) -> tuple[Path, str, str]:
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    path = _attachment_file_path(store or get_attachment_store(), attachment["object_key"])
    return path, attachment["original_filename"], attachment["content_type"]


def _attachment_file_path(store: AttachmentStore, key: str) -> Path:
    path = store._local_path(key)
    if not path.is_file():
        if store.storage != "minio":
            raise ValueError("附件原文件不存在，可能已被移除")
        store._write_local(key, store.get(key))
    return path


def get_attachment_download(
    attachment_id: str, *, db_path: str | Path | None = None, store: AttachmentStore | None = None
) -> tuple[Path | bytes, str, str]:
    """Return the original file and its metadata without caching COS data on disk."""
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    attachment_store = store or get_attachment_store()
    key = attachment["object_key"]
    content = attachment_store.get(key) if key.startswith(COS_KEY_PREFIX) else _attachment_file_path(attachment_store, key)
    return content, attachment["original_filename"], attachment["content_type"]


def get_attachment_metadata(
    attachment_id: str, *, db_path: str | Path | None = None
) -> dict[str, Any]:
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    result = _safe_attachment(attachment)
    if attachment["kind"] == "document":
        from ..library.source_versions import source_state
        result.update(source_state("attachment", attachment_id, db_path))
    return result


_ATTACHMENT_LIST_COLUMNS = (
    "id, conversation_id, kind, original_filename, content_type, "
    "size_bytes, sha256, parse_status, metadata_json, vision_status, "
    "vision_consent_at, created_at, updated_at"
)


def list_attachments(
    conversation_id: int, *, db_path: str | Path | None = None
) -> list[dict[str, Any]]:
    with connect(db_path) as conn:
        rows = conn.execute(
            f"SELECT {_ATTACHMENT_LIST_COLUMNS} FROM attachments WHERE conversation_id = ? ORDER BY created_at ASC",
            (conversation_id,),
        ).fetchall()
    return [_safe_attachment(row) for row in rows_to_dicts(rows)]


def parse_attachment(
    attachment_id: str,
    *,
    mode: str = "fast",
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
) -> dict[str, Any]:
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    attachment_store = store or get_attachment_store()
    parsed_document = None
    try:
        if attachment["kind"] == "image":
            text = ""
            redacted_text = ""
            metadata = {
                "parser": "image_only",
                "character_count": 0,
                "requires_confirmation": True,
                "vision_required": True,
            }
        else:
            content = attachment_store.get(attachment["object_key"])
            from ..privacy import scan_and_redact
            from ..documents.parser import parse_document_result

            parsed = parse_document_result(attachment["original_filename"], content, mode)
            parsed_document = parsed
            findings, redacted_text = scan_and_redact(parsed.text)
            text = parsed.text
            metadata = {
                "parser": parsed.parser,
                "character_count": len(text),
                "privacy_findings": findings,
                "warnings": parsed.warnings,
            }
    except Exception as exc:
        if attachment["parse_status"] != "parsed":
            with connect(db_path) as conn:
                conn.execute("UPDATE attachments SET parse_status='failed',updated_at=CURRENT_TIMESTAMP WHERE id=?", (attachment_id,))
        if isinstance(exc, ValueError):
            raise
        raise ValueError("附件解析失败，请确认文件未损坏且内容可识别") from exc

    document_reference = attachment.get("metadata", {}).get("document")
    if document_reference is not None:
        # This provenance is assigned by the trusted document continuation
        # publisher; reparsing must not detach the selected saved version.
        metadata["document"] = document_reference
    version = None
    if parsed_document is not None:
        from ..library.source_versions import save_attachment_version
        version = save_attachment_version(attachment_id, parsed_document, db_path, activate=False)
    try:
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            current = conn.execute("SELECT parsed_text FROM attachments WHERE id=?", (attachment_id,)).fetchone()
            if current is None or current["parsed_text"] != attachment["parsed_text"]:
                raise ValueError("附件正文已变化，请重新解析")
            conn.execute("""UPDATE attachments SET parse_status='parsed',parsed_text=?,redacted_text=?,
                metadata_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?""", (text, redacted_text, json_dump(metadata), attachment_id))
            if version is not None:
                parsed_attachment = {**attachment, "parse_status": "parsed", "parsed_text": text, "redacted_text": redacted_text, "metadata": metadata}
                index_attachment(attachment_id, db_path=db_path, version=version, connection=conn, attachment=parsed_attachment)
                conn.execute("""INSERT INTO document_source_state(source_kind,source_key,current_revision,backfill_status)
                    VALUES('attachment',?,?,'ready') ON CONFLICT(source_kind,source_key) DO UPDATE SET
                    current_revision=excluded.current_revision,backfill_status='ready',error_code=''""", (attachment_id, version["revision"]))
            row = conn.execute("SELECT * FROM attachments WHERE id=?", (attachment_id,)).fetchone()
    except Exception:
        if attachment["parse_status"] != "parsed":
            with connect(db_path) as conn:
                conn.execute("UPDATE attachments SET parse_status='failed',updated_at=CURRENT_TIMESTAMP WHERE id=?", (attachment_id,))
        raise
    return _safe_attachment(row_to_dict(row) or {})


def index_attachment(attachment_id: str, *, db_path: str | Path | None = None, version=None, connection=None, attachment=None) -> int:
    from ..knowledge.service import index_chunks
    from ..library.source_versions import source_state, get_attachment_version
    attachment = attachment or get_attachment(attachment_id, db_path=db_path)
    if not attachment or attachment["kind"] != "document" or attachment["parse_status"] != "parsed":
        return 0
    if version is None:
        revision = source_state("attachment", attachment_id, db_path)["source_revision"]
        if not revision:
            return 0
        version = get_attachment_version(attachment_id, revision, db_path, conversation_id=attachment["conversation_id"])
    revision = version["revision"]
    original = (attachment.get("metadata") or {}).get("privacy_mode") == "original"
    return index_chunks(ATTACHMENT_SOURCE_TYPE, attachment_id, [
        {"title": attachment_alias(attachment_id), "content": block["text"] if original else block["model_text"],
         "metadata": {"attachment_id": attachment_id, "conversation_id": attachment["conversation_id"],
                      "source_revision": revision, "block_id": block["block_id"], "locator": block["locator"]}}
        for block in version["blocks"]], db_path, connection=connection)


def prepare_attachment_vision_url(
    attachment_id: str,
    *,
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
) -> str:
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    if attachment["kind"] != "image":
        raise ValueError("只有岗位截图支持模型直看图片")
    settings = get_settings()
    if not settings.attachment_vision_enabled:
        raise RuntimeError("图片直传未启用，请先配置 ATTACHMENT_VISION_ENABLED=true")
    content = (store or get_attachment_store()).get(attachment["object_key"])
    from PIL import Image

    with Image.open(BytesIO(content)) as image:
        content_type = Image.MIME[image.format]
    encoded = base64.b64encode(content).decode("ascii")
    image_url = f"data:{content_type};base64,{encoded}"
    with connect(db_path) as conn:
        conn.execute(
            """
            UPDATE attachments
            SET vision_status = 'consented', vision_consent_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (attachment_id,),
        )
    return image_url


def delete_attachment(
    attachment_id: str,
    *,
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
) -> bool:
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        return False
    (store or get_attachment_store()).delete(attachment["object_key"])
    from ..knowledge.service import delete_document
    delete_document(ATTACHMENT_SOURCE_TYPE, attachment_id, db_path)
    with connect(db_path) as conn:
        conn.execute("DELETE FROM attachments WHERE id = ?", (attachment_id,))
        conn.execute("DELETE FROM document_source_versions WHERE source_kind='attachment' AND source_key=?", (attachment_id,))
        conn.execute("DELETE FROM document_source_state WHERE source_kind='attachment' AND source_key=?", (attachment_id,))
    return True


def delete_conversation_attachments(
    conversation_id: int,
    *,
    db_path: str | Path | None = None,
    store: AttachmentStore | None = None,
) -> int:
    attachment_store = store or get_attachment_store()
    with connect(db_path) as conn:
        rows = conn.execute(
            "SELECT id FROM attachments WHERE conversation_id = ? ORDER BY created_at ASC",
            (conversation_id,),
        ).fetchall()
    deleted = 0
    for row in rows:
        if delete_attachment(
            row["id"],
            db_path=db_path,
            store=attachment_store,
        ):
            deleted += 1
    return deleted
