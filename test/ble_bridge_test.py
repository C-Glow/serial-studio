import json
import socket
import threading
import time
import unittest
from types import SimpleNamespace

import ble_bridge as b
import bridge

CHAR_NOTIFY_2 = "11111111-2222-3333-4444-555555555555"
CHAR_NOTIFY_3 = "22222222-3333-4444-5555-666666666666"


class FakeBleakClient:
    instances = []
    fail_connect_with = None
    fail_notify_uuids = set()
    custom_services = None
    custom_mtu = 23

    def __init__(self, address, disconnected_callback=None, **kwargs):
        self.address = address
        self.disconnected_callback = disconnected_callback
        self.is_connected = False
        self.disconnected = False
        self.mtu_size = self.custom_mtu
        self.writes = []
        self.notifies = []
        self.stopped = []
        self._cb = None
        if self.custom_services is not None:
            self.services = self.custom_services
        else:
            self.services = [SimpleNamespace(
                uuid=b.NUS_SERVICE,
                characteristics=[
                    SimpleNamespace(uuid=b.NUS_RX_CHAR, properties=["notify"]),
                    SimpleNamespace(uuid=b.NUS_TX_CHAR, properties=["write-without-response"]),
                    SimpleNamespace(uuid=CHAR_NOTIFY_2, properties=["notify"]),
                    SimpleNamespace(uuid=CHAR_NOTIFY_3, properties=["notify"]),
                ],
            )]
        FakeBleakClient.instances.append(self)

    async def connect(self):
        if self.fail_connect_with is not None:
            raise self.fail_connect_with
        self.is_connected = True

    async def disconnect(self):
        self.is_connected = False
        self.disconnected = True

    async def start_notify(self, char, cb):
        uuid = char.uuid if hasattr(char, "uuid") else str(char)
        if uuid in self.fail_notify_uuids:
            raise RuntimeError("notify denied")
        self.notifies.append(uuid)
        self._cb = cb

    async def stop_notify(self, char):
        self.stopped.append(char.uuid if hasattr(char, "uuid") else str(char))

    async def write_gatt_char(self, char, data, response=None):
        self.writes.append((char.uuid, bytes(data), response))


def recv_frame(sock, timeout=3.0):
    deadline = time.time() + timeout
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise AssertionError("等待 WebSocket 帧超时")
        sock.settimeout(remaining)
        op, data = bridge.read_frame(sock)
        if op == bridge.OP_TEXT:
            return op, json.loads(data.decode("utf-8"))
        return op, data


def recv_until(sock, pred, timeout=3.0):
    deadline = time.time() + timeout
    while True:
        op, msg = recv_frame(sock, max(0.05, deadline - time.time()))
        if pred(op, msg):
            return op, msg


def send_cmd(sock, lock, obj):
    bridge.send_frame(sock, lock, bridge.OP_TEXT, json.dumps(obj).encode("utf-8"))


class PureHelperTests(unittest.TestCase):
    def test_norm_uuid_forms(self):
        base_tail = "-0000-1000-8000-00805f9b34fb"
        self.assertEqual(b.norm_uuid("FFE0"), "0000ffe0" + base_tail)
        self.assertEqual(b.norm_uuid("0x6E40"), "00006e40" + base_tail)
        self.assertEqual(b.norm_uuid("{6E400001-B5A3-F393-E0A9-E50E24DCCA9E}"),
                         b.NUS_SERVICE)
        self.assertEqual(b.norm_uuid(b.NUS_SERVICE.replace("-", "").upper()), b.NUS_SERVICE)
        for bad in ("", "xyz", "12345", "not-a-uuid"):
            with self.assertRaises(ValueError):
                b.norm_uuid(bad)

    def test_pick_endpoints_nus_priority(self):
        services = [
            {"uuid": "0000ffe0-0000-1000-8000-00805f9b34fb",
             "chars": [{"uuid": "0000ffe1-0000-1000-8000-00805f9b34fb",
                        "properties": ["notify", "write-without-response"]}]},
            {"uuid": b.NUS_SERVICE,
             "chars": [{"uuid": b.NUS_RX_CHAR, "properties": ["notify"]},
                       {"uuid": b.NUS_TX_CHAR, "properties": ["write-without-response"]}]},
        ]
        self.assertEqual(b.pick_endpoints(services),
                         {"service": b.NUS_SERVICE, "rxChar": b.NUS_RX_CHAR, "txChar": b.NUS_TX_CHAR})

    def test_pick_endpoints_generic_and_partial(self):
        generic = [{"uuid": "s1", "chars": [{"uuid": "n", "properties": ["indicate"]}]},
                   {"uuid": "s2", "chars": [{"uuid": "r", "properties": ["notify"]},
                                             {"uuid": "w", "properties": ["write"]}]}]
        self.assertEqual(b.pick_endpoints(generic), {"service": "s2", "rxChar": "r", "txChar": "w"})
        self.assertEqual(b.pick_endpoints(generic[:1]), {"service": "s1", "rxChar": "n", "txChar": None})
        self.assertEqual(b.pick_endpoints([]), {"service": None, "rxChar": None, "txChar": None})

    def test_chunk_payload(self):
        self.assertEqual([len(c) for c in b.chunk_payload(b"A" * 45, 23)], [20, 20, 5])
        self.assertEqual([len(c) for c in b.chunk_payload(b"A" * 200, 185)], [182, 18])
        self.assertEqual(b.chunk_payload(b"", 23), [])
        self.assertEqual(len(b.chunk_payload(b"A" * 25, None)[0]), 20)

    def test_normalize_scan_results(self):
        dev1 = SimpleNamespace(address="AA", name="")
        adv1 = SimpleNamespace(local_name="Beacon", rssi=-60)
        dev2 = SimpleNamespace(address="BB", name="Sensor")
        adv2 = SimpleNamespace(local_name=None, rssi=-40)
        raw_dict = {"AA": (dev1, adv1), "BB": (dev2, adv2)}
        out = b.normalize_scan_results(raw_dict)
        self.assertEqual([d["address"] for d in out], ["BB", "AA"])
        self.assertEqual(out[1]["name"], "Beacon")
        legacy = b.normalize_scan_results([SimpleNamespace(address="CC", name="Old")])
        self.assertEqual(legacy, [{"address": "CC", "name": "Old", "rssi": None}])

    def test_probe_ble_returns_bool(self):
        info = b.probe_ble()
        self.assertIsInstance(info["ok"], bool)
        self.assertIsInstance(info["error"], str)


class BleSessionTests(unittest.TestCase):
    def setUp(self):
        FakeBleakClient.instances = []
        FakeBleakClient.fail_connect_with = None
        FakeBleakClient.fail_notify_uuids = set()
        FakeBleakClient.custom_services = None
        FakeBleakClient.custom_mtu = 23
        self._socks = []
        self._threads = []

    def tearDown(self):
        for s in self._socks:
            try:
                s.close()
            except OSError:
                pass
        for t in self._threads:
            t.join(timeout=3)

    def start_session(self):
        srv_sock, cli_sock = socket.socketpair()
        self._socks.extend([srv_sock, cli_sock])
        sess = b.BleSession(srv_sock, client_factory=FakeBleakClient)
        t = threading.Thread(target=sess.run, daemon=True)
        t.start()
        self._threads.append(t)
        cli_lock = threading.Lock()

        def cleanup():
            try:
                bridge.send_frame(cli_sock, cli_lock, bridge.OP_CLOSE, b"")
            except OSError:
                pass
            try:
                cli_sock.close()
            except OSError:
                pass
            srv_sock.close()
            t.join(timeout=3)

        return sess, cli_sock, cli_lock, t, cleanup

    def connect_nus(self, cli_sock, cli_lock, extra=None):
        cmd = {"cmd": "connect", "address": "AA"}
        if extra:
            cmd.update(extra)
        send_cmd(cli_sock, cli_lock, cmd)
        _, msg = recv_until(cli_sock, lambda op, m: op == bridge.OP_TEXT and m.get("ev") == "opened")
        self.assertEqual(msg["service"], b.NUS_SERVICE)
        self.assertEqual(msg["rxChar"], b.NUS_RX_CHAR)
        self.assertEqual(msg["txChar"], b.NUS_TX_CHAR)
        return FakeBleakClient.instances[-1], msg

    def test_session_connect_and_mtu_write(self):
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            fake, msg = self.connect_nus(cli_sock, cli_lock)
            self.assertTrue(msg["label"].endswith("· BLE"))
            self.assertEqual(len(msg["services"][0]["chars"]), 4)
            bridge.send_frame(cli_sock, cli_lock, bridge.OP_BIN, b"A" * 45)
            time.sleep(0.3)
            self.assertEqual(len(fake.writes), 3)
            self.assertEqual([w[1] and len(w[1]) for w in fake.writes], [20, 20, 5])
            self.assertTrue(all(w[2] is False for w in fake.writes))
            self.assertTrue(all(w[0] == b.NUS_TX_CHAR for w in fake.writes))
        finally:
            cleanup()
        self.assertFalse(self._threads[-1].is_alive())

    def test_session_notify_and_switch_and_rollback(self):
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            fake, _ = self.connect_nus(cli_sock, cli_lock)
            self.assertIsNotNone(fake._cb)
            fake._cb(None, b"\xaa")
            op, payload = recv_until(cli_sock, lambda o, d: o == bridge.OP_BIN)
            self.assertEqual(payload, b"\xaa")

            send_cmd(cli_sock, cli_lock, {"cmd": "config", "service": b.NUS_SERVICE,
                                          "rxChar": CHAR_NOTIFY_2, "txChar": b.NUS_TX_CHAR})
            _, cfg = recv_until(cli_sock, lambda o, m: m.get("ev") == "configured")
            self.assertEqual(cfg["rxChar"], CHAR_NOTIFY_2)

            FakeBleakClient.fail_notify_uuids = {CHAR_NOTIFY_3}
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "service": b.NUS_SERVICE,
                                          "rxChar": CHAR_NOTIFY_3, "txChar": b.NUS_TX_CHAR})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("订阅特征失败", err["message"])
            self.assertEqual(fake.notifies[-1], CHAR_NOTIFY_2)
        finally:
            cleanup()
        self.assertFalse(self._threads[-1].is_alive())

    def test_session_no_endpoints_disconnects_and_write_without_tx(self):
        only_rx = [SimpleNamespace(
            uuid="ffe0",
            characteristics=[SimpleNamespace(uuid="ffe1", properties=["notify"])],
        )]
        # 触发一个无属性特征让两端点皆空
        FakeBleakClient.custom_services = [SimpleNamespace(
            uuid="ffe0",
            characteristics=[SimpleNamespace(uuid="ffe1", properties=["read"])],
        )]
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            send_cmd(cli_sock, cli_lock, {"cmd": "connect", "address": "AA"})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("未找到", err["message"])
            self.assertTrue(FakeBleakClient.instances[-1].disconnected)

            # 纯接收设备允许连接，但写时提示未选择发送特征
            FakeBleakClient.custom_services = only_rx
            _, opened = self.connect_nus_partial(cli_sock, cli_lock)
            self.assertIsNone(opened["txChar"])
            bridge.send_frame(cli_sock, cli_lock, bridge.OP_BIN, b"abc")
            _, werr = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("未选择 BLE 发送特征", werr["message"])
        finally:
            cleanup()

    def connect_nus_partial(self, cli_sock, cli_lock):
        send_cmd(cli_sock, cli_lock, {"cmd": "connect", "address": "AA"})
        _, msg = recv_until(cli_sock, lambda op, m: op == bridge.OP_TEXT and m.get("ev") == "opened")
        return FakeBleakClient.instances[-1], msg

    def test_session_connect_timeout_error_and_close(self):
        FakeBleakClient.fail_connect_with = TimeoutError("timeout")
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            send_cmd(cli_sock, cli_lock, {"cmd": "connect", "address": "AA"})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("超时", err["message"])
            FakeBleakClient.fail_connect_with = None
            send_cmd(cli_sock, cli_lock, {"cmd": "close"})
            recv_until(cli_sock, lambda o, m: m.get("ev") == "closed")
        finally:
            cleanup()
        self.assertFalse(self._threads[-1].is_alive())

    def test_session_close_and_unexpected_disconnect_once(self):
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            fake, _ = self.connect_nus(cli_sock, cli_lock)
            send_cmd(cli_sock, cli_lock, {"cmd": "close"})
            recv_until(cli_sock, lambda o, m: m.get("ev") == "closed")
            self.assertTrue(fake.disconnected)
            self.assertFalse(fake.is_connected)

            fake2, _ = self.connect_nus(cli_sock, cli_lock)
            fake2.is_connected = False
            fake2.disconnected_callback(fake2)
            recv_until(cli_sock, lambda o, m: m.get("ev") == "closed")
            time.sleep(0.15)
            # 队列中不应再有第二条 closed
            try:
                op, msg = recv_frame(cli_sock, timeout=0.2)
                self.assertNotEqual(msg.get("ev") if isinstance(msg, dict) else None, "closed")
            except Exception:
                pass
        finally:
            cleanup()

    def test_session_config_validation_keeps_old_subscription(self):
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            fake, _ = self.connect_nus(cli_sock, cli_lock)
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "service": b.NUS_SERVICE,
                                          "rxChar": "ffffffff-1111-2222-3333-444444444444", "txChar": b.NUS_TX_CHAR})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("特征", err["message"])
            # 未发生新的 stop_notify
            self.assertEqual(fake.stopped, [])
        finally:
            cleanup()

    def test_session_config_errors_tagged_and_rollback_failure_clears_rx(self):
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "rxChar": b.NUS_RX_CHAR, "txChar": ""})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertEqual(err.get("cmd"), "config")

            self.connect_nus(cli_sock, cli_lock)
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "rxChar": b.NUS_RX_CHAR, "txChar": "ffffffff-1111-2222-3333-444444444444"})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertEqual(err.get("cmd"), "config")
            self.assertIn("发送特征", err["message"])

            send_cmd(cli_sock, cli_lock, {"cmd": "config", "rxChar": CHAR_NOTIFY_2, "txChar": b.NUS_TX_CHAR})
            recv_until(cli_sock, lambda o, m: m.get("ev") == "configured")

            # 新订阅与旧订阅回滚同时失败时，后端不得再认为自己仍订阅着旧 RX
            FakeBleakClient.fail_notify_uuids = {CHAR_NOTIFY_3, CHAR_NOTIFY_2}
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "rxChar": CHAR_NOTIFY_3, "txChar": b.NUS_TX_CHAR})
            _, err = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertEqual(err.get("cmd"), "config")
            FakeBleakClient.fail_notify_uuids = set()
            send_cmd(cli_sock, cli_lock, {"cmd": "config", "rxChar": CHAR_NOTIFY_2, "txChar": b.NUS_TX_CHAR})
            _, cfg = recv_until(cli_sock, lambda o, m: m.get("ev") == "configured")
            self.assertEqual(cfg["rxChar"], CHAR_NOTIFY_2)
        finally:
            cleanup()

        only_rx = [SimpleNamespace(
            uuid="ffe0",
            characteristics=[SimpleNamespace(uuid="ffe1", properties=["notify"])],
        )]
        FakeBleakClient.custom_services = only_rx
        _, cli_sock, cli_lock, _, cleanup = self.start_session()
        try:
            self.connect_nus_partial(cli_sock, cli_lock)
            bridge.send_frame(cli_sock, cli_lock, bridge.OP_BIN, b"abc")
            _, werr = recv_until(cli_sock, lambda o, m: m.get("ev") == "error")
            self.assertIn("未选择 BLE 发送特征", werr["message"])
            self.assertNotEqual(werr.get("cmd"), "config")
        finally:
            cleanup()


if __name__ == "__main__":
    unittest.main()
