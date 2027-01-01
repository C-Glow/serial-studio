"""Serial Studio WebView2 桌面入口。

在本进程内启动本地 HTTP 服务（复用 serve.py 的串口 / 蓝牙桥与配置接口），
再用系统自带 WebView2 打开原生窗口，无需随包分发 Chromium。
"""
import ctypes
import os
import sys
import threading
from pathlib import Path

# --noconsole 冻结后标准输出句柄为 None，避免第三方库 print/logging 报错
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")


def user_data_dir() -> Path:
    if os.name == "nt":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "Serial Studio"


# 须在 import serve 之前指定配置文件路径（serve 在导入时计算 CONFIG_FILE）
os.environ.setdefault("SERIAL_STUDIO_CONFIG", str(user_data_dir() / "config.json"))

import webview  # noqa: E402

import serve  # noqa: E402


class _DesktopServer(serve.Server):
    # 固定端口段便于 localStorage 跨重启保持同源；关闭 SO_REUSEADDR 以准确避开占用
    allow_reuse_address = False


def _bind_server() -> serve.Server:
    for port in range(18753, 18763):
        try:
            return _DesktopServer((serve.HOST, port), serve.Handler)
        except OSError:
            continue
    return _DesktopServer((serve.HOST, 0), serve.Handler)


def main() -> int:
    httpd = _bind_server()
    port = httpd.server_address[1]
    url = f"http://{serve.HOST}:{port}/"
    server_thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
    server_thread.start()

    data_dir = user_data_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    icon_file = os.path.join(serve.STATIC_ROOT, "icon.ico")

    try:
        webview.create_window(
            title="Serial Studio",
            url=url,
            width=1440,
            height=900,
            min_size=(960, 640),
            background_color="#f2f5f9",
            text_select=True,
        )
        # private_mode=False 让 localStorage（含未同步配置兜底）跨重启持久化
        webview.start(
            private_mode=False,
            storage_path=str(data_dir / "webview2"),
            icon=icon_file if os.path.isfile(icon_file) else None,
            debug=os.environ.get("SERIAL_STUDIO_DEBUG") == "1",
        )
        return 0
    except Exception as exc:
        if os.name == "nt":
            ctypes.windll.user32.MessageBoxW(
                None,
                f"WebView2 窗口启动失败：\n{exc}\n\n请确认已安装 Microsoft WebView2 Runtime（Windows 10/11 通常已自带）。",
                "Serial Studio 启动失败",
                0x10,
            )
        return 1
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
