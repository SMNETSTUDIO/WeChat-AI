from __future__ import annotations

import hashlib
import hmac

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from config import Settings, get_settings

_bearer = HTTPBearer(auto_error=False)


def _const_eq(a: str, b: str) -> bool:
    # Hash both inputs first so length differences do not leak timing.
    da = hashlib.sha256(a.encode("utf-8")).digest()
    db = hashlib.sha256(b.encode("utf-8")).digest()
    return hmac.compare_digest(da, db)


def require_tools_auth(
    request: Request,
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
    settings: Settings = Depends(get_settings),
) -> None:
    expected = (settings.tools_api_key or "").strip()
    if not expected:
        if settings.allow_insecure_no_auth:
            return
        raise HTTPException(
            status_code=503,
            detail="TOOLS_API_KEY is not configured",
        )

    token = ""
    if creds and creds.scheme.lower() == "bearer":
        token = (creds.credentials or "").strip()
    if not token:
        token = (request.headers.get("x-api-key") or "").strip()

    if not token or not _const_eq(token, expected):
        raise HTTPException(status_code=401, detail="invalid or missing tools API key")
