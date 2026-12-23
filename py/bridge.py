# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "musegadget @ https://github.com/facebookincubator/muse-gadget-sdk/archive/dfff3ea5e2b97b493b0b6495cb290dd2221662ed.tar.gz#subdirectory=linux&sha256=e83e05cb5cf1a9880e4437a9ab10ddc5f78fd3bce8f9ab5ab78c4220d8595a11",
# ]
# ///
"""Muse との接続を持ち、標準入出力（1 行 1 JSON）で中継する子プロセス。

  → {"id":1,"op":"chat","session":"<uuid>","text":"…","hold_s":900}   hold_s はつながるのを待つ長さ（省くと 0）
  → {"id":1,"op":"cancel"}                      待つのをやめる（Muse の作業は止まらない）
  ← {"id":1,"event":"waiting"}                  Muse が起きるのを待っている（まだ送っていない）
  ← {"id":1,"event":"sending"}                  送り始める。これより前に落ちたら、送っていない
  ← {"id":1,"event":"ack"}                      Muse が受け付けた
  ← {"id":1,"event":"delta","text":"…"}         返事の続き
  ← {"id":1,"event":"done","text":"…","rewritten":false}
  ← {"id":1,"event":"error","sent":"no"|"unknown"|"yes","error":"…"}
  ← {"event":"state","state":"unpaired"|"connecting"|"asleep"|"connected"|"error","muse":"…"}

asleep は、Muse の VM に届かないとき（休んでいる）。SDK が起こす要求を送り、つなぎ直しを続ける。
  ← {"event":"command","call":"…","name":"karakuri.report","params":{…}}   MUSE_NETWORK=1 のときだけ
  → {"call":"…","ok":true,"payload":{…}}

rewritten は、流した delta をつないだものと全文が食い違うとき true。
標準入力が閉じたら終わる。記録は標準エラーに出し、本文とトークンは書かない。
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import fcntl
import json
import logging
import os
import sys
import time
import uuid

# SDK の版は固定してあるので、返事を見分ける内部の部品もそのまま使う（send_and_wait は全文がそろうまで返さない）
from musegadget import __version__, config, identity, tls
from musegadget.link_client import DeviceDescription, HttpStreamError, Outcome, acknowledgement
from musegadget.muse_turn import MuseTurn
from musegadget.service import (
    Service, _follow, _reply_text, _ReplyReader, _retrieve, _stream_problem, _wait_for_event,
)

log = logging.getLogger("bridge")

OPEN_WAIT_S = 30
ACK_WAIT_S = 90
ANSWER_WAIT_S = 900
POLL_S = 0.5
MAX_TEXT = 32_000
MAX_HOLD_S = 6 * 3600
COMMAND_WAIT_S = 8

# MUSE_NETWORK=1 のときだけ、Muse に見せる
REPORT = {
    "karakuri.report": {
        "description": "Report the outcome of a relay request that karakuri sent you (its request_id starts with mx_). "
                       "Call it when the contact replies, when you are waiting for the owner's confirmation, or when it could not be sent.",
        "required": {
            "request_id": {"type": "string", "description": "The id in the relay request, exactly as given."},
            "status": {"type": "string", "description": "answered, waiting_owner or failed."},
        },
        "optional": {"text": {"type": "string", "description": "The contact's reply in their own words, or the reason. Required for answered."}},
        "timeout_ms": 10000,
    },
}


class ChatError(Exception):
    def __init__(self, sent: str, message: str) -> None:
        super().__init__(message)
        self.sent = sent


async def chat(session, chat_id: str, text: str, on_ack, on_delta) -> dict:
    """1 通送り、返事を届いた分から on_delta に渡す。送り直しはしない"""
    reader = _ReplyReader(MuseTurn(chat_id))
    opened = asyncio.Event()

    def follow() -> asyncio.Future:
        return asyncio.ensure_future(_follow(session, chat_id, opened, reader))

    follower, sending = follow(), None
    try:
        await _wait_for_event(opened, follower, OPEN_WAIT_S)
        fresh = False
        if not opened.is_set():
            failure = follower.exception() if follower.done() and not follower.cancelled() else None
            if not (isinstance(failure, HttpStreamError) and failure.status == 404):
                raise ChatError("no", f"返事を受け取る準備ができませんでした（{_stream_problem(follower) if follower.done() else '時間切れ'}）")
            fresh = True  # Muse がまだ知らないサイドチャット。送るとできる
        sending = asyncio.ensure_future(session.send_chat(text, chat_id))
        await asyncio.wait({sending}, timeout=ACK_WAIT_S)
        if not sending.done():
            raise ChatError("unknown", "Muse が受け付けたか分かりません（時間切れ）")
        if sending.exception() is not None:
            raise ChatError("unknown", f"送っている途中で失敗しました（{type(sending.exception()).__name__}）")
        result = sending.result()
        if not result.get("ok"):
            raise ChatError("no", f"Muse が断りました（HTTP {result.get('status')}）")
        on_ack()
        try:
            reader.acknowledge(acknowledgement(result), fresh=fresh)
        except ValueError as e:
            raise ChatError("yes", str(e)) from e
        if fresh:
            follower = follow()

        turn, sent = reader.turn, ""
        deadline = time.monotonic() + ANSWER_WAIT_S
        while True:
            now = time.monotonic()
            full = _reply_text(turn)
            if len(full) > len(sent) and full.startswith(sent):
                on_delta(full[len(sent):])
                sent = full
            if turn.settled(now) or (full and turn.complete(now)):
                return {"text": full, "rewritten": full != sent}
            if follower.done():
                raise ChatError("yes", f"返事の途中で切れました（{_stream_problem(follower)}）")
            if now >= deadline:
                raise ChatError("yes", "時間内に返事が終わりませんでした")
            reader.changed.clear()
            await _wait_for_event(reader.changed, follower, POLL_S)
    finally:
        tasks = {t for t in (follower, sending) if t is not None and not t.done()}
        for t in tasks:
            t.cancel()
            t.add_done_callback(_retrieve)
        if tasks:
            await asyncio.wait(tasks, timeout=2)


class Bridge(Service):
    """SDK の Service に、標準入出力の中継を足したもの"""

    def attach(self, emit) -> None:
        self.emit = emit
        self.jobs: dict[object, asyncio.Task] = {}
        self.calls: dict[str, concurrent.futures.Future] = {}
        self.loop = asyncio.get_running_loop()
        self.network = os.environ.get("MUSE_NETWORK") == "1"
        self.locks: dict[str, asyncio.Lock] = {}

    def describe(self) -> DeviceDescription:
        # SDK が標準で持つシェルの実行とファイルの読み書きは登録しない
        return DeviceDescription(
            node_id=self.identity.node_id, display_name="karakuri", version=__version__,
            model_id="karakuri-bridge", model_name="karakuri", commands=REPORT if self.network else {},
        )

    def run_command(self, name, params, timeout_ms=None) -> dict:
        """SDK が別のスレッドで呼ぶ。親に渡して答えを待つ"""
        if not self.network or name not in REPORT:
            return {"ok": False, "error": "unknown command"}
        call, answer = uuid.uuid4().hex, concurrent.futures.Future()
        self.calls[call] = answer
        try:
            self.loop.call_soon_threadsafe(self.emit, {"event": "command", "call": call, "name": name, "params": params})
            return answer.result(COMMAND_WAIT_S)
        except concurrent.futures.TimeoutError:
            return {"ok": False, "error": "karakuri did not answer in time; try again"}
        finally:
            self.calls.pop(call, None)

    async def serve(self, session, vm, stop) -> Outcome:
        async def announce() -> None:
            await session.wait_registered()
            self.emit({"event": "state", "state": "connected", "muse": session.muse_name})

        waiting = asyncio.ensure_future(announce())
        try:
            return await session.run(stop)
        finally:
            waiting.cancel()
            waiting.add_done_callback(_retrieve)
            if not self._stop.is_set():
                self.emit({"event": "state", "state": "connecting"})

    def _start_wake(self, vm, pairing, api) -> None:
        # SDK は、VM に届かなかったときだけここを呼ぶ（502・503・504）
        self.emit({"event": "state", "state": "asleep"})
        super()._start_wake(vm, pairing, api)

    def handle(self, m: dict) -> None:
        if "call" in m:
            answer = self.calls.get(m["call"])
            if answer is not None and not answer.done():
                answer.set_result({k: m[k] for k in ("ok", "payload", "error") if k in m})
            return
        rid, op = m.get("id"), m.get("op")
        if op == "cancel":
            if rid in self.jobs:
                self.jobs[rid].cancel()
            return
        ok = (op == "chat" and rid is not None and rid not in self.jobs and isinstance(m.get("session"), str)
              and isinstance(m.get("text"), str) and m["text"].strip() and len(m["text"]) <= MAX_TEXT
              and type(m.get("hold_s", 0)) in (int, float) and 0 <= m.get("hold_s", 0) <= MAX_HOLD_S)
        if not ok:
            self.emit({"id": rid, "event": "error", "sent": "no", "error": "要求の形が正しくありません"})
            return
        job = self.jobs[rid] = asyncio.ensure_future(self._chat(rid, m["session"], m["text"], m.get("hold_s", 0)))
        job.add_done_callback(lambda _: self.jobs.pop(rid, None))

    async def _chat(self, rid, chat_id: str, text: str, hold_s: float) -> None:
        until = time.monotonic() + hold_s
        acked = started = False

        def on_ack() -> None:
            nonlocal acked
            acked = True
            self.emit({"id": rid, "event": "ack"})

        try:
            # Muse の返事は、どの発言への返事かを必ずしも示さないので、同じチャットは 1 件ずつ
            async with self.locks.setdefault(chat_id, asyncio.Lock()):
                session = self._routable()
                if session is None and hold_s:
                    self.emit({"id": rid, "event": "waiting"})
                while session is None and time.monotonic() < until:
                    await asyncio.sleep(0.5)
                    session = self._routable()
                if session is None:
                    raise ChatError("no", "Muse につながりませんでした")
                started = True
                self.emit({"id": rid, "event": "sending"})
                r = await chat(session, chat_id, text, on_ack,
                               lambda t: self.emit({"id": rid, "event": "delta", "text": t}))
            self.emit({"id": rid, "event": "done", **r})
        except ChatError as e:
            self.emit({"id": rid, "event": "error", "sent": e.sent, "error": str(e)})
        except asyncio.CancelledError:
            self.emit({"id": rid, "event": "error", "sent": "yes" if acked else "unknown" if started else "no", "error": "待つのをやめました"})
        except Exception as e:  # noqa: BLE001 1 件の失敗で、接続を落とさない
            log.warning("chat failed: %s", type(e).__name__)
            self.emit({"id": rid, "event": "error", "sent": "yes" if acked else "unknown" if started else "no", "error": f"失敗しました（{type(e).__name__}）"})


def emit(m: dict) -> None:
    try:
        sys.stdout.write(json.dumps(m, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        pass  # 親が先に終わった。標準入力も閉じるので、この後に終わる


async def lock_state(stopping: asyncio.Event):
    """同じペアリング情報で 2 つ動かさない。前の子が片付けている間は待つ"""
    f = open(config.state_dir() / "bridge.lock", "w")  # noqa: SIM115 終わるまで開いておく
    while not stopping.is_set():
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return f
        except BlockingIOError:
            await asyncio.sleep(0.5)
    return f


async def main() -> int:
    bridge = Bridge(identity.load_or_create(), None, config.sdk_token(), guide=None)
    bridge.attach(emit)
    paired = config.load_json(config.PAIRING_FILE) is not None
    emit({"event": "state", "state": "connecting" if paired else "unpaired"})

    reader = asyncio.StreamReader(limit=1024 * 1024)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)

    async def commands() -> None:
        try:
            while line := await reader.readline():
                try:
                    m = json.loads(line)
                except ValueError:
                    m = None
                bridge.handle(m if isinstance(m, dict) else {})
        finally:
            bridge.stop()

    listening = asyncio.ensure_future(commands())
    lock = await lock_state(bridge._stop)
    try:
        await bridge.run()
    except tls.TrustStoreError as e:
        emit({"event": "state", "state": "error", "error": str(e)})
        return 1
    finally:
        listening.cancel()
        for job in list(bridge.jobs.values()):
            job.cancel()
        await asyncio.gather(listening, *bridge.jobs.values(), return_exceptions=True)
        lock.close()
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=os.environ.get("BRIDGE_LOG", "WARNING"), stream=sys.stderr, format="[%(name)s] %(message)s")
    sys.exit(asyncio.run(main()))
