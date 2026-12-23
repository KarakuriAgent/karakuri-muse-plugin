"""ペアリング用の Bluetooth の受け口（macOS 版）。

公式 SDK の musegadget.ble_server（Linux 専用）と同じ形の BleServer を、CoreBluetooth で作る。
手順と暗号は SDK 側が持ち、ここは届いたバイト列を渡し、頼まれたバイト列を通知するだけ。
"""
from __future__ import annotations

import collections
import logging
import threading
import time

import CoreBluetooth as CB
import objc
from Foundation import NSData, NSDate, NSObject, NSRunLoop
from musegadget.ble_framing import CHUNK_STAGGER_S, MAX_PACKET_BYTES
from musegadget.ble_setup import BluetoothUnavailable

log = logging.getLogger("mac_ble")

# SDK の linux/src/musegadget/ble_server.py と同じ値
SERVICE_UUID = "7fdd3d1c-38ea-46cf-8b46-314ecf5f240c"
RX_UUID = "4d593029-28a2-4a6e-a1f0-3c2d5e8f9b01"
TX_UUID = "d75dc4ca-7b2b-4e9c-8f0a-1d2e3f4a5b6c"

# MuseGadgetXXXXXX の代わりに名乗る名前。SDK の macOS 対応（meta/muse-gadget-sdk の PR 702）と同じ
BLE_NAME = "MG-mac"
ASSUMED_MTU = MAX_PACKET_BYTES + 3
PERMISSION_WAIT_S = 90  # 初回は macOS が許可を求めるので、答えるまで待つ


class _Delegate(NSObject, protocols=[objc.protocolNamed("CBPeripheralManagerDelegate")]):
    """CoreBluetooth からの呼び出しを BleServer に渡す。すべてメインスレッドで呼ばれる"""

    @objc.python_method
    def attach(self, server: "BleServer") -> "_Delegate":
        self.server = server
        return self

    def peripheralManagerDidUpdateState_(self, manager):
        log.info("Bluetooth の状態: %s", manager.state())

    def peripheralManager_didAddService_error_(self, manager, service, error):
        if error:
            self.server.fail(f"サービスを登録できませんでした: {error}")
            return
        # Muse アプリは、名前とサービスの UUID の両方で機器を見分ける。macOS で両方載せられるのは名前が 8 文字までで、
        # 長いと黙って落とされる。製造元データは CoreBluetooth では載せられない（なくても見つかる）
        manager.startAdvertising_({
            CB.CBAdvertisementDataLocalNameKey: self.server.local_name,
            CB.CBAdvertisementDataServiceUUIDsKey: [CB.CBUUID.UUIDWithString_(SERVICE_UUID)],
        })

    def peripheralManagerDidStartAdvertising_error_(self, manager, error):
        if error:
            self.server.fail(f"広告を始められませんでした: {error}")
        else:
            log.info("広告を開始: %s", self.server.local_name)

    def peripheralManager_central_didSubscribeToCharacteristic_(self, manager, central, characteristic):
        self.server.subscribed(central)

    def peripheralManager_central_didUnsubscribeFromCharacteristic_(self, manager, central, characteristic):
        self.server.unsubscribed(central)

    def peripheralManagerIsReadyToUpdateSubscribers_(self, manager):
        self.server.flush()

    def peripheralManager_didReceiveReadRequest_(self, manager, request):
        value = self.server.last_value
        offset = request.offset()
        if offset > len(value):
            manager.respondToRequest_withResult_(request, CB.CBATTErrorInvalidOffset)
            return
        request.setValue_(NSData.dataWithBytes_length_(value[offset:], len(value) - offset))
        manager.respondToRequest_withResult_(request, CB.CBATTErrorSuccess)

    def peripheralManager_didReceiveWriteRequests_(self, manager, requests):
        # まとめて届いても、答えるのは最初の 1 つに 1 回だけ（CoreBluetooth の決まり）
        ok = all(self.server.accepts(r.central()) for r in requests)
        manager.respondToRequest_withResult_(
            requests[0], CB.CBATTErrorSuccess if ok else CB.CBATTErrorInsufficientAuthorization)
        if ok:
            for r in requests:
                self.server.on_write(bytes(r.value() or b""))


class BleServer:
    def __init__(self, local_name, on_write, on_disconnect) -> None:
        self.local_name = BLE_NAME  # SDK が渡す local_name は長くて載らない
        self.on_write = on_write
        self.last_value = b""
        self._on_disconnect = on_disconnect
        self._central = None  # 相手は同時に 1 台だけ
        self._outbox: collections.deque[bytes] = collections.deque()
        self._next_send = 0.0
        self._drop_at: float | None = None
        self._stopped = threading.Event()
        self._error: str | None = None
        self._manager = None

    # ── SDK から呼ばれるもの（別スレッドからも来る） ──

    def mtu(self) -> int:
        central = self._central
        return int(central.maximumUpdateValueLength()) + 3 if central is not None else ASSUMED_MTU

    def send_packets(self, packets) -> None:
        self._outbox.extend(packets)

    def disconnect(self, delay: float) -> None:
        # CoreBluetooth では機器の側から切れないので、手順だけをやり直しにする
        self._drop_at = time.monotonic() + delay

    def stop(self) -> None:
        self._stopped.set()

    def open(self) -> None:
        self._delegate = _Delegate.alloc().init().attach(self)
        self._manager = CB.CBPeripheralManager.alloc().initWithDelegate_queue_(self._delegate, None)
        deadline = time.monotonic() + PERMISSION_WAIT_S
        while time.monotonic() < deadline:
            self._spin()
            state = self._manager.state()
            if state == CB.CBManagerStatePoweredOn:
                return
            if state == CB.CBManagerStatePoweredOff:
                raise BluetoothUnavailable("Bluetooth がオフです。オンにしてからやり直してください。")
            if state == CB.CBManagerStateUnauthorized:
                raise BluetoothUnavailable(
                    "Bluetooth の許可がありません。システム設定 → プライバシーとセキュリティ → Bluetooth で、"
                    "お使いのターミナルを許可してください。")
            if state == CB.CBManagerStateUnsupported:
                raise BluetoothUnavailable("この Mac では Bluetooth LE を使えません。")
        raise BluetoothUnavailable("Bluetooth の準備ができませんでした。許可の確認が出ていないか見てください。")

    def run(self) -> None:
        prop, perm = CB, CB
        rx = CB.CBMutableCharacteristic.alloc().initWithType_properties_value_permissions_(
            CB.CBUUID.UUIDWithString_(RX_UUID),
            prop.CBCharacteristicPropertyWrite | prop.CBCharacteristicPropertyWriteWithoutResponse,
            None, perm.CBAttributePermissionsWriteable)
        self._tx = CB.CBMutableCharacteristic.alloc().initWithType_properties_value_permissions_(
            CB.CBUUID.UUIDWithString_(TX_UUID),
            prop.CBCharacteristicPropertyRead | prop.CBCharacteristicPropertyNotify,
            None, perm.CBAttributePermissionsReadable)
        service = CB.CBMutableService.alloc().initWithType_primary_(CB.CBUUID.UUIDWithString_(SERVICE_UUID), True)
        service.setCharacteristics_([rx, self._tx])
        self._manager.addService_(service)
        try:
            while not self._stopped.is_set():
                self._spin()
                self.flush()
                if self._drop_at is not None and time.monotonic() >= self._drop_at:
                    self._forget()
        finally:
            self._manager.stopAdvertising()
            self._manager.removeAllServices()
        if self._error:
            raise BluetoothUnavailable(self._error)

    # ── CoreBluetooth から（メインスレッド） ──

    def accepts(self, central) -> bool:
        if self._central is None:
            self._central = central
        return self._central.identifier() == central.identifier()

    def subscribed(self, central) -> None:
        if self.accepts(central):
            self._central = central
            log.info("スマホがつながりました")

    def unsubscribed(self, central) -> None:
        if self._central is not None and self._central.identifier() == central.identifier():
            log.info("スマホが離れました")
            self._forget()

    def flush(self) -> None:
        now = time.monotonic()
        if not self._outbox or self._central is None or now < self._next_send:
            return
        packet = self._outbox[0]
        data = NSData.dataWithBytes_length_(packet, len(packet))
        if self._manager.updateValue_forCharacteristic_onSubscribedCentrals_(data, self._tx, [self._central]):
            self._outbox.popleft()
            self.last_value = bytes(packet)
            self._next_send = now + CHUNK_STAGGER_S
        # False なら送信待ちがいっぱい。残しておき、次に送る

    def fail(self, message: str) -> None:
        self._error = message
        self.stop()

    def _forget(self) -> None:
        self._drop_at = None
        self._central = None
        self._outbox.clear()
        self._on_disconnect()

    @staticmethod
    def _spin() -> None:
        NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(0.02))
