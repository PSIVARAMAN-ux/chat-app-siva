import os
import json

_default_socketio_origins = '*'
_default_ice_servers = [
    {"urls": "stun:stun.l.google.com:19302"},
    {"urls": "stun:stun1.l.google.com:19302"},
]


def _parse_ice_servers(raw_value):
    if not raw_value:
        return _default_ice_servers
    try:
        parsed = json.loads(raw_value)
    except (TypeError, json.JSONDecodeError):
        return _default_ice_servers
    if not isinstance(parsed, list):
        return _default_ice_servers
    normalized = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        urls = item.get('urls')
        if isinstance(urls, str) and urls.strip():
            normalized.append({'urls': urls.strip()})
            continue
        if isinstance(urls, list):
            clean_urls = [u.strip() for u in urls if isinstance(u, str) and u.strip()]
            if clean_urls:
                normalized.append({'urls': clean_urls})
    return normalized or _default_ice_servers


def _int_env(name, default):
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def _normalize_database_url(raw_url):
    if not raw_url:
        return 'sqlite:///chat.db'
    url = raw_url.strip()
    if url.startswith('postgres://'):
        url = f"postgresql://{url[len('postgres://'):]}"
    if url.startswith('postgresql://'):
        # Force psycopg (v3) driver when no explicit PostgreSQL driver is set.
        url = f"postgresql+psycopg://{url[len('postgresql://'):]}"
    return url


class Config:
    SECRET_KEY = os.environ.get('SECRET_KEY') or 'a_super_secret_key_for_dev'
    SQLALCHEMY_DATABASE_URI = _normalize_database_url(os.environ.get('DATABASE_URL'))
    SQLALCHEMY_TRACK_MODIFICATIONS = False
    UPLOAD_FOLDER = os.path.join('static', 'uploads')
    MAX_CONTENT_LENGTH = 16 * 1024 * 1024 # 16 MB max limit
    WTF_CSRF_TIME_LIMIT = 60 * 60 * 4 # 4 hours
    WTF_CSRF_HEADERS = ['X-CSRFToken', 'X-CSRF-Token']
    WTF_CSRF_CHECK_DEFAULT = False
    _socketio_origins_raw = os.environ.get('SOCKETIO_CORS_ALLOWED_ORIGINS', _default_socketio_origins).strip()
    SOCKETIO_CORS_ALLOWED_ORIGINS = (
        '*'
        if _socketio_origins_raw == '*'
        else [origin.strip() for origin in _socketio_origins_raw.split(',') if origin.strip()]
    )
    SOCKETIO_MESSAGE_QUEUE = (os.environ.get('SOCKETIO_MESSAGE_QUEUE') or '').strip() or None
    CALL_TIMEOUT_SECONDS = max(10, _int_env('CALL_TIMEOUT_SECONDS', 30))
    WEBRTC_ICE_SERVERS = _parse_ice_servers(os.environ.get('WEBRTC_ICE_SERVERS'))
