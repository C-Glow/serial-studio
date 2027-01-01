"""BLE GATT 桥接：通过 WebSocket 向页面提供扫描、连接、订阅与收发。

bleak 仅在函数内部惰性 import，未安装 bleak 的环境仍可正常启动串口与模拟设备服务。
协议文本帧为 JSON（scan/connect/config/close 与 devices/opened/configured/error/closed），
二进制帧直接承载 BLE 下行 Notify/Indicate 数据与上行写入数据。
"""

import asyncio
import binascii
import json
import re
import threading

from bridge import OP_BIN, OP_CLOSE, OP_PING, OP_PONG, OP_TEXT, read_frame, send_frame

NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
NUS_RX_CHAR = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
NUS_TX_CHAR = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"

BLEAK_MISSING_MSG = "bleak 未安装,执行 pip install bleak"
_BASE_UUID_SUFFIX = "-0000-1000-8000-00805f9b34fb"
_HEX_RE = re.compile(r"^[0-9a-fA-F]+$")


def norm_uuid(value: str) -> str:
    s = str(value or "").strip().strip("{}").strip()
    if s.lower().startswith("0x"):
        s = s[2:]
    if "-" in s:
        s = s.replace("-", "")
        if len(s) != 32 or not _HEX_RE.match(s):
            raise ValueError(f"非法 BLE UUID: {value!r}")
    elif len(s) == 4 and _HEX_RE.match(s):
        s = "0000" + s
    elif len(s) not in (8, 32) or not _HEX_RE.match(s):
        raise ValueError(f"非法 BLE UUID: {value!r}")
    low = s.lower()
    if len(low) == 8:
        return low + _BASE_UUID_SUFFIX
    return f"{low[0:8]}-{low[8:12]}-{low[12:16]}-{low[16:20]}-{low[20:32]}"


def _is_rx(props) -> bool:
    return bool({"notify", "indicate"} & set(props or []))


def _is_tx(props) -> bool:
    return bool({"write", "write-without-response"} & set(props or []))


def _first_match(chars, pred, preferred_uuid=None):
    if preferred_uuid:
        for ch in chars:
            if ch["uuid"].lower() == preferred_uuid.lower() and pred(ch.get("properties")):
                return ch["uuid"]
    for ch in chars:
        if pred(ch.get("properties")):
            return ch["uuid"]
    return None


def pick_endpoints(services: list) -> dict:
    empty = {"service": None, "rxChar": None, "txChar": None}
    if not services:
        return empty

    nus = next((s for s in services if str(s.get("uuid", "")).lower() == NUS_SERVICE), None)
    if nus is not None:
        chars = nus.get("chars") or []
        # 缺项只在所选服务内匹配或置 None，不跨服务拼凑非预期特征
        return {
            "service": nus["uuid"],
            "rxChar": _first_match(chars, _is_rx, NUS_RX_CHAR),
            "txChar": _first_match(chars, _is_tx, NUS_TX_CHAR),
        }

    for svc in services:
        chars = svc.get("chars") or []
        rx = _first_match(chars, _is_rx)
        tx = _first_match(chars, _is_tx)
        if rx is not None and tx is not None:
            return {"service": svc["uuid"], "rxChar": rx, "txChar": tx}

    first = services[0]
    chars = first.get("chars") or []
    return {
        "service": first["uuid"],
        "rxChar": _first_match(chars, _is_rx),
        "txChar": _first_match(chars, _is_tx),
    }


def chunk_payload(data: bytes, mtu: int) -> list:
    if not data:
        return []
    try:
        m = int(mtu)
    except (TypeError, ValueError):
        m = 23
    size = max(20, m - 3) if m >= 20 else 20
    return [data[i:i + size] for i in range(0, len(data), size)]


def normalize_scan_results(found) -> list:
    rows = []
    seen = set()
    if isinstance(found, dict):
        pairs = list(found.values())
    else:
        pairs = [(dev, None) for dev in (found or [])]

    for pair in pairs:
        dev, adv = pair if isinstance(pair, (tuple, list)) else (pair, None)
        address = str(getattr(dev, "address", "") or "")
        if not address or address in seen:
            continue
        seen.add(address)
        name = getattr(dev, "name", None) or (getattr(adv, "local_name", None) if adv is not None else None) or ""
        rssi = getattr(adv, "rssi", None) if adv is not None else None
        if rssi is None and adv is None:
            rssi = getattr(dev, "rssi", None)
        rows.append({"address": address, "name": str(name), "rssi": rssi})

    rows.sort(key=lambda d: (d["rssi"] is None, -(d["rssi"] if d["rssi"] is not None else 0)))
    return rows


def probe_ble() -> dict:
    try:
        import bleak  # noqa: F401
        return {"ok": True, "error": ""}
    except Exception:
        return {"ok": False, "error": BLEAK_MISSING_MSG}


def _safe_norm(value):
    if not value:
        return None
    try:
        return norm_uuid(value)
    except (ValueError, TypeError):
        return str(value).lower()


class BleSession:
    """单条 /ws/ble 连接：asyncio 循环线程跑 bleak，WS 读线程只投递命令。"""

    def __init__(self, sock, client_factory=None, discover_fn=None):
        self.sock = sock
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self._loop = asyncio.new_event_loop()
        self._loop_thread = None
        self._cmd_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._client = None
        self._rx_obj = None
        self._tx_obj = None
        self._service_uuid = None
        self._rx_uuid = None
        self._tx_uuid = None
        self._mtu = 23
        self._closed_sent = False
        self._client_factory = client_factory
        self._discover_fn = discover_fn

    def send_json(self, obj):
        try:
            send_frame(self.sock, self.lock, OP_TEXT, json.dumps(obj, ensure_ascii=False).encode("utf-8"))
        except OSError:
            pass

    def send_bytes(self, data):
        send_frame(self.sock, self.lock, OP_BIN, data)

    def _loop_runner(self):
        asyncio.set_event_loop(self._loop)
        self._loop.run_forever()

    def run(self):
        self._loop_thread = threading.Thread(target=self._loop_runner, daemon=True)
        self._loop_thread.start()
        try:
            while not self.stop.is_set():
                op, data = read_frame(self.sock)
                if op == OP_CLOSE:
                    break
                if op == OP_PING:
                    send_frame(self.sock, self.lock, OP_PONG, data)
                elif op == OP_BIN:
                    self._submit(self._dispatch_write(data))
                elif op == OP_TEXT:
                    try:
                        msg = json.loads(data.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    if isinstance(msg, dict):
                        self._submit(self._dispatch(msg))
        except (ConnectionError, OSError, binascii.Error):
            pass
        finally:
            self.stop.set()
            try:
                asyncio.run_coroutine_threadsafe(self._shutdown_cleanup(), self._loop).result(timeout=8)
            except Exception:
                pass
            try:
                self._loop.call_soon_threadsafe(self._loop.stop)
            except RuntimeError:
                pass
            if self._loop_thread is not None:
                self._loop_thread.join(timeout=3)
            try:
                self._loop.close()
            except Exception:
                pass
            try:
                send_frame(self.sock, self.lock, OP_CLOSE, b"")
            except OSError:
                pass

    async def _shutdown_cleanup(self):
        current = asyncio.current_task()
        pending = [t for t in asyncio.all_tasks() if t is not current and not t.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        await self._close_client(notify=False)

    def _submit(self, coro):
        try:
            asyncio.run_coroutine_threadsafe(coro, self._loop)
        except RuntimeError:
            coro.close()

    def _make_client(self, address):
        if self._client_factory is not None:
            return self._client_factory(address, disconnected_callback=self._on_disconnected)
        from bleak import BleakClient
        return BleakClient(address, disconnected_callback=self._on_disconnected)

    async def _discover(self, timeout):
        if self._discover_fn is not None:
            return await self._discover_fn(timeout)
        from bleak import BleakScanner
        try:
            return await BleakScanner.discover(timeout=timeout, return_adv=True)
        except TypeError:
            return await BleakScanner.discover(timeout=timeout)

    def _client_services_iter(self, client):
        raw = getattr(client, "services", None) or []
        return list(raw.values()) if isinstance(raw, dict) else list(raw)

    def _service_snapshot(self, client):
        out = []
        for svc in self._client_services_iter(client):
            out.append({
                "uuid": _safe_norm(getattr(svc, "uuid", "")),
                "chars": [{
                    "uuid": _safe_norm(getattr(c, "uuid", "")),
                    "properties": list(getattr(c, "properties", None) or []),
                } for c in (getattr(svc, "characteristics", None) or [])],
            })
        return out

    def _find_char(self, client, service_uuid, char_uuid, pred):
        """先按指定服务找特征，找不到再全局兜底；返回 (char_obj, uuid, svc_uuid)。"""
        if not char_uuid:
            return None, None, None
        target = char_uuid.lower()
        services = self._client_services_iter(client)
        preferred = [s for s in services if _safe_norm(getattr(s, "uuid", "")) == service_uuid]
        ordered = preferred + [s for s in services if s not in preferred]
        for svc in ordered:
            svc_uuid = _safe_norm(getattr(svc, "uuid", ""))
            for ch in (getattr(svc, "characteristics", None) or []):
                if _safe_norm(getattr(ch, "uuid", "")) == target and pred(getattr(ch, "properties", None)):
                    return ch, target, svc_uuid
        return None, None, None

    @staticmethod
    def _first_char_uuid(services, service_uuid, pred):
        for svc in services:
            if svc["uuid"] == service_uuid:
                return _first_match(svc["chars"], pred)
        return None

    async def _dispatch(self, msg):
        async with self._cmd_lock:
            cmd = msg.get("cmd")
            try:
                if cmd == "scan":
                    await self._do_scan(msg)
                elif cmd == "connect":
                    await self._do_connect(msg)
                elif cmd == "config":
                    await self._do_config(msg)
                elif cmd == "close":
                    await self._close_client(notify=True)
            except Exception as err:
                payload = {"ev": "error", "message": f"蓝牙操作失败:{err}"}
                if cmd == "config":
                    payload["cmd"] = "config"
                self.send_json(payload)

    async def _do_scan(self, msg):
        try:
            timeout = min(max(float(msg.get("timeout", 5) or 5), 1.0), 15.0)
        except (TypeError, ValueError):
            timeout = 5.0
        try:
            raw = await self._discover(timeout)
            self.send_json({"ev": "devices", "devices": normalize_scan_results(raw)})
        except ImportError:
            self.send_json({"ev": "error", "message": BLEAK_MISSING_MSG})
        except Exception as err:
            self.send_json({"ev": "error", "message": f"蓝牙扫描失败:{err}"})

    async def _do_connect(self, msg):
        await self._close_client(notify=False)
        address = str(msg.get("address") or "").strip()
        if not address:
            self.send_json({"ev": "error", "message": "蓝牙设备地址不能为空"})
            return
        self._closed_sent = False
        name = str(msg.get("name") or "")
        try:
            client = self._make_client(address)
            # 先挂到 self._client，确保连接超时或失败时 _close_client 能断开底层 GATT
            self._client = client
            await asyncio.wait_for(client.connect(), timeout=25)

            services = self._service_snapshot(client)
            picked = pick_endpoints(services)
            svc_pref = _safe_norm(msg.get("service")) if msg.get("service") else None
            service_uuid = svc_pref if svc_pref in {s["uuid"] for s in services} else picked["service"]

            rx_uuid = _safe_norm(msg.get("rxChar")) if msg.get("rxChar") else None
            rx_char, rx_uuid, _ = self._find_char(client, service_uuid, rx_uuid, _is_rx)
            if rx_char is None:
                rx_uuid = (self._first_char_uuid(services, service_uuid, _is_rx)
                           or (picked["rxChar"] if picked["rxChar"] in [
                               c["uuid"] for s in services for c in s["chars"]
                           ] else None))
                if rx_uuid:
                    rx_char, rx_uuid, _ = self._find_char(client, service_uuid, rx_uuid, _is_rx)

            tx_uuid = _safe_norm(msg.get("txChar")) if msg.get("txChar") else None
            tx_char, tx_uuid, _ = self._find_char(client, service_uuid, tx_uuid, _is_tx)
            if tx_char is None:
                tx_uuid = (self._first_char_uuid(services, service_uuid, _is_tx)
                           or (picked["txChar"] if picked["txChar"] in [
                               c["uuid"] for s in services for c in s["chars"]
                           ] else None))
                if tx_uuid:
                    tx_char, tx_uuid, _ = self._find_char(client, service_uuid, tx_uuid, _is_tx)

            if rx_char is None and tx_char is None:
                raise RuntimeError("未找到可订阅(Notify/Indicate)或可写(Write)的特征")

            if rx_char is not None:
                await client.start_notify(rx_char, self._on_notify)
            if self.stop.is_set():
                return
            self._rx_obj = rx_char
            self._rx_uuid = rx_uuid if rx_char is not None else None
            self._tx_obj = tx_char
            self._tx_uuid = tx_uuid if tx_char is not None else None
            # 以选中特征所在服务为准，找不到归属服务时回退到目标服务
            _, _, svc_from_rx = self._find_char(client, service_uuid, self._rx_uuid, _is_rx) if self._rx_uuid else (None, None, None)
            _, _, svc_from_tx = self._find_char(client, service_uuid, self._tx_uuid, _is_tx) if self._tx_uuid else (None, None, None)
            self._service_uuid = svc_from_rx or svc_from_tx or service_uuid

            try:
                mtu = int(getattr(client, "mtu_size", 23) or 23)
            except (TypeError, ValueError):
                mtu = 23
            self._mtu = mtu if mtu >= 23 else 23

            self.send_json({
                "ev": "opened",
                "label": f"{name or address} · BLE",
                "address": address,
                "name": name,
                "mtu": self._mtu,
                "service": self._service_uuid,
                "rxChar": self._rx_uuid,
                "txChar": self._tx_uuid,
                "services": services,
            })
        except Exception as err:
            await self._close_client(notify=False)
            if isinstance(err, (asyncio.TimeoutError, TimeoutError)):
                message = "连接蓝牙超时,请靠近设备后重试"
            elif isinstance(err, ImportError):
                message = BLEAK_MISSING_MSG
            else:
                message = str(err) or type(err).__name__
            self.send_json({"ev": "error", "message": message})

    async def _do_config(self, msg):
        client = self._client
        if client is None:
            self.send_json({"ev": "error", "cmd": "config", "message": "蓝牙未连接"})
            return
        service_uuid = _safe_norm(msg.get("service")) if msg.get("service") else self._service_uuid
        rx_target = _safe_norm(msg.get("rxChar")) if msg.get("rxChar") else None
        tx_target = _safe_norm(msg.get("txChar")) if msg.get("txChar") else None

        rx_char, rx_uuid, rx_svc = (None, None, None)
        tx_char, tx_uuid, tx_svc = (None, None, None)
        if rx_target:
            rx_char, rx_uuid, rx_svc = self._find_char(client, service_uuid, rx_target, _is_rx)
            if rx_char is None:
                self.send_json({"ev": "error", "cmd": "config", "message": f"接收特征不存在或不支持订阅:{rx_target}"})
                return
        if tx_target:
            tx_char, tx_uuid, tx_svc = self._find_char(client, service_uuid, tx_target, _is_tx)
            if tx_char is None:
                self.send_json({"ev": "error", "cmd": "config", "message": f"发送特征不存在或不支持写入:{tx_target}"})
                return
        if rx_char is None and tx_char is None:
            self.send_json({"ev": "error", "cmd": "config", "message": "至少选择一个接收或发送特征"})
            return

        old_rx_obj = self._rx_obj
        need_sub = rx_char is not None and (old_rx_obj is None or rx_uuid != self._rx_uuid)
        if (need_sub or rx_char is None) and old_rx_obj is not None:
            try:
                await client.stop_notify(old_rx_obj)
            except Exception:
                pass
        if need_sub:
            try:
                await client.start_notify(rx_char, self._on_notify)
            except Exception as err:
                # 新特征订阅失败时恢复旧订阅，避免界面显示已连接却收不到数据
                restored = False
                if old_rx_obj is not None:
                    try:
                        await client.start_notify(old_rx_obj, self._on_notify)
                        restored = True
                    except Exception:
                        pass
                if not restored:
                    self._rx_obj = None
                    self._rx_uuid = None
                self.send_json({"ev": "error", "cmd": "config", "message": f"订阅特征失败:{err}"})
                return

        if self.stop.is_set():
            return

        self._rx_obj = rx_char
        self._rx_uuid = rx_uuid
        self._tx_obj = tx_char
        self._tx_uuid = tx_uuid
        self._service_uuid = rx_svc or tx_svc or service_uuid
        self.send_json({
            "ev": "configured",
            "service": self._service_uuid,
            "rxChar": self._rx_uuid,
            "txChar": self._tx_uuid,
        })

    async def _dispatch_write(self, data):
        async with self._write_lock:
            await self._write(data)

    async def _write(self, data):
        client = self._client
        if client is None:
            self.send_json({"ev": "error", "message": "蓝牙未连接"})
            return
        tx = self._tx_obj
        if tx is None:
            self.send_json({"ev": "error", "message": "未选择 BLE 发送特征"})
            return
        props = list(getattr(tx, "properties", None) or [])
        response = ("write" in props and "write-without-response" not in props)
        try:
            for chunk in chunk_payload(data, self._mtu):
                await client.write_gatt_char(tx, chunk, response=response)
        except Exception as err:
            self.send_json({"ev": "error", "message": f"BLE 写入失败:{err}"})

    async def _close_client(self, notify=True):
        client, self._client = self._client, None
        old_rx, self._rx_obj = self._rx_obj, None
        self._tx_obj = None
        self._service_uuid = None
        self._rx_uuid = None
        self._tx_uuid = None
        self._mtu = 23
        if client is not None:
            if old_rx is not None:
                try:
                    await client.stop_notify(old_rx)
                except Exception:
                    pass
            try:
                await client.disconnect()
            except Exception:
                pass
        if notify:
            if not self._closed_sent:
                self._closed_sent = True
                self.send_json({"ev": "closed"})
        return True

    def _on_disconnected(self, client):
        if client is not self._client:
            return
        try:
            self._loop.call_soon_threadsafe(self._schedule_unexpected_close, client)
        except RuntimeError:
            pass

    def _schedule_unexpected_close(self, client):
        if client is not self._client or self._closed_sent:
            return
        self._loop.create_task(self._cleanup_unexpected(client))

    async def _cleanup_unexpected(self, client):
        if client is not self._client or self._closed_sent:
            return
        self._client = None
        self._rx_obj = None
        self._tx_obj = None
        self._service_uuid = None
        self._rx_uuid = None
        self._tx_uuid = None
        self._closed_sent = True
        self.send_json({"ev": "closed"})

    def _on_notify(self, sender, data):
        try:
            self.send_bytes(bytes(data))
        except OSError:
            pass
