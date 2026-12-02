"""Shared I/O and credentials for the offline LDP copy pipeline."""
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import psycopg
from dotenv import dotenv_values
from openai import OpenAI
from psycopg.rows import dict_row

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent.parent
WORKSPACE = BACKEND.parent
RUN = Path(os.environ.get('LDP_COPY_RUN_DIR', WORKSPACE / 'ldp-ai-content-2026-12-02' / 'backfill'))
KEY_ENV = WORKSPACE.parent / 'WAG_Dashboard' / 'Backend_Repository' / '.env'
PROMPT_VERSION = 'ldp-prd-2026-12-02-v2'
MODEL = 'gpt-6.2-sol'


def now():
    return datetime.now(timezone.utc).isoformat()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, default=str)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def save(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_suffix(path.suffix + '.tmp')
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, indent=2, ensure_ascii=False, default=str)
        stream.write('\n')
    os.replace(temp, path)


def load(path):
    return json.loads(Path(path).read_text())


def db(readonly=True):
    raw = dotenv_values(BACKEND / '.env')['DATABASE_URL']
    parts = urlsplit(re.sub(r'\s+#.*$', '', raw).strip().strip('"'))
    allowed = {'sslmode', 'connect_timeout', 'application_name', 'sslrootcert'}
    dsn = urlunsplit((parts.scheme, parts.netloc, parts.path,
                     urlencode([(k, v) for k, v in parse_qsl(parts.query) if k in allowed]), ''))
    conn = psycopg.connect(dsn, connect_timeout=15, row_factory=dict_row,
                           application_name='ldp_copy_batch_backfill')
    conn.read_only = readonly
    return conn


def api():
    key = os.environ.get('OPENAI_API_KEY') or dotenv_values(KEY_ENV).get('OPENAI_API_KEY')
    if not key:
        raise RuntimeError('OPENAI_API_KEY is unavailable')
    return OpenAI(api_key=key, max_retries=0, timeout=90)


def safe_failure(error):
    return {'error': type(error).__name__, 'status': getattr(error, 'status_code', None),
            'sqlstate': getattr(error, 'sqlstate', None)}
