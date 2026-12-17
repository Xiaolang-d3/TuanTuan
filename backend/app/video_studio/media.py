"""Media decoding, validation and thumbnail extraction for video studio."""
from __future__ import annotations

import base64
import re
from io import BytesIO
from pathlib import Path

import av
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_FRAME_BYTES = 20 * 1024 * 1024

_DATA_URL_RE = re.compile(r"^data:(image/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE | re.DOTALL)

_ASPECT_THUMB_SIZES: dict[str, tuple[int, int]] = {
    "16:9": (640, 360),
    "9:16": (360, 640),
    "1:1": (480, 480),
}


def decode_frame_data_url(data_url: str) -> tuple[bytes, str, int, int]:
    """Decode and validate an uploaded or captured image data URL via Pillow."""
    match = _DATA_URL_RE.match(data_url.strip())
    if not match:
        raise ValueError("参考帧仅支持 PNG、JPG 或 WebP 图片编码")
    mime = match.group(1).lower()
    if mime == "image/jpg":
        mime = "image/jpeg"
    b64_payload = re.sub(r"\s+", "", match.group(2))
    try:
        raw = base64.b64decode(b64_payload, validate=True)
    except ValueError as exc:
        raise ValueError("参考帧 Base64 数据损坏，请重新选择图片") from exc
    if not raw:
        raise ValueError("参考帧图片为空，请重新选择图片")
    if len(raw) > MAX_FRAME_BYTES:
        raise ValueError("参考帧图片不能超过 20 MB")
    try:
        with Image.open(BytesIO(raw)) as verified:
            verified.verify()
        with Image.open(BytesIO(raw)) as img:
            width, height = img.size
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ValueError("无法解析参考帧图片，请更换图片后重试") from exc
    return raw, mime, int(width), int(height)


def make_frame_preview_data_url(raw: bytes, max_side: int = 360) -> str:
    """Create a compact WebP data URL preview for stored reference frames."""
    with Image.open(BytesIO(raw)) as opened:
        image = ImageOps.exif_transpose(opened)
        if image.mode not in {"RGB", "RGBA"}:
            image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
        image.thumbnail((max_side, max_side))
        out = BytesIO()
        image.save(out, format="WEBP", quality=82)
    return "data:image/webp;base64," + base64.b64encode(out.getvalue()).decode("ascii")


def sniff_video_mime(data: bytes, declared_mime: str = "") -> tuple[str, str]:
    """Inspect magic bytes and return canonical (mime_type, file_extension)."""
    if not data:
        raise ValueError("生成的视频文件为空")
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm", ".webm"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        if data[8:12] == b"qt  ":
            return "video/quicktime", ".mov"
        return "video/mp4", ".mp4"
    clean_declared = declared_mime.split(";", 1)[0].strip().lower()
    if clean_declared == "video/webm":
        return "video/webm", ".webm"
    if clean_declared == "video/quicktime":
        return "video/quicktime", ".mov"
    return "video/mp4", ".mp4"


def _encode_webp_thumbnail(image: Image.Image) -> bytes:
    converted = image.convert("RGB")
    converted.thumbnail((640, 640))
    buf = BytesIO()
    converted.save(buf, format="WEBP", quality=84)
    return buf.getvalue()


def extract_video_thumbnail(
    video_path: Path,
    *,
    fallback_frame: bytes | None = None,
    aspect_ratio: str = "16:9",
) -> bytes:
    """Extract the first video frame as WebP via PyAV, falling back to reference frame or placeholder."""
    try:
        with av.open(str(video_path)) as container:
            if container.streams.video:
                for frame in container.decode(video=0):
                    return _encode_webp_thumbnail(frame.to_image())
    except Exception:
        pass

    if fallback_frame:
        try:
            with Image.open(BytesIO(fallback_frame)) as image:
                return _encode_webp_thumbnail(ImageOps.exif_transpose(image))
        except Exception:
            pass

    size = _ASPECT_THUMB_SIZES.get(aspect_ratio, (640, 360))
    return _encode_webp_thumbnail(Image.new("RGB", size, (18, 22, 30)))
