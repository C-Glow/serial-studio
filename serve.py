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
import ble_bridge

HOST = "127.0.0.1"
DEFAULT_PORT = 8787
ROOT = os.path.dirname(os.path.abspath(__file__))
# PyInstaller 冻结后静态资源位于 _MEIPASS，而配置必须写到可持久保存的位置
STATIC_ROOT = sys._MEIPASS if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS") else ROOT


def default_config_file():
    if os.environ.get("SERIAL_STUDIO_CONFIG"):
        return os.environ["SERIAL_STUDIO_CONFIG"]
    if getattr(sys, "frozen", False):
        # 未传环境变量单独运行冻结后端时，也写到用户目录而非安装目录（可能无写权限）
        base = os.environ.get("APPDATA") if os.name == "nt" else None
        base = base or os.path.join(os.path.expanduser("~"), ".config")
        return os.path.join(base, "Serial Studio", "config.json")
    return os.path.join(ROOT, "config.json")


CONFIG_FILE = default_config_file()
MAX_CONFIG_BYTES = 64 * 1024
MAX_CONFIG_DEPTH = 16
CONFIG_LOCK = threading.Lock()


def read_config():
    """读取用户配置文件；文件不存在视为空配置，内容损坏时明确报错而不是覆盖。"""
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise ValueError(f"配置文件读取失败: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("配置文件根节点必须是 JSON 对象")
    return data


def reject_json_constant(value):
    raise ValueError(f"不支持的 JSON 常量: {value}")


def serialize_config(data):
    """先在内存中严格序列化，保证落盘的始终是标准 UTF-8 JSON。"""
    try:
        text = json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
        payload = text.encode("utf-8")
    except (TypeError, ValueError, RecursionError, UnicodeError) as exc:
        raise ValueError("配置包含无法保存的值（非有限数值、无效字符或嵌套过深）") from exc
    if len(payload) > MAX_CONFIG_BYTES:
        raise ValueError("配置格式化后超过 64 KB")
    return payload


def validate_config_depth(data):
    """用显式栈限制嵌套，避免深层结构在序列化时耗尽递归栈或放大成超大文件。"""
    stack = [(data, 1)]
    while stack:
        node, depth = stack.pop()
        if not isinstance(node, (dict, list)):
            continue
        if depth > MAX_CONFIG_DEPTH:
            raise ValueError(f"配置嵌套不能超过 {MAX_CONFIG_DEPTH} 层")
        children = node.values() if isinstance(node, dict) else node
        stack.extend((child, depth + 1) for child in children)


def write_config(payload):
    """先写临时文件再替换，避免并发保存或进程中断留下半个 JSON。"""
    # 每个进程/线程独立临时名，多实例共用目录时也不会互相截断
    tmp = f"{CONFIG_FILE}.{os.getpid()}.{threading.get_ident()}.tmp"
    with CONFIG_LOCK:
        try:
            os.makedirs(os.path.dirname(os.path.abspath(CONFIG_FILE)), exist_ok=True)
            with open(tmp, "wb") as f:
                f.write(payload)
            os.replace(tmp, CONFIG_FILE)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise


class Handler(http.server.SimpleHTTPRequestHandler):
    # WebSocket 的 101 必须是 HTTP/1.1,否则 Chrome 直接拒绝升级
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC_ROOT, **kwargs)

    def end_headers(self):
        # 开发期禁用缓存,避免改完代码看不到效果
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        route = self.path.split("?")[0]
        if route == "/api/ports":
            self.send_json(200, bridge.list_ports())
            return
        if route == "/api/ble":
            self.send_json(200, ble_bridge.probe_ble())
            return
        if route == "/api/config":
            try:
                self.send_json(200, read_config())
            except ValueError as exc:
                self.send_json(500, {"ok": False, "error": str(exc)})
            return
        if route == "/ws":
            if not bridge.handshake(self):
                self.send_error(400, "WebSocket handshake required")
                return
            # 连接交给会话线程独占,读泵与写入都在这一条 socket 上完成
            self.close_connection = True
            bridge.Session(self.connection).run()
            return
        if route == "/ws/ble":
            if not bridge.handshake(self):
                self.send_error(400, "WebSocket handshake required")
                return
            self.close_connection = True
            ble_bridge.BleSession(self.connection).run()
            return
        super().do_GET()

    def do_POST(self):
        if self.path.split("?")[0] != "/api/config":
            self.close_connection = True
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        # 仅接受 JSON,跨站表单(text/plain)无法触发简单请求写入
        ctype = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if ctype != "application/json":
            self.close_connection = True
            self.send_json(415, {"ok": False, "error": "Content-Type 必须是 application/json"})
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_CONFIG_BYTES:
            self.close_connection = True
            self.send_json(400, {"ok": False, "error": "请求体为空或超过 64 KB"})
            return
        try:
            text = self.rfile.read(length).decode("utf-8")
            data = json.loads(text, parse_constant=reject_json_constant)
        except (UnicodeDecodeError, ValueError, RecursionError):
            self.send_json(400, {"ok": False, "error": "配置必须是合法的 UTF-8 JSON"})
            return
        if not isinstance(data, dict):
            self.send_json(400, {"ok": False, "error": "配置根节点必须是 JSON 对象"})
            return
        try:
            validate_config_depth(data)
            payload = serialize_config(data)
        except ValueError as exc:
            self.send_json(400, {"ok": False, "error": str(exc)})
            return
        try:
            write_config(payload)
        except OSError as exc:
            self.send_json(500, {"ok": False, "error": f"配置写入失败: {exc}"})
            return
        self.send_json(200, {"ok": True})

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
            if args.port != 0:
                port += 1
    else:
        print("没有可用端口,请用 --port 指定。")
        return 1

    # 传入 --port 0 时由系统分配空闲端口，需从 socket 读取实际端口
    port = httpd.server_address[1]
    url = f"http://{HOST}:{port}/"
    info = bridge.list_ports()
    if info["ok"]:
        print(f"本地桥接:已启用,系统串口 {len(info['ports'])} 个 ({', '.join(p['device'] for p in info['ports']) or '无'})")
    else:
        print(f"本地桥接:未启用({info['error']}),将退回 Web Serial;执行 pip install pyserial 可列出全部串口")
    ble_info = ble_bridge.probe_ble()
    if ble_info["ok"]:
        print("蓝牙(BLE)桥接:已启用 (bleak)")
    else:
        print(f"蓝牙(BLE)桥接:未启用({ble_info['error']})")
    print(f"Serial Studio 已启动: {url}", flush=True)
    print("按 Ctrl+C 停止。", flush=True)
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
