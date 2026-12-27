"""本地串口桥接:用 pyserial 直接打开 COM 口,绕开 Web Serial 的授权模型。

Web Serial 只能看到"用户授权过"的端口,干净环境下列表必然是空的;
这个桥接把系统全部串口直接摆到下拉框里,点选即连,行为与桌面串口助手一致。

协议(单条 WebSocket,/ws):
  浏览器 -> 服务端
    文本  {"cmd":"open","port":"COM5","baudRate":115200,...}
    文本  {"cmd":"close"} / {"cmd":"signals","dtr":1,"rts":0}
    二进制 待发送的原始字节
  服务端 -> 浏览器
    文本  {"ev":"opened","label":"COM5 · 115200"} / {"ev":"error","message":...} / {"ev":"closed"}
    二进制 串口收到的字节
"""
import base64
import binascii
import hashlib
import json
import struct
import threading

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
OP_TEXT, OP_BIN, OP_CLOSE, OP_PING, OP_PONG = 0x1, 0x2, 0x8, 0x9, 0xA

PAIRITY = {"none": "N", "even": "E", "odd": "O"}


def list_ports():
    """返回系统串口;pyserial 缺失时把原因交给前端,让界面回退到 Web Serial。"""
    try:
        from serial.tools import list_ports as lp
    except ImportError:
        return {"ok": False, "error": "pyserial 未安装", "ports": []}
    ports = []
    for p in lp.comports():
        ports.append({
            "device": p.device,
            "description": p.description or p.device,
            "hwid": p.hwid or "",
        })
    ports.sort(key=lambda item: item["device"])
    return {"ok": True, "error": "", "ports": ports}


def handshake(handler):
    """完成 RFC 6455 握手;失败返回 False,由调用方回普通 400。"""
    key = handler.headers.get("Sec-WebSocket-Key")
    if not key:
        return False
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
    handler.send_response(101)
    handler.send_header("Upgrade", "websocket")
    handler.send_header("Connection", "Upgrade")
    handler.send_header("Sec-WebSocket-Accept", accept)
    handler.end_headers()
    handler.wfile.flush()
    return True


def _recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("连接已关闭")
        buf += chunk
    return buf


def read_frame(sock):
    head = _recv_exact(sock, 2)
    op = head[0] & 0x0F
    masked = head[1] & 0x80
    length = head[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", _recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(sock, 8))[0]
    mask = _recv_exact(sock, 4) if masked else b""
    data = _recv_exact(sock, length) if length else b""
    if masked:
        data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return op, data


def send_frame(sock, lock, op, data):
    length = len(data)
    head = bytearray([0x80 | op])
    if length < 126:
        head.append(length)
    elif length < 65536:
        head.append(126)
        head += struct.pack("!H", length)
    else:
        head.append(127)
        head += struct.pack("!Q", length)
    payload = bytes(head) + data
    with lock:
        sock.sendall(payload)


class Session:
    """一条 WebSocket 对应一个串口会话;读泵线程把串口数据推回浏览器。"""

    def __init__(self, sock):
        self.sock = sock
        self.lock = threading.Lock()
        self.ser = None
        self.stop = threading.Event()
        self.reader = None

    def send_json(self, obj):
        try:
            send_frame(self.sock, self.lock, OP_TEXT, json.dumps(obj).encode("utf-8"))
        except OSError:
            pass

    def send_bytes(self, data):
        send_frame(self.sock, self.lock, OP_BIN, data)

    def _pump(self):
        ser = self.ser
        while not self.stop.is_set() and ser is not None and ser.is_open:
            try:
                data = ser.read(256)
            except Exception:
                break
            if not data:
                continue
            try:
                self.send_bytes(data)
            except OSError:
                break

    def close_serial(self):
        self.stop.set()
        ser, self.ser = self.ser, None
        if ser is not None:
            try:
                ser.close()
            except Exception:
                pass

    def open(self, cfg):
        self.close_serial()
        try:
            import serial
        except ImportError:
            self.send_json({"ev": "error", "message": "pyserial 未安装,执行 pip install pyserial"})
            return
        device = cfg.get("port")
        baud = int(cfg.get("baudRate", 115200))
        try:
            ser = serial.Serial(
                port=device,
                baudrate=baud,
                bytesize=int(cfg.get("dataBits", 8)),
                parity=PAIRITY.get(cfg.get("parity", "none"), "N"),
                stopbits=1.5 if int(cfg.get("stopBits", 1)) == 15 else int(cfg.get("stopBits", 1)),
                timeout=0.02,
                write_timeout=1,
            )
        except Exception as err:  # 端口占用、设备不存在都会落在这里
            self.ser = None
            self.send_json({"ev": "error", "message": f"打开 {device} 失败:{err}"})
            return

        self.ser = ser
        self.stop.clear()
        # 不主动拉低 DTR:很多开发板把 DTR 接到 EN/RST,一开串口就复位
        self.reader = threading.Thread(target=self._pump, daemon=True)
        self.reader.start()
        self.send_json({"ev": "opened", "label": f"{device} · {baud}"})

    def handle_text(self, data):
        try:
            msg = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return
        cmd = msg.get("cmd")
        if cmd == "open":
            self.open(msg)
        elif cmd == "close":
            self.close_serial()
            self.send_json({"ev": "closed"})
        elif cmd == "signals" and self.ser is not None:
            try:
                if "dtr" in msg:
                    self.ser.dtr = bool(msg["dtr"])
                if "rts" in msg:
                    self.ser.rts = bool(msg["rts"])
            except Exception:
                pass

    def run(self):
        try:
            while not self.stop.is_set():
                op, data = read_frame(self.sock)
                if op == OP_CLOSE:
                    break
                if op == OP_PING:
                    send_frame(self.sock, self.lock, OP_PONG, data)
                elif op == OP_BIN:
                    if self.ser is not None:
                        try:
                            self.ser.write(data)
                        except Exception as err:
                            self.send_json({"ev": "error", "message": f"写入失败:{err}"})
                elif op == OP_TEXT:
                    self.handle_text(data)
        except (ConnectionError, OSError, binascii.Error):
            pass
        finally:
            self.close_serial()
            try:
                send_frame(self.sock, self.lock, OP_CLOSE, b"")
            except OSError:
                pass
