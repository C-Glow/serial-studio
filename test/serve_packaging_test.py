"""验证 serve.py 在桌面打包场景下的端口分配与外部配置路径行为。"""
import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))
import serve  # noqa: E402


class ServePackagingTest(unittest.TestCase):
    def test_frozen_default_config_in_user_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"APPDATA": tmp}, clear=False):
                os.environ.pop("SERIAL_STUDIO_CONFIG", None)
                with mock.patch.object(sys, "frozen", True, create=True):
                    cfg = Path(serve.default_config_file())
            self.assertEqual(cfg, Path(tmp) / "Serial Studio" / "config.json")


    def test_port_zero_and_external_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "user-data" / "nested" / "config.json"
            env = dict(os.environ, SERIAL_STUDIO_CONFIG=str(config_path), PYTHONUNBUFFERED="1")
            proc = subprocess.Popen(
                [sys.executable, str(PROJECT_ROOT / "serve.py"), "--no-browser", "--port", "0"],
                cwd=str(PROJECT_ROOT),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
            )
            try:
                lines = queue.Queue()
                threading.Thread(
                    target=lambda: [lines.put(l) for l in proc.stdout], daemon=True
                ).start()
                base_url = None
                deadline = time.time() + 15
                while time.time() < deadline:
                    try:
                        line = lines.get(timeout=max(0.05, deadline - time.time()))
                    except queue.Empty:
                        break
                    match = re.search(r"Serial Studio 已启动: (http://127\.0\.0\.1:\d+/)", line)
                    if match:
                        base_url = match.group(1)
                        break
                if base_url is None and proc.poll() is not None:
                    self.fail(f"serve.py 提前退出，退出码 {proc.returncode}")
                self.assertIsNotNone(base_url, "未在超时内收到启动 URL")
                self.assertNotEqual(base_url, "http://127.0.0.1:0/")

                with urllib.request.urlopen(base_url, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn(b"<html", resp.read().lower())
                with urllib.request.urlopen(base_url + "styles.css", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)

                payload = json.dumps({"theme": "ocean", "uiScale": 110}).encode("utf-8")
                req = urllib.request.Request(
                    base_url + "api/config",
                    data=payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    self.assertEqual(json.loads(resp.read())["ok"], True)
                self.assertTrue(config_path.is_file(), "配置未写入 SERIAL_STUDIO_CONFIG 指定路径")
                self.assertEqual(json.loads(config_path.read_text(encoding="utf-8"))["theme"], "ocean")

                with urllib.request.urlopen(base_url + "api/config", timeout=5) as resp:
                    self.assertEqual(json.loads(resp.read())["uiScale"], 110)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()


if __name__ == "__main__":
    unittest.main()
