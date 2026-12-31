"""SSRF guards and IP-pinned async network backend for upstream requests."""

from __future__ import annotations

import asyncio
import contextvars
import ipaddress
import socket
import typing
from urllib.parse import urlparse

import httpcore

# Per-request flag controlling whether PinnedNetworkBackend enforces public-only IPs.
deny_private_ctx: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "deny_private_ctx", default=True
)


class UnsafeUpstreamError(ValueError):
    pass


_BLOCKED_HOSTS = frozenset(
    {
        "localhost",
        "localhost.localdomain",
        "metadata.google.internal",
        "metadata",
        "metadata.goog",
        "metadata.tencentyun.com",
        "instance-data",
    }
)

_BLOCKED_SUFFIXES = (
    ".local",
    ".localhost",
    ".internal",
    ".arpa",
    ".svc",
    ".lan",
    ".corp",
    ".home.arpa",
)

_BLOCKED_PORTS = frozenset(
    {
        21,
        22,
        23,
        25,
        53,
        110,
        111,
        135,
        139,
        143,
        389,
        445,
        1433,
        1521,
        2375,
        2379,
        3306,
        3389,
        5432,
        5672,
        6379,
        9200,
        11211,
        27017,
    }
)

_CGNAT_V4 = ipaddress.ip_network("100.64.0.0/10")
_NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.ip_network("64:ff9b:1::/48")
_SIXTOFOUR = ipaddress.ip_network("2002::/16")
_TEREDO = ipaddress.ip_network("2001::/32")


def _is_private_ip(ip: str) -> bool:
    if not ip or "%" in ip:
        return True
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return True

    if isinstance(addr, ipaddress.IPv6Address):
        if addr.ipv4_mapped is not None:
            return _is_private_ip(str(addr.ipv4_mapped))
        if addr in _NAT64_WELL_KNOWN or addr in _NAT64_LOCAL:
            embedded = ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF)
            return _is_private_ip(str(embedded))
        if addr in _SIXTOFOUR:
            embedded = ipaddress.IPv4Address((int(addr) >> 80) & 0xFFFFFFFF)
            return _is_private_ip(str(embedded))
        if addr in _TEREDO:
            return True

    if isinstance(addr, ipaddress.IPv4Address) and addr in _CGNAT_V4:
        return True

    return bool(
        (not addr.is_global)
        or addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_reserved
        or addr.is_multicast
        or addr.is_unspecified
    )


def _check_url_syntax(raw: str, *, deny_private: bool) -> tuple[str, str, int]:
    """Validate URL syntax, scheme, host, credentials, query/fragment, and port."""
    if not raw:
        raise UnsafeUpstreamError("upstream base_url is empty")
    if len(raw) > 2048:
        raise UnsafeUpstreamError("upstream base_url too long")

    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        raise UnsafeUpstreamError("upstream base_url must be http(s)")
    if not parsed.hostname:
        raise UnsafeUpstreamError("upstream base_url missing host")
    if parsed.username or parsed.password:
        raise UnsafeUpstreamError("upstream base_url must not embed credentials")
    if parsed.query or parsed.fragment:
        raise UnsafeUpstreamError(
            "upstream base_url must not contain query or fragment"
        )

    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise UnsafeUpstreamError("upstream base_url has invalid port") from exc

    if port < 1 or port > 65535 or port in _BLOCKED_PORTS:
        raise UnsafeUpstreamError("upstream port not allowed")

    host = parsed.hostname.lower().rstrip(".")
    if not host or "%" in host:
        raise UnsafeUpstreamError("upstream host not allowed")
    if host in _BLOCKED_HOSTS or host.endswith(_BLOCKED_SUFFIXES):
        raise UnsafeUpstreamError("upstream host not allowed")

    # Reject literal IPs directly if private.
    try:
        ipaddress.ip_address(host)
        is_literal = True
    except ValueError:
        is_literal = False

    if deny_private:
        if is_literal and _is_private_ip(host):
            raise UnsafeUpstreamError("upstream host resolves to a disallowed address")
        if not is_literal and "." not in host:
            raise UnsafeUpstreamError("upstream host not allowed")

    return raw.rstrip("/"), host, port


def validate_upstream_base_url(url: str, *, deny_private: bool = True) -> str:
    """Synchronous URL validator (keeps sync test API intact)."""
    raw = (url or "").strip()
    normalized, host, port = _check_url_syntax(raw, deny_private=deny_private)

    if deny_private:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except socket.gaierror as exc:
            raise UnsafeUpstreamError("upstream host resolve failed") from exc
        if not infos:
            raise UnsafeUpstreamError("upstream host resolve failed")
        for info in infos:
            if _is_private_ip(str(info[4][0])):
                raise UnsafeUpstreamError(
                    "upstream host resolves to a disallowed address"
                )

    return normalized


async def resolve_and_validate_host(
    host: str, port: int, *, deny_private: bool = True
) -> list[str]:
    """Resolve hostname off the event loop and verify every IP is allowed."""
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeUpstreamError("upstream host resolve failed") from exc
    if not infos:
        raise UnsafeUpstreamError("upstream host resolve failed")

    ips: list[str] = []
    for info in infos:
        ip = str(info[4][0])
        if deny_private and _is_private_ip(ip):
            raise UnsafeUpstreamError(
                "upstream host resolves to a disallowed address"
            )
        if ip not in ips:
            ips.append(ip)
    return ips


async def validate_upstream_base_url_async(
    url: str, *, deny_private: bool = True
) -> str:
    """Async URL validator that never blocks the event loop."""
    raw = (url or "").strip()
    normalized, host, port = _check_url_syntax(raw, deny_private=deny_private)
    if deny_private:
        await resolve_and_validate_host(host, port, deny_private=True)
    return normalized


class PinnedNetworkBackend(httpcore.AsyncNetworkBackend):
    """
    httpcore network backend that resolves DNS, validates every returned IP, and
    connects directly to the validated IP (eliminating DNS rebinding TOCTOU).
    TLS SNI and Host header remain pinned to the original hostname by httpcore.
    """

    def __init__(self, inner: httpcore.AsyncNetworkBackend | None = None) -> None:
        self._inner = inner or httpcore.AnyIOBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: typing.Iterable[httpcore.SocketOption] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        deny_private = deny_private_ctx.get()
        clean_host = host.strip("[]").lower().rstrip(".")
        if deny_private and (
            clean_host in _BLOCKED_HOSTS
            or clean_host.endswith(_BLOCKED_SUFFIXES)
            or port in _BLOCKED_PORTS
        ):
            raise UnsafeUpstreamError("upstream host not allowed")

        ips = await resolve_and_validate_host(
            clean_host, port, deny_private=deny_private
        )
        return await self._inner.connect_tcp(
            ips[0],
            port,
            timeout=timeout,
            local_address=local_address,
            socket_options=socket_options,
        )

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: typing.Iterable[httpcore.SocketOption] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        raise UnsafeUpstreamError("unix sockets are not allowed")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)
