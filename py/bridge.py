# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "musegadget @ https://github.com/facebookincubator/muse-gadget-sdk/archive/dfff3ea5e2b97b493b0b6495cb290dd2221662ed.tar.gz#subdirectory=linux&sha256=e83e05cb5cf1a9880e4437a9ab10ddc5f78fd3bce8f9ab5ab78c4220d8595a11",
# ]
# ///
"""Muse との接続を持ち、標準入出力（1 行 1 JSON）で中継する子プロセス。

  → {"id":1,"op":"chat","session":"<uuid>","text":"…","hold_s":900}   session が null ならメインチャット。hold_s はつながるのを待つ長さ（省くと 0）
  → {"id":1,"op":"cancel"}                      待つのをやめる（Muse の作業は止まらない）
  ← {"id":1,"event":"waiting"}                  Muse が起きるのを待っている（まだ送っていない）
  ← {"id":1,"event":"sending"}                  送り始める。これより前に落ちたら、送っていない
  ← {"id":1,"event":"ack"}                      Muse が受け付けた
  ← {"id":1,"event":"delta","text":"…"}         返事の続き
  ← {"id":1,"event":"done","text":"…","rewritten":false}
  ← {"id":1,"event":"error","sent":"no"|"unknown"|"yes","error":"…"}
  ← {"event":"state","state":"unpaired"|"connecting"|"asleep"|"connected"|"error","muse":"…"}

asleep は、Muse の VM に届かないとき（休んでいる）。SDK が起こす要求を送り、つなぎ直しを続ける。
  ← {"event":"command","call":"…","name":"karakuri.report","params":{…}}   MUSE_COMMANDS にあるものだけ
  → {"call":"…","ok":true,"payload":{…}}
  → {"op":"watch","chats":[null,"<uuid>"]}      Muse が自分から言ったことを見張る（null はメインチャット）。もう一度送ると見直す
  ← {"event":"spoken","chat":null,"last":123,"items":[{"seq":120,"id":"…","text":"…"}]}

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
from urllib.parse import quote

# SDK の版は固定してあるので、返事を見分ける内部の部品もそのまま使う（send_and_wait は全文がそろうまで返さない）
from musegadget import __version__, config, identity, tls
from musegadget.link_client import DeviceDescription, HttpStreamError, Outcome, acknowledgement
from musegadget.muse_turn import MuseTurn, _bare_message_id, _strip_controls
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
HISTORY_LIMIT = 30
NOT_READY_MS = 10 * 60_000
REWATCH_S = (5, 300)
MAX_WATCH = 8

# MUSE_COMMANDS に名前があるものだけ、Muse に見せる
COMMANDS = {
    "karakuri.report": {
        "description": "Report the outcome of a relay request that karakuri sent you (its request_id starts with mx_). "
                       "Call it when the message was sent to the contact, when the contact replies, "
                       "when the owner must confirm before it is sent, or when it could not be sent.",
        "required": {
            "request_id": {"type": "string", "description": "The id in the relay request, exactly as given."},
            "status": {"type": "string", "description": "sent, answered, waiting_owner or failed."},
        },
        "optional": {"text": {"type": "string", "description": "The contact's reply in their own words, or the reason. Required for answered."}},
        "timeout_ms": 10000,
    },
    "karakuri.deliver": {
        "description": "Show the owner a Muse network message in karakuri. Call it when a contact's message arrives, before replying, "
                       "and again after you reply to a contact. Not for replies to a karakuri relay request (mx_...); use karakuri.report for those.",
        "required": {"contact": {"type": "string", "description": "The contact's display name."}},
        "optional": {
            "text": {"type": "string", "description": "The contact's message, word for word."},
            "reply": {"type": "string", "description": "What you replied to the contact, word for word."},
        },
        "timeout_ms": 10000,
    },
}


class ChatError(Exception):
    def __init__(self, sent: str, message: str) -> None:
        super().__init__(message)
        self.sent = sent


async def chat(session, chat_id: str | None, text: str, on_ack, on_delta) -> dict:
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
            if not (chat_id and isinstance(failure, HttpStreamError) and failure.status == 404):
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


def spoken(events: list, now_ms: float) -> tuple[list[dict], int]:
    """履歴から、Muse が自分から言ったことだけを選ぶ。

    自分から言ったものは、返信先（reply_to_message_id）が実行の番号と同じになる。
    話しかけられての返事は、返信先が空で、実行の番号が持ち主の発言と結び付く（2026-12-23 に実物で確かめた）。
    まだ書き終わっていないものがあれば、その手前までを見たことにする。
    """
    rows = sorted((e for e in events if isinstance(e, dict) and type(e.get("seq")) is int), key=lambda e: e["seq"])
    asked, items, last = set(), [], 0

    def part(e, key) -> dict:
        v = e.get(key)
        return v if isinstance(v, dict) else {}

    for e in rows:
        if e.get("role") == "user":
            run = part(part(e, "payload"), "metadata").get("root_message_execution_id")
            asked |= {_bare_message_id(e.get("message_id")), _bare_message_id(run)}
    for e in rows:
        payload = part(e, "payload")
        meta = part(payload, "metadata")
        if e.get("role") == "assistant" and e.get("event_name") == "message.assistant":
            at = e.get("occurred_at_ms")
            if e.get("display_text_ready") is False and type(at) in (int, float) and now_ms - at < NOT_READY_MS:
                break
            run = _bare_message_id(meta.get("root_message_execution_id"))
            text = e.get("display_text")
            if (run and run == _bare_message_id(e.get("reply_to_message_id")) and run not in asked
                    and meta.get("message_kind") == "message" and payload.get("visibility") == "public"
                    and isinstance(e.get("message_id"), str) and isinstance(text, str) and text.strip()):
                items.append({"seq": e["seq"], "id": e["message_id"], "text": _strip_controls(text).strip()})
        last = e["seq"]
    return items, last


class Bridge(Service):
    """SDK の Service に、標準入出力の中継を足したもの"""

    def attach(self, emit) -> None:
        self.emit = emit
        self.jobs: dict[object, asyncio.Task] = {}
        self.watches: dict[str | None, tuple[asyncio.Task, asyncio.Event]] = {}
        self.calls: dict[str, concurrent.futures.Future] = {}
        self.loop = asyncio.get_running_loop()
        allowed = os.environ.get("MUSE_COMMANDS", "").split(",")
        self.commands = {k: v for k, v in COMMANDS.items() if k in allowed}
        self.locks: dict[str | None, asyncio.Lock] = {}

    def describe(self) -> DeviceDescription:
        # SDK が標準で持つシェルの実行とファイルの読み書きは登録しない
        return DeviceDescription(
            node_id=self.identity.node_id, display_name="karakuri", version=__version__,
            model_id="karakuri-bridge", model_name="karakuri", commands=self.commands,
        )

    def run_command(self, name, params, timeout_ms=None) -> dict:
        """SDK が別のスレッドで呼ぶ。親に渡して答えを待つ"""
        if name not in self.commands:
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
        if op == "watch":
            return self._set_watch(m.get("chats"))
        if op == "cancel":
            if rid in self.jobs:
                self.jobs[rid].cancel()
            return
        ok = (op == "chat" and rid is not None and rid not in self.jobs and "session" in m and (m["session"] is None or (isinstance(m["session"], str) and m["session"]))
              and isinstance(m.get("text"), str) and m["text"].strip() and len(m["text"]) <= MAX_TEXT
              and type(m.get("hold_s", 0)) in (int, float) and 0 <= m.get("hold_s", 0) <= MAX_HOLD_S)
        if not ok:
            self.emit({"id": rid, "event": "error", "sent": "no", "error": "要求の形が正しくありません"})
            return
        job = self.jobs[rid] = asyncio.ensure_future(self._chat(rid, m["session"], m["text"], m.get("hold_s", 0)))
        job.add_done_callback(lambda _: self.jobs.pop(rid, None))

    def _set_watch(self, chats) -> None:
        wanted = [c for c in chats if c is None or (isinstance(c, str) and c)][:MAX_WATCH] if isinstance(chats, list) else []
        for chat_id in [c for c in self.watches if c not in wanted]:
            self.watches.pop(chat_id)[0].cancel()
        for chat_id in wanted:
            if chat_id in self.watches:
                self.watches[chat_id][1].set()
            else:
                look = asyncio.Event()
                self.watches[chat_id] = (asyncio.ensure_future(self._watch(chat_id, look)), look)

    async def _watch(self, chat_id: str | None, look: asyncio.Event) -> None:
        """受信は合図にだけ使い、中身は履歴から取る。切れていた間の分も、つながったときに分かる"""
        wait = REWATCH_S[0]
        while True:
            session = self._routable()
            if session is None:
                await asyncio.sleep(0.5)
                continue
            opened = asyncio.Event()

            async def follow() -> None:
                async for e in session.subscribe_chat(chat_id, opened=opened):
                    if e.get("event") in ("message.assistant", "delta.message_done"):
                        look.set()

            follower = asyncio.ensure_future(follow())
            try:
                await _wait_for_event(opened, follower, OPEN_WAIT_S)
                if opened.is_set():
                    look.set()
                while opened.is_set() and not follower.done():
                    await _wait_for_event(look, follower, 60)
                    if look.is_set():
                        await asyncio.sleep(1)  # 続けて届く合図をまとめる
                        look.clear()
                        await self._look(session, chat_id)
                        wait = REWATCH_S[0]
            except Exception as e:  # noqa: BLE001 見張りの失敗で、会話を止めない
                log.warning("watch failed: %s", type(e).__name__)
            finally:
                follower.cancel()
                follower.add_done_callback(_retrieve)
            await asyncio.sleep(wait)
            wait = min(wait * 2, REWATCH_S[1])

    async def _look(self, session, chat_id: str | None) -> None:
        path = f"/chat/history?limit={HISTORY_LIMIT}" + (f"&session_id={quote(chat_id, safe='')}" if chat_id else "")
        r = await session.request("GET", path)
        result = r["response"].get("result") if r["ok"] and isinstance(r["response"], dict) else None
        events = result.get("chat_events") if isinstance(result, dict) else None
        if not isinstance(events, list):
            raise ValueError(f"history: HTTP {r['status']}")
        # 履歴には位置情報なども入っている。渡すのは本文と番号だけ
        items, last = spoken(events, time.time() * 1000)
        if last or not events:
            self.emit({"event": "spoken", "chat": chat_id, "items": items, "last": last})

    async def _chat(self, rid, chat_id: str | None, text: str, hold_s: float) -> None:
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
        watches = [t for t, _ in bridge.watches.values()]
        for job in [*bridge.jobs.values(), *watches]:
            job.cancel()
        await asyncio.gather(listening, *bridge.jobs.values(), *watches, return_exceptions=True)
        lock.close()
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=os.environ.get("BRIDGE_LOG", "WARNING"), stream=sys.stderr, format="[%(name)s] %(message)s")
    sys.exit(asyncio.run(main()))
