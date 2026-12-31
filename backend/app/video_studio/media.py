"""Media decoding, validation and thumbnail extraction for video studio."""
from __future__ import annotations

import base64
import re
from io import BytesIO

import av
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_FRAME_BYTES = 20 * 1024 * 1024

_DATA_URL_RE = re.compile(r"^data:(image/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE | re.DOTALL)


def decode_reference_video(data_url: str) -> tuple[bytes, int, str]:
    """校验 MP4 参考素材，返回原始内容、向上取整的秒数和画幅分类，非法输入抛出 ValueError。"""
    prefix = 'data:video/mp4;base64,'
    limit = 32 * 1024 * 1024
    if not data_url.startswith(prefix) or len(data_url) > len(prefix) + (limit + 2) // 3 * 4:
        raise ValueError('参考视频仅支持不超过 32 MB 的 MP4')
    try:
        raw = base64.b64decode(data_url[len(prefix):], validate=True)
    except ValueError as exc:
        raise ValueError('参考视频编码损坏') from exc
    if len(raw) > limit or raw[4:8] != b'ftyp':
        raise ValueError('参考视频仅支持不超过 32 MB 的 MP4')
    try:
        # 固定容器格式并禁用外部协议，仅读取上传的内存数据。
        with av.open(BytesIO(raw), format='mp4', options={'protocol_whitelist': ''}) as video:
            if not video.streams.video or not video.duration or not 0 < video.duration <= 10 * av.time_base:
                raise ValueError('请选择时长可识别且不超过 10 秒的参考视频')
            track = video.streams.video[0]
            if not (720 <= track.width <= 3840 and 720 <= track.height <= 3840 and track.width * track.height <= 4096 * 2160):
                raise ValueError('参考视频宽高需在 720 至 3840 像素之间，总像素不能超过 4K')
            if next(video.decode(video=0), None) is None:
                raise ValueError('无法读取参考视频首帧')
            ratio = '1:1' if track.width == track.height else '16:9' if track.width > track.height else '9:16'
            return raw, (video.duration + av.time_base - 1) // av.time_base, ratio
    except av.FFmpegError as exc:
        raise ValueError('参考视频无法解析') from exc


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
            detected_mime = Image.MIME.get(img.format)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ValueError("无法解析参考帧图片，请更换图片后重试") from exc
    if detected_mime != mime:
        raise ValueError('参考图片类型与内容不符')
    return raw, mime, int(width), int(height)


def _decode_reference_audio(data_url: str) -> tuple[bytes, str]:
    header, _, payload = data_url.partition(',')
    fmt = {'data:audio/mpeg;base64': 'mp3', 'data:audio/wav;base64': 'wav'}.get(header)
    if not fmt:
        raise ValueError('参考音频仅支持 MP3 或 WAV')
    try:
        raw = base64.b64decode(payload, validate=True)
    except ValueError as exc:
        raise ValueError('参考音频编码损坏') from exc
    if len(raw) > 10 * 1024 * 1024:
        raise ValueError('参考音频不能超过 10 MB')
    try:
        # 固定解复用器，避免将上传内容作为外部播放列表打开。
        with av.open(BytesIO(raw), format=fmt, options={'protocol_whitelist': ''}) as container:
            if not container.streams.audio or next(container.decode(audio=0), None) is None:
                raise ValueError('参考音频没有可读取的声音轨道')
    except av.FFmpegError as exc:
        raise ValueError('参考音频无法解析') from exc
    return raw, 'audio/mpeg' if fmt == 'mp3' else 'audio/wav'


def decode_omni_media(items: list[str]) -> tuple[list[tuple[bytes, str]], dict[str, int]]:
    """按选择顺序解码混合参考，返回素材与分类计数。超限或格式不符抛出 ValueError。"""
    limit = 30 * 1024 * 1024
    # 在解码前限制整体体积，给每个 data URL 留出头部和 Base64 填充空间。
    if sum(map(len, items)) > limit * 4 // 3 + 64 * len(items):
        raise ValueError('混合参考素材合计不能超过 30 MB')
    counts = {'images': 0, 'videos': 0, 'audio': 0}
    media = []
    for item in items:
        if item.startswith('data:image/'):
            counts['images'] += 1
            media.append(decode_frame_data_url(item)[:2])
            continue
        if item.startswith('data:video/'):
            counts['videos'] += 1
            media.append((decode_reference_video(item)[0], 'video/mp4'))
            continue
        counts['audio'] += 1
        media.append(_decode_reference_audio(item))
    if counts['images'] > 9 or counts['videos'] > 3 or counts['audio'] > 3:
        raise ValueError('混合参考最多支持 9 张图片、3 段视频和 3 段音频')
    if not counts['images'] and not counts['videos']:
        raise ValueError('混合参考请至少选择一张图片或一段视频')
    if sum(len(raw) for raw, _ in media) > limit:
        raise ValueError('混合参考素材合计不能超过 30 MB')
    return media, counts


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


def sniff_video_mime(data: bytes) -> tuple[str, str]:
    """按生成视频的文件头返回 MIME 与后缀，无法识别时抛出 ValueError。"""
    if not data:
        raise ValueError("生成的视频文件为空")
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm", ".webm"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        if data[8:12] == b"qt  ":
            return "video/quicktime", ".mov"
        return "video/mp4", ".mp4"
    raise ValueError("下载内容不是支持的视频文件")


def _encode_webp_thumbnail(image: Image.Image) -> bytes:
    converted = image.convert("RGB")
    converted.thumbnail((640, 640))
    buf = BytesIO()
    converted.save(buf, format="WEBP", quality=84)
    return buf.getvalue()


def extract_video_thumbnail(data: bytes, ext: str) -> bytes:
    """按识别出的容器格式解码视频并返回 WebP 首帧，损坏时抛出 ValueError。"""
    try:
        with av.open(BytesIO(data), format=ext[1:], options={'protocol_whitelist': ''}) as container:
            if container.streams.video:
                frame = next(container.decode(video=0), None)
                if frame is not None and not frame.is_corrupt:
                    return _encode_webp_thumbnail(frame.to_image())
    except av.FFmpegError as exc:
        raise ValueError('下载的视频文件损坏') from exc
    raise ValueError('下载的视频没有可解码的首帧')
