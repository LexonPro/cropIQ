"""
CropIQ Security Utilities
=========================
Centralises:
- Safe .env loading (local development only; never overrides OS env vars)
- Environment & secret validation (fail-closed in production)
- bcrypt password hashing & constant-time verification (with dummy hash)
- Strict PyJWT (HS256) token issuing, decoding, and claim enforcement
- Thread-safe, memory-bounded sliding-window rate limiter & login lockout
- Safe client IP extraction and security header helpers
"""

from __future__ import annotations

import hmac
import logging
import os
import re
import secrets
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Deque, Dict, List, Optional, Tuple

import bcrypt
import jwt
from fastapi import HTTPException, Request

logger = logging.getLogger("cropiq.security")

# ==============================================================================
# 0. OPTIONAL LOCAL .env LOADER (no extra dependency)
# ==============================================================================
def load_dotenv_file(path: str) -> None:
    """Load simple KEY=VALUE lines from .env without overriding existing env vars."""
    if not os.path.isfile(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip()
                if not key or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
                    continue
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                if key not in os.environ:
                    os.environ[key] = value
    except OSError as exc:
        logger.warning("Could not read .env file: %s", exc)


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
load_dotenv_file(os.path.join(BASE_DIR, ".env"))


# ==============================================================================
# 1. ENVIRONMENT & SECRET CONFIGURATION
# ==============================================================================
def _parse_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _parse_int(name: str, default: int, min_val: int, max_val: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw.strip())
    except ValueError:
        logger.warning("Invalid integer for %s; using default %d.", name, default)
        return default
    return max(min_val, min(max_val, val))


ENVIRONMENT = os.environ.get("ENVIRONMENT", "").strip().lower()
IS_RENDER = bool(os.environ.get("RENDER", "").strip())
IS_PRODUCTION = ENVIRONMENT in ("production", "prod") or IS_RENDER

JWT_ALGORITHM = "HS256"
JWT_ISSUER = "cropiq-api"
JWT_AUDIENCE = "cropiq-client"

ACCESS_TOKEN_EXPIRE_MINUTES = _parse_int("ACCESS_TOKEN_EXPIRE_MINUTES", 60, 5, 1440)
ADMIN_TOKEN_EXPIRE_MINUTES = _parse_int("ADMIN_TOKEN_EXPIRE_MINUTES", 30, 5, 240)

TRUST_PROXY_HEADERS = _parse_bool("TRUST_PROXY_HEADERS", default=IS_RENDER)
ENABLE_DOCS = _parse_bool("ENABLE_DOCS", default=not IS_PRODUCTION)
ENABLE_ADMIN_UI = _parse_bool("ENABLE_ADMIN_UI", default=False)

_raw_admin_path = os.environ.get("ADMIN_PANEL_PATH", "/admin").strip()
if not _raw_admin_path.startswith("/"):
    _raw_admin_path = "/" + _raw_admin_path
ADMIN_PANEL_PATH = _raw_admin_path.rstrip("/") or "/admin"

_KNOWN_WEAK_SECRETS = {
    "cropiq-super-secret-change-in-production",
    "secret",
    "changeme",
    "your-secret-key",
    "admin123",
}

_KNOWN_WEAK_PASSWORDS = {
    "admin",
    "admin123",
    "admin1234",
    "password",
    "password123",
    "12345678",
    "qwerty123",
    "guest-secure-pass-123",
}

DEFAULT_PROD_ORIGINS = [
    "https://smart-crop-advisory-system-phi.vercel.app",
]

DEFAULT_DEV_ORIGINS = [
    "https://smart-crop-advisory-system-phi.vercel.app",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "http://localhost:10000",
    "http://127.0.0.1:10000",
    "http://localhost:5500",
    "http://127.0.0.1:5500",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]


def load_secret_key() -> str:
    """
    Load JWT signing key from SECRET_KEY env var.
    - Fails closed in production if missing, weak, or shorter than 32 chars.
    - Generates an ephemeral CSPRNG key in local development with a warning.
    """
    secret = os.environ.get("SECRET_KEY", "").strip()
    if secret:
        if secret.lower() in _KNOWN_WEAK_SECRETS or len(secret) < 32:
            if IS_PRODUCTION:
                raise RuntimeError(
                    "SECRET_KEY is insecure. Set a random SECRET_KEY of at least 32 characters."
                )
            logger.warning(
                "SECRET_KEY is weak or shorter than 32 characters; replacing with an ephemeral key in dev."
            )
            return secrets.token_urlsafe(48)
        return secret

    if IS_PRODUCTION:
        raise RuntimeError(
            "SECRET_KEY environment variable is required in production."
        )

    logger.warning(
        "SECRET_KEY is not set; generated ephemeral dev signing key (sessions reset on restart)."
    )
    return secrets.token_urlsafe(48)


def load_allowed_origins() -> List[str]:
    """Return strict CORS origin allowlist (wildcards rejected in production)."""
    raw = os.environ.get("ALLOWED_ORIGINS", "").strip()
    if not raw:
        return list(DEFAULT_PROD_ORIGINS if IS_PRODUCTION else DEFAULT_DEV_ORIGINS)

    origins: List[str] = []
    for item in raw.split(","):
        origin = item.strip().rstrip("/")
        if not origin:
            continue
        if origin == "*":
            if IS_PRODUCTION:
                raise RuntimeError("Wildcard '*' is not allowed in ALLOWED_ORIGINS in production.")
            logger.warning("Ignoring wildcard '*' in ALLOWED_ORIGINS.")
            continue
        if not (origin.startswith("https://") or (not IS_PRODUCTION and origin.startswith("http://"))):
            if IS_PRODUCTION:
                raise RuntimeError(f"Insecure or invalid CORS origin in production: {origin}")
            logger.warning("Ignoring invalid CORS origin: %s", origin)
            continue
        origins.append(origin)

    if not origins:
        raise RuntimeError("ALLOWED_ORIGINS did not contain any valid origins.")
    return origins


SECRET_KEY = load_secret_key()
ALLOWED_ORIGINS = load_allowed_origins()


# ==============================================================================
# 2. BCRYPT PASSWORD HASHING (direct bcrypt — removes broken/unmaintained passlib)
# ==============================================================================
BCRYPT_ROUNDS = 12
MAX_PASSWORD_BYTES = 72  # bcrypt hard limit; validated explicitly to prevent silent truncation


def hash_password(password: str) -> str:
    """Hash a password with bcrypt (cost factor 12)."""
    raw = password.encode("utf-8")
    if len(raw) > MAX_PASSWORD_BYTES:
        raise ValueError("Password must not exceed 72 UTF-8 bytes.")
    salt = bcrypt.gensalt(rounds=BCRYPT_ROUNDS)
    return bcrypt.hashpw(raw, salt).decode("utf-8")


def verify_password(password: str, hashed: str) -> bool:
    """Constant-time bcrypt password verification."""
    if not password or not hashed:
        return False
    raw = password.encode("utf-8")
    if len(raw) > MAX_PASSWORD_BYTES:
        return False
    try:
        return bcrypt.checkpw(raw, hashed.encode("utf-8"))
    except (ValueError, TypeError):
        return False


# Dummy hash used when a user email is not found to equalize login response timing
DUMMY_PASSWORD_HASH = hash_password(secrets.token_urlsafe(24))


def validate_password_strength(password: str) -> Optional[str]:
    """Return an error string if password is weak, else None."""
    if len(password.encode("utf-8")) > MAX_PASSWORD_BYTES:
        return "Password must not exceed 72 characters."
    if len(password) < 8:
        return "Password must be at least 8 characters long."
    if password.lower() in _KNOWN_WEAK_PASSWORDS:
        return "Password is too common. Choose a stronger password."
    # Allow passphrases >= 12 chars without forced symbol rules
    if len(password) >= 12:
        return None
    has_upper = any(c.isupper() for c in password)
    has_lower = any(c.islower() for c in password)
    has_digit = any(c.isdigit() for c in password)
    if not (has_upper and has_lower and has_digit):
        return "Password must contain uppercase, lowercase, and a number (or be 12+ characters)."
    return None


def _load_admin_credentials() -> Tuple[str, Optional[str]]:
    """
    Load admin email and bcrypt hash from environment.
    Fails closed (returns None hash, disabling admin login) if neither
    ADMIN_PASSWORD_HASH nor ADMIN_PASSWORD is provided.
    """
    email = os.environ.get("ADMIN_EMAIL", "admin@cropiq.com").strip().lower()
    pw_hash = os.environ.get("ADMIN_PASSWORD_HASH", "").strip()
    pw_plain = os.environ.get("ADMIN_PASSWORD", "")

    if pw_hash:
        if not pw_hash.startswith(("$2a$", "$2b$", "$2y$")):
            raise RuntimeError("ADMIN_PASSWORD_HASH must be a valid bcrypt hash.")
        return email, pw_hash

    if pw_plain:
        if pw_plain.strip().lower() in _KNOWN_WEAK_PASSWORDS or len(pw_plain) < 8:
            if IS_PRODUCTION:
                raise RuntimeError(
                    "ADMIN_PASSWORD is too weak for production. Use a strong password or ADMIN_PASSWORD_HASH."
                )
            logger.warning("ADMIN_PASSWORD is weak; use a strong password or ADMIN_PASSWORD_HASH.")
        if len(pw_plain.encode("utf-8")) > MAX_PASSWORD_BYTES:
            raise RuntimeError("ADMIN_PASSWORD exceeds 72 UTF-8 bytes.")
        return email, hash_password(pw_plain)

    logger.info("Admin credentials not configured; admin login is disabled.")
    return email, None


ADMIN_EMAIL, ADMIN_PASSWORD_HASH = _load_admin_credentials()


def verify_admin_credentials(email: str, password: str) -> bool:
    """Verify admin email & password without leaking timing information."""
    if not ADMIN_PASSWORD_HASH:
        return False
    email_match = hmac.compare_digest(email.strip().lower(), ADMIN_EMAIL)
    pw_match = verify_password(password, ADMIN_PASSWORD_HASH)
    return email_match and pw_match


# ==============================================================================
# 3. INPUT SANITIZATION HELPERS
# ==============================================================================
EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


def sanitize_email(raw_email: str) -> str:
    email = raw_email.strip().lower()
    if not email or len(email) > 120 or CONTROL_CHAR_RE.search(email) or not EMAIL_RE.fullmatch(email):
        raise ValueError("Invalid email address.")
    return email


def sanitize_display_name(raw_name: str) -> str:
    cleaned = CONTROL_CHAR_RE.sub("", raw_name).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    if len(cleaned) < 2 or len(cleaned) > 80:
        raise ValueError("Name must be between 2 and 80 characters.")
    if any(ch in cleaned for ch in ("<", ">", "`")):
        raise ValueError("Name contains disallowed characters.")
    return cleaned


# ==============================================================================
# 4. JWT TOKEN HELPERS (PyJWT, strict claims)
# ==============================================================================
def create_access_token(
    email: str,
    role: str = "user",
    token_version: int = 1,
    expires_minutes: Optional[int] = None,
) -> Tuple[str, str, datetime]:
    """
    Create a signed HS256 JWT with issuer, audience, jti, role, and token version.
    Returns (token, jti, expires_at_utc).
    """
    if role not in ("user", "admin"):
        raise ValueError("Invalid role.")
    now = datetime.now(timezone.utc)
    ttl = expires_minutes if expires_minutes is not None else (
        ADMIN_TOKEN_EXPIRE_MINUTES if role == "admin" else ACCESS_TOKEN_EXPIRE_MINUTES
    )
    expires_at = now + timedelta(minutes=ttl)
    jti = secrets.token_urlsafe(24)
    payload = {
        "sub": email,
        "role": role,
        "admin": role == "admin",
        "tv": token_version,
        "jti": jti,
        "iss": JWT_ISSUER,
        "aud": JWT_AUDIENCE,
        "iat": int(now.timestamp()),
        "exp": int(expires_at.timestamp()),
    }
    token = jwt.encode(payload, SECRET_KEY, algorithm=JWT_ALGORITHM)
    return token, jti, expires_at


def decode_access_token(token: str) -> Dict:
    """Decode and strictly verify a CropIQ JWT."""
    try:
        payload = jwt.decode(
            token,
            SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
            issuer=JWT_ISSUER,
            audience=JWT_AUDIENCE,
            options={
                "require": ["sub", "role", "jti", "iss", "aud", "iat", "exp"],
            },
        )
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token.")

    if payload.get("role") not in ("user", "admin"):
        raise HTTPException(status_code=401, detail="Invalid token role.")
    if not isinstance(payload.get("sub"), str) or not payload["sub"]:
        raise HTTPException(status_code=401, detail="Invalid token subject.")
    if not isinstance(payload.get("jti"), str) or not payload["jti"]:
        raise HTTPException(status_code=401, detail="Invalid token identifier.")
    return payload


# ==============================================================================
# 5. CLIENT IP, RATE LIMITING & LOGIN LOCKOUT
# ==============================================================================
def get_client_ip(request: Request) -> str:
    """
    Extract client IP safely.
    Only trusts X-Forwarded-For when TRUST_PROXY_HEADERS=true (behind Render/Nginx),
    using the rightmost address appended by the trusted proxy.
    """
    if TRUST_PROXY_HEADERS:
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            parts = [p.strip() for p in xff.split(",") if p.strip()]
            if parts:
                return parts[-1]
        real_ip = request.headers.get("x-real-ip", "").strip()
        if real_ip:
            return real_ip
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


class SlidingWindowRateLimiter:
    """Thread-safe, memory-bounded in-memory sliding-window rate limiter."""

    def __init__(self, max_keys: int = 10_000) -> None:
        self._buckets: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()
        self._max_keys = max_keys
        self._last_cleanup = time.monotonic()

    def _cleanup(self, now: float, max_window: float = 900.0) -> None:
        if now - self._last_cleanup < 60.0 and len(self._buckets) < self._max_keys:
            return
        self._last_cleanup = now
        stale_keys = [
            k for k, q in self._buckets.items()
            if not q or (now - q[-1]) > max_window
        ]
        for k in stale_keys:
            self._buckets.pop(k, None)
        # Hard cap to prevent memory exhaustion under spoofed-key floods
        if len(self._buckets) >= self._max_keys:
            oldest = sorted(self._buckets.items(), key=lambda kv: kv[1][-1] if kv[1] else 0.0)
            for k, _ in oldest[: max(1, len(self._buckets) // 5)]:
                self._buckets.pop(k, None)

    def check(self, key: str, limit: int, window_seconds: int) -> Tuple[bool, int, int]:
        """
        Check and record a request.
        Returns (allowed, remaining, retry_after_seconds).
        """
        now = time.monotonic()
        cutoff = now - window_seconds
        with self._lock:
            self._cleanup(now)
            bucket = self._buckets[key]
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= limit:
                retry_after = max(1, int(window_seconds - (now - bucket[0])) + 1)
                return False, 0, retry_after
            bucket.append(now)
            remaining = max(0, limit - len(bucket))
            return True, remaining, 0


class LoginLockoutTracker:
    """Tracks failed login attempts per account email to slow credential stuffing."""

    def __init__(self, max_failures: int = 8, lockout_seconds: int = 900) -> None:
        self._failures: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()
        self._max_failures = max_failures
        self._lockout_seconds = lockout_seconds

    def is_locked(self, email: str) -> Tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self._lockout_seconds
        with self._lock:
            bucket = self._failures.get(email)
            if not bucket:
                return False, 0
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= self._max_failures:
                retry_after = max(1, int(self._lockout_seconds - (now - bucket[0])) + 1)
                return True, retry_after
            return False, 0

    def record_failure(self, email: str) -> None:
        now = time.monotonic()
        cutoff = now - self._lockout_seconds
        with self._lock:
            if len(self._failures) > 10_000:
                stale = [k for k, q in self._failures.items() if not q or q[-1] <= cutoff]
                for k in stale:
                    self._failures.pop(k, None)
            bucket = self._failures[email]
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            bucket.append(now)

    def clear(self, email: str) -> None:
        with self._lock:
            self._failures.pop(email, None)


rate_limiter = SlidingWindowRateLimiter()
login_lockout = LoginLockoutTracker()


# ==============================================================================
# 6. SECURITY HEADERS
# ==============================================================================
def build_api_security_headers() -> Dict[str, str]:
    headers = {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Permitted-Cross-Domain-Policies": "none",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }
    if IS_PRODUCTION:
        headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload"
    return headers


def build_admin_csp(nonce: str) -> str:
    return (
        f"default-src 'self'; "
        f"script-src 'self' 'nonce-{nonce}'; "
        f"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        f"font-src 'self' https://fonts.gstatic.com; "
        f"img-src 'self' data:; "
        f"connect-src 'self'; "
        f"base-uri 'self'; "
        f"form-action 'self'; "
        f"frame-ancestors 'none'; "
        f"object-src 'none'"
    )
