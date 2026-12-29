#!/usr/bin/env python3
"""CD 发布前验收：用即将发布的原包验证旧认证库升级路径，并写出 acceptance.json。"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from deployment import REPOSITORY, REVISION, extract_bundle, runtime_environment


POLICY = "legacy-auth-v1"

# 旧库缺少 email_hash，发布前的索引顺序问题会在这里复现。账户和历史失败记录均为合成数据。
PROBE = '''
import base64
import hashlib
import os
from pathlib import Path
import sqlite3
import sys
from contextlib import closing
from secrets import token_urlsafe

sys.path.insert(0, str(Path.cwd()))
path = Path(os.environ["TUANTUAN_DATA_DIR"]) / "auth.db"
password = token_urlsafe(24)
email = "legacy-owner@example.test"
salt = b"synthetic-salt!!"
encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")
encoded = "scrypt-nfc-v1$" + encode(salt) + "$" + encode(hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1))
with closing(sqlite3.connect(path)) as conn, conn:
    conn.executescript("""
        CREATE TABLE users (
            id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
            password_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE auth_login_attempts (
            throttle_key TEXT PRIMARY KEY, failure_count INTEGER NOT NULL DEFAULT 0,
            window_expires_at INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO auth_login_attempts (throttle_key, failure_count) VALUES ('legacy', 3);
    """)
    conn.execute("INSERT INTO users (id, email, password_hash) VALUES (7, ?, ?)", (email, encoded))

from app.workspace import auth_db_path, init_auth_db

if auth_db_path().resolve() != path.resolve():
    raise RuntimeError("Candidate auth database path is outside the test data directory")
init_auth_db()
with closing(sqlite3.connect(path)) as conn:
    index_columns = [row[2] for row in conn.execute("PRAGMA index_info(idx_auth_login_attempts_email_hash)")]
    if index_columns != ["email_hash"]:
        raise RuntimeError("Migrated throttle index is missing or points at the wrong column")
    if conn.execute("SELECT throttle_key, failure_count, email_hash FROM auth_login_attempts").fetchall() != [('legacy', 3, '')]:
        raise RuntimeError("Legacy throttle history was not preserved")
    if conn.execute("SELECT id, email, password_hash, role, status FROM users").fetchall() != [(7, email, encoded, 'admin', 'active')]:
        raise RuntimeError("Legacy account or administrator access was not preserved")
    if conn.execute("PRAGMA integrity_check").fetchall() != [('ok',)]:
        raise RuntimeError("Migrated auth database failed integrity check")

from app.auth import authenticate, current_user

user = current_user("Bearer " + authenticate(email, password, client="127.0.0.1"))
if (user.get("id"), user.get("email")) != (7, email):
    raise RuntimeError("Legacy credentials did not establish a valid session")
'''


def accept(output: Path, revision: str) -> dict:
    """验收 output 目录中的发布包，通过后写入并返回绑定该包摘要的证据。

    Args:
        output: 含有 app.tar.gz 和 release.json 的目录，即即将上传的发布产物。
        revision: 候选提交的完整 SHA。

    Returns:
        写入 acceptance.json 的证据内容。

    Raises:
        ValueError: 提交 SHA 无效，或 release.json 与 app.tar.gz 不一致。
        subprocess.CalledProcessError: 探针失败或超时，此时不会写入 acceptance.json。
    """
    if not REVISION.fullmatch(revision):
        raise ValueError("A full commit SHA is required")
    archive = output / "app.tar.gz"
    manifest = json.loads((output / "release.json").read_text())
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    size = archive.stat().st_size
    if (manifest["revision"], manifest["sha256"], manifest["bytes"]) != (revision, digest, size):
        raise ValueError("release.json does not describe app.tar.gz")
    with TemporaryDirectory(prefix="tuantuan-acceptance-") as directory:
        root = Path(directory)
        extract_bundle(archive, root / "release")
        (root / "data").mkdir()
        (root / "profile").mkdir()
        env = runtime_environment(root, {}, revision, smoke_data=root / "data")
        # 候选代码只能读写临时目录，不触碰运行器上的用户配置。
        env.update(dict.fromkeys(("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"), str(root / "profile")))
        subprocess.run([sys.executable, "-IB", "-c", PROBE], cwd=root / "release" / "backend", env=env,
                       stdin=subprocess.DEVNULL, timeout=90, check=True)
    evidence = {"format": 1, "policy": POLICY, "source": "ci-bundle", "repository": REPOSITORY,
                "revision": revision, "sha256": digest, "bytes": size, "result": "passed",
                "checked_at": datetime.now(timezone.utc).isoformat()}
    (output / "acceptance.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")
    return evidence


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="Directory holding app.tar.gz and release.json")
    parser.add_argument("--revision", required=True, help="Full candidate commit SHA")
    args = parser.parse_args()
    print(json.dumps(accept(args.output, args.revision), ensure_ascii=False))


if __name__ == "__main__":
    main()
