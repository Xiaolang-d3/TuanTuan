from __future__ import annotations

import base64
import hmac
import secrets
import threading
import time
from collections import deque

from fastapi import HTTPException

CAPTCHA_LENGTH = 4
CAPTCHA_TTL_SECONDS = 180
_MAX_PENDING_CAPTCHAS = 4096
_RATE_WINDOW_SECONDS = 60
_MAX_ISSUES_PER_IP = 40
_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_PALETTE = ("#1e3a8a", "#0f4c81", "#1d4ed8", "#334155", "#0f766e", "#4338ca")

# 避免使用 <text> 明文渲染字符，使用独立矢量路径在 20x28 字形格内绘制。
_GLYPHS: dict[str, str] = {
    "2": "M3 8 C3 3 17 3 17 9 C17 14 4 20 3 25 L17 25",
    "3": "M4 6 C7 3 16 3 16 9 C16 13 11 14 8 14 C12 14 17 16 17 20 C17 26 7 27 4 23",
    "4": "M14 25 L14 4 L3 18 L18 18",
    "5": "M16 4 L5 4 L4 13 C8 11 17 12 17 19 C17 25 8 26 4 23",
    "6": "M15 5 C9 3 4 9 4 17 C4 24 8 26 12 26 C16 26 17 21 17 18 C17 14 8 13 4 17",
    "7": "M3 4 L17 4 L7 25",
    "8": "M10 14 C5 13 4 5 10 4 C16 5 15 13 10 14 C4 15 3 25 10 25 C17 25 16 15 10 14",
    "9": "M5 24 C11 26 16 20 16 12 C16 5 12 3 8 3 C4 3 3 8 3 11 C3 15 12 16 16 12",
    "A": "M3 25 L10 4 L17 25 M6 18 L14 18",
    "B": "M4 4 L4 25 M4 4 L12 4 C16 4 16 14 11 14 L4 14 M4 14 L13 14 C17 14 17 25 12 25 L4 25",
    "C": "M16 7 C13 3 4 4 4 14.5 C4 25 13 26 16 22",
    "D": "M4 4 L4 25 M4 4 L11 4 C17 4 17 25 11 25 L4 25",
    "E": "M16 4 L4 4 L4 25 L16 25 M4 14 L14 14",
    "F": "M16 4 L4 4 L4 25 M4 14 L14 14",
    "G": "M16 7 C13 3 4 4 4 14.5 C4 25 13 26 16 22 L16 15 L11 15",
    "H": "M4 4 L4 25 M16 4 L16 25 M4 14 L16 14",
    "J": "M15 4 L15 19 C15 26 6 26 4 21",
    "K": "M4 4 L4 25 M16 4 L5 14.5 L17 25",
    "M": "M3 25 L3 4 L10 16 L17 4 L17 25",
    "N": "M4 25 L4 4 L16 25 L16 4",
    "P": "M4 25 L4 4 L12 4 C17 4 17 15 12 15 L4 15",
    "Q": "M10 4 C16 4 17 24 10 24 C3 24 4 4 10 4 M12 19 L17 26",
    "R": "M4 25 L4 4 L12 4 C17 4 17 14 12 14 L4 14 M11 14 L17 25",
    "S": "M16 7 C13 3 4 4 4 9 C4 14 16 14 16 20 C16 26 6 26 4 22",
    "T": "M2 4 L18 4 M10 4 L10 25",
    "U": "M4 4 L4 19 C4 26 16 26 16 19 L16 4",
    "V": "M3 4 L10 25 L17 4",
    "W": "M2 4 L6 25 L10 12 L14 25 L18 4",
    "X": "M4 4 L16 25 M16 4 L4 25",
    "Y": "M3 4 L10 14 L17 4 M10 14 L10 25",
    "Z": "M3 4 L17 4 L3 25 L17 25",
}

_STORE_LOCK = threading.Lock()
_CHALLENGES: dict[str, tuple[str, float]] = {}
_ISSUE_BUCKETS: dict[str, deque[float]] = {}


def _now() -> float:
    return time.time()


def _prune_expired_unlocked(now: float) -> None:
    expired_ids = [cid for cid, (_, expires_at) in _CHALLENGES.items() if expires_at < now]
    for cid in expired_ids:
        del _CHALLENGES[cid]
    cutoff = now - _RATE_WINDOW_SECONDS
    stale_ips = []
    for ip, bucket in _ISSUE_BUCKETS.items():
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if not bucket:
            stale_ips.append(ip)
    for ip in stale_ips:
        del _ISSUE_BUCKETS[ip]


def _render_svg_data_url(code: str) -> str:
    width = 148
    height = 48
    noise_lines = []
    for _ in range(4):
        x1 = secrets.randbelow(24)
        y1 = 6 + secrets.randbelow(height - 12)
        cx = 40 + secrets.randbelow(width - 80)
        cy = 4 + secrets.randbelow(height - 8)
        x2 = width - 24 + secrets.randbelow(24)
        y2 = 6 + secrets.randbelow(height - 12)
        color = _PALETTE[secrets.randbelow(len(_PALETTE))]
        noise_lines.append(
            f'<path d="M{x1} {y1} Q{cx} {cy} {x2} {y2}" fill="none" stroke="{color}" stroke-width="1.3" stroke-opacity="0.26"/>'
        )
    dots = []
    for _ in range(14):
        dx = 6 + secrets.randbelow(width - 12)
        dy = 6 + secrets.randbelow(height - 12)
        r = 1 + secrets.randbelow(2)
        color = _PALETTE[secrets.randbelow(len(_PALETTE))]
        dots.append(f'<circle cx="{dx}" cy="{dy}" r="{r}" fill="{color}" fill-opacity="0.24"/>')
    glyphs = []
    for idx, ch in enumerate(code):
        tx = 15 + idx * 30 + secrets.randbelow(5) - 2
        ty = 9 + secrets.randbelow(5) - 2
        angle = secrets.randbelow(27) - 13
        scale = 0.94 + secrets.randbelow(13) / 100
        color = _PALETTE[secrets.randbelow(len(_PALETTE))]
        glyphs.append(
            f'<g transform="translate({tx} {ty}) rotate({angle} 10 14) scale({scale:.2f})">'
            f'<path d="{_GLYPHS[ch]}" fill="none" stroke="{color}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>'
            "</g>"
        )
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="图形验证码">'
        f'<rect width="{width}" height="{height}" rx="10" fill="#f8fbff"/>'
        + "".join(noise_lines)
        + "".join(dots)
        + "".join(glyphs)
        + "</svg>"
    )
    encoded = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{encoded}"


def issue_captcha(client_ip: str | None) -> dict[str, str | int]:
    """签发一次性 SVG 图形验证码并按来源 IP 限流。

    Args:
        client_ip: 客户端 IP 地址，用于限流统计。

    Returns:
        包含 captcha_id、image（SVG base64 data URL）和 expires_in 的字典。

    Raises:
        HTTPException: 同一 IP 60 秒内请求超过上限时返回 429。
    """
    now = _now()
    ip_key = (client_ip or "").strip() or "unknown"
    code = "".join(_ALPHABET[secrets.randbelow(len(_ALPHABET))] for _ in range(CAPTCHA_LENGTH))
    captcha_id = secrets.token_urlsafe(18)
    with _STORE_LOCK:
        _prune_expired_unlocked(now)
        bucket = _ISSUE_BUCKETS.setdefault(ip_key, deque())
        if len(bucket) >= _MAX_ISSUES_PER_IP:
            raise HTTPException(429, "图形验证码请求过于频繁，请稍后再试")
        bucket.append(now)
        if len(_CHALLENGES) >= _MAX_PENDING_CAPTCHAS:
            oldest_id = next(iter(_CHALLENGES))
            del _CHALLENGES[oldest_id]
        _CHALLENGES[captcha_id] = (code, now + CAPTCHA_TTL_SECONDS)
    return {
        "captcha_id": captcha_id,
        "image": _render_svg_data_url(code),
        "expires_in": CAPTCHA_TTL_SECONDS,
    }


def verify_captcha(captcha_id: str | None, captcha_code: str | None) -> bool:
    """校验并立即销毁一次性图形验证码。

    Args:
        captcha_id: 图形验证码标识。
        captcha_code: 用户输入的验证码文本，忽略首尾空白与大小写。

    Returns:
        校验通过返回 True，缺失、错误、过期或重复使用返回 False。
    """
    normalized_id = (captcha_id or "").strip()
    normalized_code = (captcha_code or "").strip().upper()
    if not normalized_id or not normalized_code:
        return False
    now = _now()
    with _STORE_LOCK:
        entry = _CHALLENGES.pop(normalized_id, None)
    if entry is None:
        return False
    expected_code, expires_at = entry
    return expires_at >= now and hmac.compare_digest(expected_code, normalized_code)


def reset_captcha_store() -> None:
    """清空内存中的图形验证码与限流记录，供测试重置状态。"""
    with _STORE_LOCK:
        _CHALLENGES.clear()
        _ISSUE_BUCKETS.clear()
