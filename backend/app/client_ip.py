"""受信任反代下的真实客户端 IP 解析、脱敏展示与 User-Agent 设备摘要。"""
from __future__ import annotations

import ipaddress
from functools import lru_cache

from fastapi import Request

from .config import get_settings


@lru_cache(maxsize=64)
def _parse_trusted_networks(
    entries: tuple[str, ...],
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for raw in entries:
        try:
            networks.append(ipaddress.ip_network(raw.strip(), strict=False))
        except ValueError:
            continue
    return tuple(networks)


def _is_trusted_proxy(
    ip_text: str,
    networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...],
) -> bool:
    if not networks:
        return False
    try:
        ip_obj = ipaddress.ip_address(ip_text)
    except ValueError:
        return False
    return any(ip_obj in net for net in networks)


def _valid_ip(raw: str) -> str | None:
    cleaned = raw.strip()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    try:
        return str(ipaddress.ip_address(cleaned))
    except ValueError:
        return None


def resolve_client_ip(request: Request) -> str:
    """仅当直连对端位于受信任代理列表时，才从转发头提取真实客户端 IP。"""
    peer = request.client.host if request.client else "unknown"
    settings = get_settings()
    networks = _parse_trusted_networks(tuple(settings.trusted_proxy_ips))
    if not _is_trusted_proxy(peer, networks):
        return peer

    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded:
        hops = [ip for part in forwarded.split(",") if (ip := _valid_ip(part)) is not None]
        for candidate in reversed(hops):
            if not _is_trusted_proxy(candidate, networks):
                return candidate
        if hops:
            return hops[0]

    real_ip = _valid_ip(request.headers.get("X-Real-IP", ""))
    return real_ip or peer


def mask_ip_hint(ip: str) -> str:
    """将 IP 脱敏为展示线索，避免在会话表中长期落盘完整公网 IP。"""
    cleaned = ip.strip()
    if not cleaned or cleaned == "unknown":
        return ""
    try:
        addr = ipaddress.ip_address(cleaned)
    except ValueError:
        return ""
    if addr.is_loopback:
        return str(addr)
    if isinstance(addr, ipaddress.IPv4Address):
        parts = str(addr).split(".")
        return f"{parts[0]}.{parts[1]}.*.*"
    parts = addr.exploded.split(":")
    return f"{parts[0]}:{parts[1]}:*"


def summarize_user_agent(ua: str | None) -> str:
    """从 User-Agent 提取简洁可读的设备/客户端摘要。"""
    raw = (ua or "").strip()
    if not raw:
        return ""
    lower = raw.lower()
    if "tuantuan" in lower or "tauri" in lower:
        client = "TuanTuan Desktop"
    elif "edg/" in lower or "edge/" in lower:
        client = "Edge"
    elif "opr/" in lower or "opera" in lower:
        client = "Opera"
    elif "firefox/" in lower:
        client = "Firefox"
    elif "chrome/" in lower or "chromium/" in lower or "crios/" in lower:
        client = "Chrome"
    elif "safari/" in lower:
        client = "Safari"
    else:
        client = "其他客户端"

    if "iphone" in lower or "ipad" in lower or "ios" in lower:
        os_name = "iOS"
    elif "android" in lower:
        os_name = "Android"
    elif "windows" in lower:
        os_name = "Windows"
    elif "mac os x" in lower or "macintosh" in lower:
        os_name = "macOS"
    elif "linux" in lower:
        os_name = "Linux"
    else:
        os_name = ""

    summary = f"{client} · {os_name}" if os_name else client
    return summary[:80]
