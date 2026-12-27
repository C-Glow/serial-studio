#!/usr/bin/env python3
"""Serial Studio 本地静态服务器。

Web Serial 只在安全上下文可用,file:// 打开既无法加载 ES 模块,
也无法申请串口权限,因此必须通过 http://127.0.0.1 访问。
"""
import argparse
import http.server
import json
import os
import socketserver
import sys
import threading
import webbrowser

import bridge

HOST = "127.0.0.1"
DEFAULT_PORT = 8787
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    # WebSocket 的 101 必须是 HTTP/1.1,否则 Chrome 直接拒绝升级
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # 开发期禁用缓存,避免改完代码看不到效果
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def do_GET(self):
        if self.path.startswith("/api/ports"):
            body = json.dumps(bridge.list_ports(), ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.split("?")[0] == "/ws":
            if not bridge.handshake(self):
                self.send_error(400, "WebSocket handshake required")
                return
            # 连接交给会话线程独占,读泵与写入都在这一条 socket 上完成
            self.close_connection = True
            bridge.Session(self.connection).run()
            return
        super().do_GET()

    def log_message(self, fmt, *args):  # 保持终端干净
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> int:
    parser = argparse.ArgumentParser(description="Serial Studio 本地服务器")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    args = parser.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass

    port = args.port
    for _ in range(20):
        try:
            httpd = Server((HOST, port), Handler)
            break
        except OSError:
            port += 1
    else:
        print("没有可用端口,请用 --port 指定。")
        return 1

    url = f"http://{HOST}:{port}/"
    info = bridge.list_ports()
    if info["ok"]:
        print(f"本地桥接:已启用,系统串口 {len(info['ports'])} 个 ({', '.join(p['device'] for p in info['ports']) or '无'})")
    else:
        print(f"本地桥接:未启用({info['error']}),将退回 Web Serial;执行 pip install pyserial 可列出全部串口")
    print(f"Serial Studio 已启动: {url}")
    print("按 Ctrl+C 停止。")
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    try:
        with httpd:
            httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
