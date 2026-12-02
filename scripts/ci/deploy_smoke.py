#!/usr/bin/env python3
"""Compose deployment smoke for GitHub Actions.

Runs against the stack started by `.github/workflows/deploy-smoke.yml`:
health -> nginx -t -> admin -> model activation -> recognition -> 413 checks.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE_URL = os.environ.get("BASE_URL", "http://127.0.0.1:8088")
EXPECTED_MODEL = os.environ.get("EXPECTED_MODEL", "w4-task-8-a1")
EXTERNAL_ID = os.environ.get("EXTERNAL_ID", "mnist-cnn-w1")
SAMPLE_IMAGE = ROOT / "docs/evidence/w2/2026-11-03/browser-canvas.png"
ADMIN_USER = os.environ.get("ADMIN_USER", "ciadmin")


def load_env() -> None:
    env_file = ROOT / ".env"
    if not env_file.exists():
        raise RuntimeError(".env 不存在；workflow 的 Prepare env 步骤未执行？")
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key, value)


def run(cmd: list[str], *, capture: bool = False, check: bool = True, quiet: bool = False):
    if not quiet:
        print("+", " ".join(cmd), flush=True)
    return subprocess.run(cmd, cwd=ROOT, text=True, capture_output=capture, check=check)


def http(method: str, path: str, data: bytes | None = None, headers: dict[str, str] | None = None):
    request = urllib.request.Request(BASE_URL + path, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=180) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def json_req(method: str, path: str, payload: dict | None = None, token: str | None = None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers: dict[str, str] = {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    status, raw = http(method, path, data, headers)
    try:
        body = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        body = {}
    return status, body, raw


def wait_http(path: str, name: str, attempts: int = 60) -> None:
    last = 0
    for _ in range(attempts):
        try:
            last, _ = http("GET", path)
        except Exception:
            last = 0
        if last == 200:
            print(f"[ok] {name} ready", flush=True)
            return
        time.sleep(5)
    raise RuntimeError(f"{name} 未就绪（{path}，最后状态 {last}）")


def wait_model(attempts: int = 30) -> None:
    probe = (
        "import urllib.request; "
        "urllib.request.urlopen('http://127.0.0.1:5001/api/v1/health', timeout=5)"
    )
    for _ in range(attempts):
        result = run(
            ["docker", "compose", "exec", "-T", "model-service", "python", "-c", probe],
            capture=True,
            check=False,
            quiet=True,
        )
        if result.returncode == 0:
            print("[ok] model-service ready", flush=True)
            return
        time.sleep(5)
    raise RuntimeError("model-service 未就绪")


def dump_logs() -> None:
    result = subprocess.run(
        ["docker", "compose", "logs", "--no-color", "--tail=200"],
        cwd=ROOT,
        text=True,
        capture_output=True,
    )
    print("\n===== docker compose logs (tail 200) =====", flush=True)
    print(result.stdout[-20000:], flush=True)
    if result.stderr:
        print(result.stderr[-2000:], flush=True)


def fail(message: str, body: bytes = b"") -> None:
    print(f"\n[FAIL] {message}", flush=True)
    if body:
        print(body[:2000].decode("utf-8", "replace"), flush=True)
    raise RuntimeError(message)


def multipart_recognition(image: Path) -> tuple[bytes, str]:
    boundary = "----hdr" + uuid.uuid4().hex
    head = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="image"; filename="sample.png"\r\n'
        "Content-Type: image/png\r\n\r\n"
    ).encode("utf-8")
    tail = (
        f"\r\n--{boundary}\r\n"
        'Content-Disposition: form-data; name="source"\r\n\r\n'
        "WEB\r\n"
        f"--{boundary}--\r\n"
    ).encode("utf-8")
    return head + image.read_bytes() + tail, boundary


def main() -> None:
    load_env()
    root_password = os.environ.get("MYSQL_ROOT_PASSWORD")
    database = os.environ.get("MYSQL_DATABASE", "hdr_w2")
    admin_password = os.environ.get("ADMIN_PASS")
    if not root_password or not admin_password:
        raise RuntimeError("缺少 MYSQL_ROOT_PASSWORD 或 ADMIN_PASS")

    print("=== 1. health ===", flush=True)
    wait_http("/api/health", "backend /api/health")
    wait_model()

    print("\n=== 2. nginx -t ===", flush=True)
    result = run(["docker", "compose", "exec", "-T", "frontend", "nginx", "-t"], capture=True)
    print(result.stderr.strip(), flush=True)

    print("\n=== 3. admin bootstrap (register + SQL promote) ===", flush=True)
    status, body, raw = json_req(
        "POST", "/api/v2/auth/register", {"username": ADMIN_USER, "password": admin_password}
    )
    if status not in (201, 409):
        fail(f"register {ADMIN_USER} -> {status}", raw)
    sql = f"UPDATE t_user SET platform_role='SUPER_ADMIN' WHERE username='{ADMIN_USER}';"
    run(
        [
            "docker", "compose", "exec", "-T", "mysql", "mysql",
            "-uroot", f"-p{root_password}", database, "-e", sql,
        ],
        quiet=True,
    )
    status, body, raw = json_req(
        "POST", "/api/v2/auth/login", {"username": ADMIN_USER, "password": admin_password}
    )
    if status != 200:
        fail(f"login {ADMIN_USER} -> {status}", raw)
    token = (body.get("data") or {}).get("token")
    workspace = (body.get("data") or {}).get("defaultWorkspaceId")
    if not token or workspace is None:
        fail("login response missing token/defaultWorkspaceId", raw)
    print(f"[ok] admin login, workspace={workspace}", flush=True)

    print("\n=== 4. model reload/register/activate ===", flush=True)
    model_id = None
    for label, path, payload in (
        ("reload", "/api/v2/admin/models/registry/reload", None),
        ("register", "/api/v2/admin/models/register", {"externalId": EXTERNAL_ID, "version": EXPECTED_MODEL}),
    ):
        status, body, raw = json_req("POST", path, payload, token=token)
        if status != 200:
            fail(f"model {label} -> {status}", raw)
        if label == "register":
            model_id = (body.get("data") or {}).get("id")
    status, body, raw = json_req("GET", "/api/v2/admin/models", token=token)
    if status != 200:
        fail(f"list models -> {status}", raw)
    if not model_id:
        rows = body.get("data") or []
        model_id = next((row.get("id") for row in rows if row.get("version") == EXPECTED_MODEL), None)
    if model_id is None:
        fail("registered model id not found")
    status, body, raw = json_req("POST", f"/api/v2/admin/models/{model_id}/activate", token=token)
    if status != 200:
        fail(f"activate model {model_id} -> {status}", raw)
    print(f"[ok] model {EXPECTED_MODEL} active (id={model_id})", flush=True)

    print("\n=== 5. recognition ===", flush=True)
    data, boundary = multipart_recognition(SAMPLE_IMAGE)
    status, raw = http(
        "POST",
        f"/api/v2/workspaces/{workspace}/recognitions",
        data,
        {
            "Authorization": "Bearer " + token,
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Idempotency-Key": str(uuid.uuid4()),
        },
    )
    if status != 200:
        fail(f"recognition -> {status}", raw)
    result = json.loads(raw)
    version = (result.get("data") or {}).get("modelVersion")
    if version != EXPECTED_MODEL:
        fail(f"modelVersion={version}, expected {EXPECTED_MODEL}", raw)
    print(f"[ok] recognition modelVersion={version}", flush=True)

    print("\n=== 6. upload limits ===", flush=True)
    big = b"\0" * (20 * 1024 * 1024)
    auth = {"Authorization": "Bearer " + token}
    status, raw = http(
        "POST",
        f"/api/v2/workspaces/{workspace}/datasets/import-wizard/upload",
        big,
        {**auth, "Content-Type": "application/octet-stream"},
    )
    print(f"import upload 20MB -> {status}", flush=True)
    if status == 413:
        fail("20MB import upload was rejected by nginx (413)", raw)
    if status == 0:
        fail("20MB import upload got no HTTP response", raw)

    control, _ = http(
        "POST",
        f"/api/v2/workspaces/{workspace}/datasets/1/versions",
        big,
        {**auth, "Content-Type": "application/octet-stream"},
    )
    print(f"control path 20MB -> {control}", flush=True)
    if control != 413:
        fail(f"global 6m limit not enforced on control path (got {control})")
    print("[ok] import path accepts 20MB; control path still 413", flush=True)

    print("\n=== 7. nginx SSE/streaming directives ===", flush=True)
    dump = run(["docker", "compose", "exec", "-T", "frontend", "nginx", "-T"], capture=True).stdout
    marker = "location = /api/v2/admin/training/tasks/events"
    index = dump.find(marker)
    if index < 0:
        fail("SSE location not found in nginx -T")
    if "proxy_buffering off" not in dump[index:index + 1500]:
        fail("SSE location missing proxy_buffering off")
    if "proxy_request_buffering off" not in dump:
        fail("import location missing proxy_request_buffering off")
    print("[ok] SSE buffering off and request buffering off present", flush=True)

    print("\nSMOKE OK", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - CI needs one diagnostic path
        print(f"\n[ERROR] {exc}", flush=True)
        dump_logs()
        sys.exit(1)
