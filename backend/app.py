from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import logging
import os
import re
import secrets
import sqlite3
import threading
from typing import Optional

from fastapi import Depends, FastAPI, File, HTTPException, Path, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import joblib
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator

from disease_detection import MAX_IMAGE_BYTES, get_disease_model, predict_leaf_disease
from security import (
    ADMIN_EMAIL,
    ADMIN_PANEL_PATH,
    ALLOWED_ORIGINS,
    BASE_DIR,
    DUMMY_PASSWORD_HASH,
    ENABLE_ADMIN_UI,
    ENABLE_DOCS,
    IS_PRODUCTION,
    build_admin_csp,
    build_api_security_headers,
    create_access_token,
    decode_access_token,
    get_client_ip,
    hash_password,
    login_lockout,
    rate_limiter,
    sanitize_display_name,
    sanitize_email,
    validate_password_strength,
    verify_admin_credentials,
    verify_password,
)

# =========================
# LOGGING
# =========================
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("cropiq.api")

# =========================
# DATABASE SETUP
# =========================
_raw_db_path = os.environ.get("DATABASE_PATH", "").strip()
DB_PATH = _raw_db_path if _raw_db_path else os.path.join(BASE_DIR, "cropiq_users.db")


@contextmanager
def db_conn():
    """Context-managed SQLite connection with WAL, busy timeout, and FK enforcement."""
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """Create tables, apply safe idempotent migrations, and restrict DB file permissions."""
    db_dir = os.path.dirname(os.path.abspath(DB_PATH))
    if db_dir and not os.path.exists(db_dir):
        os.makedirs(db_dir, mode=0o700, exist_ok=True)

    with db_conn() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                name          TEXT    NOT NULL,
                email         TEXT    UNIQUE NOT NULL,
                password      TEXT    NOT NULL,
                role          TEXT    NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin')),
                token_version INTEGER NOT NULL DEFAULT 1,
                created_at    TEXT    DEFAULT (datetime('now')),
                last_login    TEXT,
                login_count   INTEGER DEFAULT 0,
                is_active     INTEGER DEFAULT 1 CHECK(is_active IN (0, 1))
            );

            CREATE TABLE IF NOT EXISTS predictions_log (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                user_email  TEXT,
                N           REAL, P REAL, K REAL,
                temperature REAL, humidity REAL, ph REAL, rainfall REAL,
                top_crop    TEXT,
                confidence  REAL,
                created_at  TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS revoked_tokens (
                jti        TEXT    PRIMARY KEY,
                expires_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audit_log (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                actor_email    TEXT    NOT NULL,
                action         TEXT    NOT NULL,
                target_user_id INTEGER,
                created_at     TEXT    DEFAULT (datetime('now'))
            );

            CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
            CREATE INDEX IF NOT EXISTS idx_predictions_user_email ON predictions_log(user_email);
            CREATE INDEX IF NOT EXISTS idx_predictions_created_at ON predictions_log(created_at);
            CREATE INDEX IF NOT EXISTS idx_revoked_tokens_exp ON revoked_tokens(expires_at);
            """
        )

        # Safe idempotent migration for pre-existing databases
        existing_cols = {
            row["name"] for row in conn.execute("PRAGMA table_info(users)").fetchall()
        }
        if "role" not in existing_cols:
            conn.execute(
                "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin'))"
            )
        if "token_version" not in existing_cols:
            conn.execute(
                "ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1"
            )

    try:
        os.chmod(DB_PATH, 0o600)
    except OSError:
        pass
    logger.info("Database initialised.")


def _prune_revoked_tokens(conn: sqlite3.Connection) -> None:
    now_ts = int(datetime.now(timezone.utc).timestamp())
    conn.execute("DELETE FROM revoked_tokens WHERE expires_at < ?", (now_ts,))


def _is_token_revoked(conn: sqlite3.Connection, jti: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM revoked_tokens WHERE jti = ?", (jti,)
    ).fetchone()
    return row is not None


def _log_admin_action(
    conn: sqlite3.Connection,
    actor_email: str,
    action: str,
    target_user_id: Optional[int] = None,
) -> None:
    conn.execute(
        "INSERT INTO audit_log (actor_email, action, target_user_id) VALUES (?, ?, ?)",
        (actor_email, action, target_user_id),
    )


init_db()

# =========================
# ML MODEL (with integrity verification)
# =========================
model_path = os.path.join(BASE_DIR, "models", "model.pkl")
DEFAULT_CROP_MODEL_SHA256 = "4050538c673ee7f560f85aab2556e209d6e7189620f8865b7e478ed457a25d36"
_crop_model_lock = threading.Lock()
model = None


def _verify_file_sha256(path: str, expected_hex: str) -> None:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    actual_hex = digest.hexdigest().lower()
    if not hmac.compare_digest(actual_hex, expected_hex.strip().lower()):
        raise RuntimeError("Crop model checksum verification failed.")


def load_model() -> None:
    global model
    if model is not None:
        return
    with _crop_model_lock:
        if model is None:
            try:
                if not os.path.isfile(model_path):
                    raise FileNotFoundError("Crop recommendation model file is missing.")
                expected_sha = os.environ.get("CROP_MODEL_SHA256") or DEFAULT_CROP_MODEL_SHA256
                _verify_file_sha256(model_path, expected_sha)
                model = joblib.load(model_path)
                logger.info("Crop recommendation model loaded.")
            except Exception as exc:
                logger.error("Crop model load failed: %s", exc)
                raise HTTPException(status_code=503, detail="Prediction service temporarily unavailable.")


# =========================
# APP & LIFESPAN
# =========================
@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        load_model()
    except Exception as exc:
        logger.warning("Crop model startup warning: %s", exc)

    try:
        get_disease_model()
    except Exception as exc:
        logger.warning("Plant disease model startup warning: %s", exc)
    yield


app = FastAPI(
    title="Smart Crop Advisor API",
    debug=False,
    docs_url="/docs" if ENABLE_DOCS else None,
    redoc_url="/redoc" if ENABLE_DOCS else None,
    openapi_url="/openapi.json" if ENABLE_DOCS else None,
    lifespan=lifespan,
)

# =========================
# MIDDLEWARE: SECURITY HEADERS, BODY SIZE LIMIT, RATE LIMITING
# =========================
MAX_JSON_BODY_BYTES = 64 * 1024  # 64 KB
MAX_MULTIPART_BODY_BYTES = MAX_IMAGE_BYTES + (512 * 1024)  # 5.5 MB overhead buffer
UPLOAD_ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/jpg", "image/png", "image/webp"}
UPLOAD_ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def _rate_limit_rule(path: str, method: str) -> tuple[str, int, int]:
    """Return (bucket_prefix, limit, window_seconds)."""
    if method == "POST" and path == "/auth/login":
        return "login", 5, 60
    if method == "POST" and path == "/auth/register":
        return "register", 5, 60
    if method == "POST" and path in ("/predict-disease", "/api/disease/predict"):
        return "disease", 10, 60
    if method == "POST" and path == "/predict":
        return "predict", 30, 60
    if path.startswith("/admin") or (ENABLE_ADMIN_UI and path == ADMIN_PANEL_PATH):
        return "admin", 30, 60
    return "global", 120, 60


@app.middleware("http")
async def security_and_limits_middleware(request: Request, call_next):
    path = request.url.path
    method = request.method.upper()
    is_admin_ui = ENABLE_ADMIN_UI and method == "GET" and path == ADMIN_PANEL_PATH

    def _apply_headers(resp, include_csp: bool = True):
        if include_csp:
            for k, v in build_api_security_headers().items():
                resp.headers.setdefault(k, v)
        if path.startswith("/auth") or path.startswith("/admin") or is_admin_ui:
            resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
            resp.headers["Pragma"] = "no-cache"
        return resp

    # Enforce request size limit via Content-Length before reading body
    if method in ("POST", "PUT", "PATCH"):
        content_length = request.headers.get("content-length")
        if content_length:
            try:
                length = int(content_length)
            except ValueError:
                return _apply_headers(
                    JSONResponse(status_code=400, content={"detail": "Invalid Content-Length header."})
                )
            content_type = request.headers.get("content-type", "").lower()
            max_allowed = (
                MAX_MULTIPART_BODY_BYTES
                if content_type.startswith("multipart/form-data")
                else MAX_JSON_BODY_BYTES
            )
            if length > max_allowed:
                return _apply_headers(
                    JSONResponse(status_code=413, content={"detail": "Request payload is too large."})
                )

    # Apply sliding-window rate limiting (skip CORS preflight)
    rl_headers = {}
    if method != "OPTIONS":
        client_ip = get_client_ip(request)
        bucket_name, limit, window = _rate_limit_rule(path, method)
        allowed, remaining, retry_after = rate_limiter.check(
            f"{bucket_name}:{client_ip}", limit, window
        )
        rl_headers = {
            "X-RateLimit-Limit": str(limit),
            "X-RateLimit-Remaining": str(remaining),
        }
        if not allowed:
            resp = JSONResponse(
                status_code=429,
                content={"detail": "Too many requests. Please slow down and try again shortly."},
                headers={**rl_headers, "Retry-After": str(retry_after)},
            )
            return _apply_headers(resp)

    response = await call_next(request)
    for k, v in rl_headers.items():
        response.headers[k] = v

    # Do not overwrite the per-request nonce CSP set by the admin dashboard HTML route
    _apply_headers(response, include_csp=not is_admin_ui)
    return response


# Strict CORS allowlist added last so it wraps errors (401/413/429/500) cleanly
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    expose_headers=["Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining"],
    max_age=600,
)

# =========================
# EXCEPTION HANDLERS (never leak tracebacks or internal details)
# =========================
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_request: Request, _exc: RequestValidationError):
    return JSONResponse(
        status_code=422,
        content={"status": "error", "detail": "Invalid input. Please check values."},
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(_request: Request, exc: Exception):
    logger.exception("Unhandled server error: %s", exc)
    return JSONResponse(
        status_code=500,
        content={"status": "error", "detail": "Internal server error."},
    )


# =========================
# AUTHENTICATION & RBAC DEPENDENCIES
# =========================
bearer_scheme = HTTPBearer(auto_error=False)


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> dict:
    """Validate Bearer JWT, check revocation, and verify active DB account for regular users."""
    if not credentials or credentials.scheme.lower() != "bearer" or not credentials.credentials:
        raise HTTPException(status_code=401, detail="Authentication required.")

    payload = decode_access_token(credentials.credentials)
    email = payload["sub"]
    role = payload["role"]
    jti = payload["jti"]

    with db_conn() as conn:
        if _is_token_revoked(conn, jti):
            raise HTTPException(status_code=401, detail="Token has been revoked.")

        if role == "admin":
            if not hmac.compare_digest(email.lower(), ADMIN_EMAIL):
                raise HTTPException(status_code=401, detail="Invalid admin session.")
            return {
                "sub": ADMIN_EMAIL,
                "role": "admin",
                "admin": True,
                "jti": jti,
                "exp": payload["exp"],
            }

        user = conn.execute(
            "SELECT id, name, email, role, is_active, token_version FROM users WHERE email = ?",
            (email,),
        ).fetchone()
        if not user or not user["is_active"]:
            raise HTTPException(status_code=401, detail="Account is inactive or no longer exists.")
        if payload.get("tv") != user["token_version"]:
            raise HTTPException(status_code=401, detail="Session expired. Please sign in again.")

        return {
            "id": user["id"],
            "name": user["name"],
            "sub": user["email"],
            "role": user["role"],
            "admin": user["role"] == "admin",
            "jti": jti,
            "exp": payload["exp"],
        }


def require_admin(current_user: dict = Depends(get_current_user)) -> dict:
    """Enforce admin RBAC role."""
    if current_user.get("role") != "admin" or not current_user.get("admin"):
        raise HTTPException(status_code=403, detail="Admin access required.")
    return current_user


# =========================
# PYDANTIC V2 INPUT SCHEMAS (extra="forbid" blocks mass assignment)
# =========================
CROP_NAME_RE = re.compile(r"^[A-Za-z0-9 _(),.-]{1,60}$")


class RegisterInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=2, max_length=80)
    email: str = Field(..., min_length=5, max_length=120)
    password: str = Field(..., min_length=8, max_length=128)

    @field_validator("name")
    @classmethod
    def clean_name(cls, v: str) -> str:
        return sanitize_display_name(v)

    @field_validator("email")
    @classmethod
    def clean_email(cls, v: str) -> str:
        return sanitize_email(v)


class LoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(..., min_length=3, max_length=120)
    password: str = Field(..., min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def clean_email(cls, v: str) -> str:
        return sanitize_email(v)


class CropInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    N: float = Field(..., ge=0, le=300, allow_inf_nan=False)
    P: float = Field(..., ge=0, le=300, allow_inf_nan=False)
    K: float = Field(..., ge=0, le=300, allow_inf_nan=False)
    temperature: float = Field(..., ge=-10, le=60, allow_inf_nan=False)
    humidity: float = Field(..., ge=0, le=100, allow_inf_nan=False)
    ph: float = Field(..., ge=0, le=14, allow_inf_nan=False)
    rainfall: float = Field(..., ge=0, le=4000, allow_inf_nan=False)

    @field_validator("*", mode="before")
    @classmethod
    def no_empty(cls, v):
        if v is None or isinstance(v, bool) or (isinstance(v, str) and v.strip() == ""):
            raise ValueError("Field cannot be empty")
        try:
            return float(v)
        except (TypeError, ValueError) as exc:
            raise ValueError("Field must be a valid number") from exc


class FertilizerInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    crop: str = Field(..., min_length=1, max_length=60)

    @field_validator("crop")
    @classmethod
    def clean_crop(cls, v: str) -> str:
        crop = v.strip()
        if not CROP_NAME_RE.fullmatch(crop):
            raise ValueError("Invalid crop name.")
        return crop.lower()


class WaterInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    rainfall: float = Field(..., ge=0, le=5000, allow_inf_nan=False)


# =========================
# HEALTH
# =========================
@app.get("/", response_class=PlainTextResponse)
def home():
    return "OK"


@app.get("/health", response_class=PlainTextResponse)
def health():
    return "healthy"


# =========================
# AUTH ENDPOINTS
# =========================
@app.post("/auth/register", status_code=201)
def register(data: RegisterInput):
    pw_error = validate_password_strength(data.password)
    if pw_error:
        raise HTTPException(status_code=400, detail=pw_error)

    email = data.email
    name = data.name

    # Prevent registering the configured admin email
    if hmac.compare_digest(email, ADMIN_EMAIL):
        raise HTTPException(status_code=400, detail="An account with this email already exists.")

    hashed = hash_password(data.password)

    try:
        with db_conn() as conn:
            conn.execute(
                "INSERT INTO users (name, email, password, role, token_version, is_active) VALUES (?, ?, ?, 'user', 1, 1)",
                (name, email, hashed),
            )
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="An account with this email already exists.")

    token, _jti, expires_at = create_access_token(email=email, role="user", token_version=1)
    return {
        "token": token,
        "token_type": "bearer",
        "expires_at": expires_at.isoformat(),
        "name": name,
        "email": email,
        "role": "user",
        "is_admin": False,
        "status": "success",
    }


@app.post("/auth/login")
def login(data: LoginInput):
    email = data.email

    locked, retry_after = login_lockout.is_locked(email)
    if locked:
        raise HTTPException(
            status_code=429,
            detail="Too many failed sign-in attempts. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )

    # Admin login (environment-configured, bcrypt-verified)
    if verify_admin_credentials(email, data.password):
        login_lockout.clear(email)
        token, _jti, expires_at = create_access_token(email=ADMIN_EMAIL, role="admin", token_version=1)
        resp = {
            "token": token,
            "token_type": "bearer",
            "expires_at": expires_at.isoformat(),
            "name": "Admin",
            "email": ADMIN_EMAIL,
            "role": "admin",
            "is_admin": True,
            "status": "success",
        }
        if ENABLE_ADMIN_UI:
            resp["admin_panel_url"] = ADMIN_PANEL_PATH
        return resp

    # Regular user login (verify password before checking is_active to prevent enumeration)
    with db_conn() as conn:
        user = conn.execute(
            "SELECT id, name, email, password, role, is_active, token_version FROM users WHERE email = ?",
            (email,),
        ).fetchone()

        if not user:
            verify_password(data.password, DUMMY_PASSWORD_HASH)
            login_lockout.record_failure(email)
            raise HTTPException(status_code=401, detail="Invalid email or password.")

        if not verify_password(data.password, user["password"]):
            login_lockout.record_failure(email)
            raise HTTPException(status_code=401, detail="Invalid email or password.")

        if not user["is_active"]:
            login_lockout.record_failure(email)
            raise HTTPException(status_code=403, detail="Account is deactivated.")

        conn.execute(
            "UPDATE users SET last_login = datetime('now'), login_count = login_count + 1 WHERE id = ?",
            (user["id"],),
        )

    login_lockout.clear(email)
    role = "user"  # Admin privileges are strictly derived from env-configured ADMIN_EMAIL/ADMIN_PASSWORD_HASH
    token, _jti, expires_at = create_access_token(
        email=user["email"], role=role, token_version=user["token_version"]
    )
    return {
        "token": token,
        "token_type": "bearer",
        "expires_at": expires_at.isoformat(),
        "name": user["name"],
        "email": user["email"],
        "role": role,
        "is_admin": False,
        "status": "success",
    }


@app.post("/auth/logout")
def logout(current_user: dict = Depends(get_current_user)):
    with db_conn() as conn:
        _prune_revoked_tokens(conn)
        conn.execute(
            "INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)",
            (current_user["jti"], int(current_user["exp"])),
        )
    return {"status": "success", "message": "Signed out."}


@app.get("/auth/me")
def get_me(current_user: dict = Depends(get_current_user)):
    if current_user.get("role") == "admin":
        return {
            "name": "Admin",
            "email": current_user["sub"],
            "role": "admin",
            "is_admin": True,
            "status": "success",
        }

    with db_conn() as conn:
        user = conn.execute(
            """SELECT name, email, role, created_at, last_login, login_count
               FROM users WHERE email = ?""",
            (current_user["sub"],),
        ).fetchone()

    if not user:
        raise HTTPException(status_code=404, detail="User not found.")

    return {
        "name": user["name"],
        "email": user["email"],
        "role": user["role"],
        "is_admin": False,
        "created_at": user["created_at"],
        "last_login": user["last_login"],
        "login_count": user["login_count"],
        "status": "success",
    }


@app.get("/auth/me/predictions")
def get_my_predictions(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    """Return prediction logs scoped strictly to the authenticated user (prevents IDOR)."""
    with db_conn() as conn:
        rows = conn.execute(
            """SELECT id, N, P, K, temperature, humidity, ph, rainfall,
                      top_crop, confidence, created_at
               FROM predictions_log
               WHERE user_email = ?
               ORDER BY created_at DESC
               LIMIT ? OFFSET ?""",
            (current_user["sub"], limit, offset),
        ).fetchall()
    return {
        "predictions": [dict(r) for r in rows],
        "total": len(rows),
        "status": "success",
    }


# =========================
# OPTIMAL CROP TARGETS FOR ADVISORY
# =========================
CROP_TARGETS = {
    "rice":         {"N": 80,  "P": 40, "K": 40, "ph": 6.5, "name": "Rice"},
    "maize":        {"N": 100, "P": 50, "K": 30, "ph": 6.2, "name": "Maize"},
    "chickpea":     {"N": 40,  "P": 60, "K": 80, "ph": 7.0, "name": "Chickpea"},
    "kidneybeans":  {"N": 20,  "P": 60, "K": 20, "ph": 6.0, "name": "Kidney Beans"},
    "pigeonpeas":   {"N": 20,  "P": 68, "K": 20, "ph": 6.5, "name": "Pigeon Peas"},
    "mothbeans":    {"N": 20,  "P": 40, "K": 20, "ph": 6.8, "name": "Moth Beans"},
    "mungbean":     {"N": 20,  "P": 40, "K": 20, "ph": 6.7, "name": "Mung Bean"},
    "blackgram":    {"N": 40,  "P": 60, "K": 20, "ph": 7.0, "name": "Black Gram"},
    "lentil":       {"N": 20,  "P": 60, "K": 20, "ph": 6.8, "name": "Lentil"},
    "pomegranate":  {"N": 20,  "P": 10, "K": 40, "ph": 6.4, "name": "Pomegranate"},
    "banana":       {"N": 100, "P": 82, "K": 50, "ph": 6.0, "name": "Banana"},
    "mango":        {"N": 20,  "P": 28, "K": 30, "ph": 5.8, "name": "Mango"},
    "grapes":       {"N": 24,  "P": 122, "K": 200, "ph": 6.0, "name": "Grapes"},
    "watermelon":   {"N": 80,  "P": 24, "K": 50, "ph": 6.5, "name": "Watermelon"},
    "muskmelon":    {"N": 100, "P": 18, "K": 50, "ph": 6.3, "name": "Muskmelon"},
    "apple":        {"N": 20,  "P": 125, "K": 200, "ph": 5.9, "name": "Apple"},
    "orange":       {"N": 20,  "P": 10, "K": 10, "ph": 7.0, "name": "Orange"},
    "papaya":       {"N": 50,  "P": 50, "K": 50, "ph": 6.5, "name": "Papaya"},
    "coconut":      {"N": 20,  "P": 10, "K": 30, "ph": 6.0, "name": "Coconut"},
    "cotton":       {"N": 120, "P": 60, "K": 20, "ph": 7.0, "name": "Cotton"},
    "jute":         {"N": 80,  "P": 40, "K": 40, "ph": 6.7, "name": "Jute"},
    "coffee":       {"N": 100, "P": 30, "K": 30, "ph": 5.8, "name": "Coffee"},
}


def generate_advisory(crop_key: str, actual_n: float, actual_p: float, actual_k: float, actual_ph: float):
    crop_key = crop_key.lower().strip()
    target = CROP_TARGETS.get(crop_key, {"N": 50, "P": 50, "K": 50, "ph": 6.5, "name": crop_key.capitalize()})

    advice = []

    diff_n = target["N"] - actual_n
    if diff_n > 10:
        urea_needed = round(diff_n * 2.17, 1)
        advice.append({
            "nutrient": "Nitrogen (N)",
            "status": "deficient",
            "diff": round(diff_n, 1),
            "message": f"Deficient by {round(diff_n, 1)} mg/kg. Apply ~{urea_needed} kg/acre of Urea fertilizer to replenish Nitrogen levels.",
        })
    elif diff_n < -30:
        advice.append({
            "nutrient": "Nitrogen (N)",
            "status": "excess",
            "diff": round(diff_n, 1),
            "message": f"Excessive by {round(abs(diff_n), 1)} mg/kg. Pause Nitrogen-heavy additions. Flush soil with balanced watering.",
        })
    else:
        advice.append({
            "nutrient": "Nitrogen (N)",
            "status": "optimal",
            "diff": round(diff_n, 1),
            "message": "Optimal range. Soil Nitrogen is well-balanced for this crop.",
        })

    diff_p = target["P"] - actual_p
    if diff_p > 10:
        dap_needed = round(diff_p * 2.17, 1)
        advice.append({
            "nutrient": "Phosphorus (P)",
            "status": "deficient",
            "diff": round(diff_p, 1),
            "message": f"Deficient by {round(diff_p, 1)} mg/kg. Apply ~{dap_needed} kg/acre of DAP (Diammonium Phosphate) before sowing.",
        })
    elif diff_p < -30:
        advice.append({
            "nutrient": "Phosphorus (P)",
            "status": "excess",
            "diff": round(diff_p, 1),
            "message": f"Excessive by {round(abs(diff_p), 1)} mg/kg. High Phosphorus can inhibit iron and zinc absorption. Avoid phosphate additions.",
        })
    else:
        advice.append({
            "nutrient": "Phosphorus (P)",
            "status": "optimal",
            "diff": round(diff_p, 1),
            "message": "Optimal range. Soil Phosphorus is ideal.",
        })

    diff_k = target["K"] - actual_k
    if diff_k > 10:
        mop_needed = round(diff_k * 1.67, 1)
        advice.append({
            "nutrient": "Potassium (K)",
            "status": "deficient",
            "diff": round(diff_k, 1),
            "message": f"Deficient by {round(diff_k, 1)} mg/kg. Add ~{mop_needed} kg/acre of Muriate of Potash (MOP) to boost crop immunity and yield.",
        })
    elif diff_k < -30:
        advice.append({
            "nutrient": "Potassium (K)",
            "status": "excess",
            "diff": round(diff_k, 1),
            "message": f"Excessive by {round(abs(diff_k), 1)} mg/kg. Excessive Potassium can block Magnesium uptake. Reduce potash additions.",
        })
    else:
        advice.append({
            "nutrient": "Potassium (K)",
            "status": "optimal",
            "diff": round(diff_k, 1),
            "message": "Optimal range. Soil Potassium is well-balanced.",
        })

    diff_ph = target["ph"] - actual_ph
    if actual_ph < 5.5:
        lime_needed = round((5.5 - actual_ph) * 500, 0)
        advice.append({
            "nutrient": "Soil pH",
            "status": "acidic",
            "diff": round(diff_ph, 2),
            "message": f"Soil is acidic (pH {actual_ph}). Broadcast ~{lime_needed} kg/acre of Agricultural Lime (Calcium Carbonate) to raise pH to target {target['ph']}.",
        })
    elif actual_ph > 7.5:
        sulfur_needed = round((actual_ph - 7.5) * 150, 0)
        advice.append({
            "nutrient": "Soil pH",
            "status": "alkaline",
            "diff": round(diff_ph, 2),
            "message": f"Soil is alkaline (pH {actual_ph}). Apply ~{sulfur_needed} kg/acre of Agricultural elemental Sulfur or Gypsum to lower pH to target {target['ph']}.",
        })
    else:
        advice.append({
            "nutrient": "Soil pH",
            "status": "optimal",
            "diff": round(diff_ph, 2),
            "message": f"Optimal pH level ({actual_ph}) for nutrient availability in {target['name']} crops.",
        })

    return {
        "crop_name": target["name"],
        "targets": target,
        "advice": advice,
    }


# =========================
# CROP PREDICT (protected)
# =========================
@app.post("/predict")
def predict(data: CropInput, current_user: dict = Depends(get_current_user)):
    load_model()

    try:
        if data.ph > 9:
            return {"recommended_crop": "Soil too alkaline", "status": "warning"}
        if data.ph < 4:
            return {"recommended_crop": "Soil too acidic", "status": "warning"}

        features = np.array([[
            data.N, data.P, data.K,
            data.temperature, data.humidity,
            data.ph, data.rainfall,
        ]])

        prediction = model.predict(features)[0]

        try:
            probabilities = model.predict_proba(features)[0]
            classes = model.classes_
            top3_indices = np.argsort(probabilities)[::-1][:3]
            top3 = [
                {"crop": str(classes[i]), "confidence": round(float(probabilities[i]), 4)}
                for i in top3_indices if probabilities[i] > 0
            ]
        except Exception:
            top3 = [{"crop": str(prediction), "confidence": 1.0}]

        advisory = generate_advisory(top3[0]["crop"] if top3 else str(prediction), data.N, data.P, data.K, data.ph)

        try:
            with db_conn() as conn:
                conn.execute(
                    """INSERT INTO predictions_log
                       (user_email, N, P, K, temperature, humidity, ph, rainfall, top_crop, confidence)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        current_user["sub"],
                        data.N, data.P, data.K,
                        data.temperature, data.humidity,
                        data.ph, data.rainfall,
                        top3[0]["crop"] if top3 else str(prediction),
                        top3[0]["confidence"] if top3 else 1.0,
                    ),
                )
        except Exception as log_err:
            logger.warning("Prediction log error (non-fatal): %s", log_err)

        return {"top_predictions": top3, "advisory": advisory, "status": "success"}

    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Crop prediction failed: %s", exc)
        raise HTTPException(status_code=500, detail="Crop prediction failed. Please try again.")


# =========================
# FERTILIZER & WATER (protected + typed)
# =========================
@app.post("/fertilizer")
def fertilizer(data: FertilizerInput, _current_user: dict = Depends(get_current_user)):
    fertilizer_map = {
        "rice": "Urea + DAP",
        "wheat": "Urea + Potash",
        "maize": "Balanced NPK",
        "cotton": "High Nitrogen",
    }
    return {
        "recommended_fertilizer": fertilizer_map.get(data.crop, "General NPK"),
        "status": "success",
    }


@app.post("/water")
def water(data: WaterInput, _current_user: dict = Depends(get_current_user)):
    if data.rainfall > 200:
        advice = "No irrigation needed"
    elif data.rainfall < 100:
        advice = "Irrigate soon"
    else:
        advice = "Moderate irrigation"
    return {"water_advice": advice, "status": "success"}


# =========================
# ADMIN API (strict RBAC: admin role required)
# =========================
@app.get("/admin/users")
def admin_get_users(
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    _admin: dict = Depends(require_admin),
):
    with db_conn() as conn:
        total = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        users = conn.execute(
            """SELECT id, name, email, role, created_at, last_login,
                      login_count, is_active
               FROM users
               ORDER BY created_at DESC
               LIMIT ? OFFSET ?""",
            (limit, offset),
        ).fetchall()

    return {
        "users": [dict(u) for u in users],
        "total": total,
        "status": "success",
    }


@app.get("/admin/predictions")
def admin_get_predictions(
    limit: int = Query(200, ge=1, le=500),
    offset: int = Query(0, ge=0),
    _admin: dict = Depends(require_admin),
):
    with db_conn() as conn:
        total = conn.execute("SELECT COUNT(*) FROM predictions_log").fetchone()[0]
        rows = conn.execute(
            """SELECT id, user_email, N, P, K, temperature, humidity, ph,
                      rainfall, top_crop, confidence, created_at
               FROM predictions_log
               ORDER BY created_at DESC
               LIMIT ? OFFSET ?""",
            (limit, offset),
        ).fetchall()

    return {
        "predictions": [dict(r) for r in rows],
        "total": total,
        "status": "success",
    }


@app.get("/admin/stats")
def admin_stats(_admin: dict = Depends(require_admin)):
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with db_conn() as conn:
        total_users = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        active_users = conn.execute("SELECT COUNT(*) FROM users WHERE is_active = 1").fetchone()[0]
        total_predictions = conn.execute("SELECT COUNT(*) FROM predictions_log").fetchone()[0]
        new_today = conn.execute(
            "SELECT COUNT(*) FROM users WHERE date(created_at) = ?", (today,)
        ).fetchone()[0]
        preds_today = conn.execute(
            "SELECT COUNT(*) FROM predictions_log WHERE date(created_at) = ?", (today,)
        ).fetchone()[0]
        top_crops = conn.execute(
            """SELECT top_crop, COUNT(*) AS count
               FROM predictions_log
               GROUP BY top_crop
               ORDER BY count DESC
               LIMIT 5"""
        ).fetchall()

    return {
        "total_users": total_users,
        "active_users": active_users,
        "total_predictions": total_predictions,
        "new_users_today": new_today,
        "predictions_today": preds_today,
        "top_crops": [dict(r) for r in top_crops],
        "status": "success",
    }


@app.post("/admin/users/{user_id}/deactivate")
def deactivate_user(
    user_id: int = Path(..., ge=1),
    admin: dict = Depends(require_admin),
):
    with db_conn() as conn:
        cur = conn.execute(
            "UPDATE users SET is_active = 0, token_version = token_version + 1 WHERE id = ?",
            (user_id,),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="User not found.")
        _log_admin_action(conn, admin["sub"], "deactivate_user", user_id)
    return {"message": f"User {user_id} deactivated", "status": "success"}


@app.post("/admin/users/{user_id}/activate")
def activate_user(
    user_id: int = Path(..., ge=1),
    admin: dict = Depends(require_admin),
):
    with db_conn() as conn:
        cur = conn.execute(
            "UPDATE users SET is_active = 1 WHERE id = ?",
            (user_id,),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="User not found.")
        _log_admin_action(conn, admin["sub"], "activate_user", user_id)
    return {"message": f"User {user_id} activated", "status": "success"}


@app.delete("/admin/users/{user_id}")
def delete_user(
    user_id: int = Path(..., ge=1),
    admin: dict = Depends(require_admin),
):
    with db_conn() as conn:
        user = conn.execute("SELECT email, role FROM users WHERE id = ?", (user_id,)).fetchone()
        if not user:
            raise HTTPException(status_code=404, detail="User not found.")
        if user["role"] == "admin" or hmac.compare_digest(user["email"].lower(), ADMIN_EMAIL):
            raise HTTPException(status_code=403, detail="Cannot delete an admin account.")
        conn.execute("DELETE FROM predictions_log WHERE user_email = ?", (user["email"],))
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        _log_admin_action(conn, admin["sub"], "delete_user", user_id)
    return {"message": f"User {user_id} deleted", "status": "success"}


# =========================
# ADMIN DASHBOARD HTML (hidden by default -> 404 unless ENABLE_ADMIN_UI=true)
# =========================
if ENABLE_ADMIN_UI:
    @app.get(ADMIN_PANEL_PATH, response_class=HTMLResponse, include_in_schema=False)
    def admin_dashboard():
        """Serve the hardened admin dashboard with a per-request CSP nonce."""
        admin_html_path = os.path.join(BASE_DIR, "admin.html")
        with open(admin_html_path, "r", encoding="utf-8") as fh:
            html = fh.read()
        nonce = secrets.token_urlsafe(18)
        html = html.replace("__CSP_NONCE__", nonce)
        headers = {
            **build_api_security_headers(),
            "Content-Security-Policy": build_admin_csp(nonce),
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            "Pragma": "no-cache",
        }
        return HTMLResponse(content=html, headers=headers)


# =========================
# AI LEAF DISEASE DETECTION (protected + hardened upload)
# =========================
async def _read_upload_bounded(upload: UploadFile, max_bytes: int) -> bytes:
    """Read uploaded file incrementally and stop immediately if it exceeds max_bytes."""
    chunks = []
    total = 0
    chunk_size = 64 * 1024
    while True:
        chunk = await upload.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail="Image file exceeds 5MB limit.")
        chunks.append(chunk)
    return b"".join(chunks)


@app.post("/predict-disease")
@app.post("/api/disease/predict")
async def predict_disease(
    file: UploadFile = File(...),
    _current_user: dict = Depends(get_current_user),
):
    if not file or not file.filename:
        raise HTTPException(status_code=400, detail="No image file uploaded.")

    ext = os.path.splitext(file.filename)[1].lower()
    if ext and ext not in UPLOAD_ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Unsupported image format. Allowed formats: JPG, PNG, WEBP.",
        )

    content_type = (file.content_type or "").split(";", 1)[0].strip().lower()
    if content_type and content_type not in UPLOAD_ALLOWED_CONTENT_TYPES:
        raise HTTPException(
            status_code=400,
            detail="Uploaded file is not a supported image format.",
        )

    try:
        contents = await _read_upload_bounded(file, MAX_IMAGE_BYTES)
        if not contents:
            raise HTTPException(status_code=400, detail="Uploaded image file is empty.")

        # Run CPU-bound PyTorch inference off the async event loop
        result = await run_in_threadpool(predict_leaf_disease, contents)
        return result

    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as exc:
        logger.exception("Disease inference error: %s", exc)
        raise HTTPException(status_code=500, detail="Leaf disease diagnosis failed during model inference.")
    finally:
        await file.close()


# =========================
# MANDI MARKET PRICES (protected)
# =========================
@app.get("/market-prices")
def get_market_prices(_current_user: dict = Depends(get_current_user)):
    prices = [
        {"commodity": "Wheat (Kanak)", "mandi": "Khanna Mandi", "state": "Punjab", "min": 2400, "max": 2550, "avg": 2480, "trend": "up"},
        {"commodity": "Paddy (Dhan)", "mandi": "Gondal Mandi", "state": "Gujarat", "min": 2100, "max": 2300, "avg": 2220, "trend": "down"},
        {"commodity": "Sugarcane", "mandi": "Muzaffarnagar Mandi", "state": "Uttar Pradesh", "min": 380, "max": 415, "avg": 402, "trend": "up"},
        {"commodity": "Potato (Aloo)", "mandi": "Agra Mandi", "state": "Uttar Pradesh", "min": 1200, "max": 1500, "avg": 1380, "trend": "up"},
        {"commodity": "Cotton (Kapas)", "mandi": "Adoni Mandi", "state": "Andhra Pradesh", "min": 6800, "max": 7500, "avg": 7150, "trend": "down"},
        {"commodity": "Coffee Beans", "mandi": "Chikmagalur Mandi", "state": "Karnataka", "min": 18000, "max": 21000, "avg": 19500, "trend": "up"},
        {"commodity": "Mustard Seeds", "mandi": "Alwar Mandi", "state": "Rajasthan", "min": 5200, "max": 5650, "avg": 5420, "trend": "up"},
        {"commodity": "Jute Fibre", "mandi": "Nadia Mandi", "state": "West Bengal", "min": 4500, "max": 4900, "avg": 4710, "trend": "down"},
    ]
    return {"prices": prices, "status": "success"}


# =========================
# RUN (debug/reload disabled, server header suppressed)
# =========================
if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", 10000))
    uvicorn.run("app:app", host="0.0.0.0", port=port, reload=False, server_header=False)
