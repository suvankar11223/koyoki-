"""Self-contained Playwright E2E runner: boots FastAPI (MOCK_MODE=true) + Next.js, runs Playwright, tears down."""
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def wait_for_url(url: str, timeout_s: int = 30) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.25)
    return False


def main():
    api_env = os.environ.copy()
    api_env["MOCK_MODE"] = "true"
    api_proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8000"],
        cwd=str(ROOT / "backend"),
        env=api_env,
    )

    web_env = os.environ.copy()
    web_env["NEXT_PUBLIC_API_URL"] = "http://127.0.0.1:8000/api/v1"
    web_proc = subprocess.Popen(
        ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3000"],
        cwd=str(ROOT),
        env=web_env,
    )

    try:
        if not wait_for_url("http://127.0.0.1:8000/health", 30):
            raise RuntimeError("FastAPI backend failed to become healthy")
        if not wait_for_url("http://127.0.0.1:3000/", 30):
            raise RuntimeError("Next.js server failed to start")

        pw_env = os.environ.copy()
        pw_env["E2E_BASE_URL"] = "http://127.0.0.1:3000"
        pw_env["E2E_API_URL"] = "http://127.0.0.1:8000/api/v1"
        res = subprocess.run(
            ["node", "node_modules/@playwright/test/cli.js", "test", *sys.argv[1:]],
            cwd=str(ROOT),
            env=pw_env,
        )
        sys.exit(res.returncode)
    finally:
        for p in (web_proc, api_proc):
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass


if __name__ == "__main__":
    main()
